package branchrun

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Tailscale answers two questions about the network the computer is already
// in. It is only ever read: nothing here signs in, serves or changes settings.
type Tailscale interface {
	// Self is this computer's own address and user.
	Self(ctx context.Context) (TailscaleSelf, error)
	// UserOf is the user a connected device belongs to; 0 when it has none,
	// such as a tagged server.
	UserOf(ctx context.Context, remote netip.AddrPort) (int64, error)
}

type TailscaleSelf struct {
	Addr netip.Addr
	User int64
}

// Why a result cannot be reached from another device.
var (
	ErrTailscaleMissing = errors.New("tailscale_missing")
	ErrTailscaleOff     = errors.New("tailscale_off")
	// ErrTailscaleShared: the computer belongs to a tag, not to a person, so
	// there is no "same person" to let in.
	ErrTailscaleShared = errors.New("tailscale_shared")
	// ErrTailscaleSameHost: the app itself is open at this computer's address.
	// Browsers do not keep cookies apart by port, so the page could read and
	// use the app's.
	ErrTailscaleSameHost = errors.New("tailscale_same_host")
)

var tailscaleRange = netip.MustParsePrefix("100.64.0.0/10")

type tailscaleCLI struct{}

func findTailscale() (string, bool) {
	if path, err := exec.LookPath("tailscale"); err == nil {
		return path, true
	}
	var candidates []string
	switch runtime.GOOS {
	case "darwin":
		candidates = []string{"/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"}
	case "windows":
		candidates = []string{filepath.Join(os.Getenv("ProgramFiles"), "Tailscale", "tailscale.exe")}
	default:
		candidates = []string{"/usr/bin/tailscale", "/usr/local/bin/tailscale"}
	}
	for _, path := range candidates {
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			return path, true
		}
	}
	return "", false
}

func runTailscale(ctx context.Context, out any, args ...string) error {
	path, ok := findTailscale()
	if !ok {
		return ErrTailscaleMissing
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, args...)
	hideWindow(cmd)
	raw, err := cmd.Output()
	if err != nil {
		return ErrTailscaleOff
	}
	return json.Unmarshal(raw, out)
}

func (tailscaleCLI) Self(ctx context.Context) (TailscaleSelf, error) {
	var status struct {
		BackendState string
		Self         *struct {
			UserID       int64
			TailscaleIPs []netip.Addr
			Tags         []string
		}
	}
	if err := runTailscale(ctx, &status, "status", "--json", "--peers=false"); err != nil {
		return TailscaleSelf{}, err
	}
	if status.BackendState != "Running" || status.Self == nil {
		return TailscaleSelf{}, ErrTailscaleOff
	}
	if len(status.Self.Tags) > 0 || status.Self.UserID == 0 {
		return TailscaleSelf{}, ErrTailscaleShared
	}
	for _, addr := range status.Self.TailscaleIPs {
		if tailscaleRange.Contains(addr) {
			return TailscaleSelf{Addr: addr, User: status.Self.UserID}, nil
		}
	}
	return TailscaleSelf{}, ErrTailscaleOff
}

func (tailscaleCLI) UserOf(ctx context.Context, remote netip.AddrPort) (int64, error) {
	var who struct {
		Node *struct {
			User int64
			Tags []string
		}
	}
	if err := runTailscale(ctx, &who, "whois", "--json", remote.String()); err != nil {
		return 0, err
	}
	if who.Node == nil || len(who.Node.Tags) > 0 {
		return 0, nil
	}
	return who.Node.User, nil
}

// tailnetView is the second door to a result, for the person's other devices.
type tailnetView struct {
	view   *view
	ts     Tailscale
	self   TailscaleSelf
	server *http.Server
	host   string
	cookie string

	mu      sync.Mutex
	tickets map[string]time.Time
	session string
	users   map[netip.Addr]userAnswer
}

type userAnswer struct {
	user int64
	at   time.Time
}

// share opens the door if it is closed and returns a link that works once.
func (v *view) share(ctx context.Context, ts Tailscale) (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.closed {
		return "", ErrNotLive
	}
	if v.tailnet == nil {
		self, err := ts.Self(ctx)
		if err != nil {
			return "", err
		}
		if app, err := url.Parse(v.origin); err == nil && app.Hostname() == self.Addr.String() {
			return "", ErrTailscaleSameHost
		}
		// This address only. A listener on every interface would also answer
		// the local network, and the internet on a computer without a firewall.
		ln, err := net.Listen("tcp", net.JoinHostPort(self.Addr.String(), "0"))
		if err != nil {
			return "", ErrTailscaleOff
		}
		t := &tailnetView{
			view: v, ts: ts, self: self, host: ln.Addr().String(),
			cookie: appCookiePrefix + "_result_" + randomHex(4), session: randomHex(32),
			tickets: map[string]time.Time{}, users: map[netip.Addr]userAnswer{},
		}
		t.server = &http.Server{Handler: t, ReadHeaderTimeout: 10 * time.Second}
		go t.server.Serve(ln)
		v.tailnet = t
	}
	return v.tailnet.ticket(), nil
}

func (v *view) closeTailnet() {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.tailnet != nil {
		_ = v.tailnet.server.Close()
		v.tailnet = nil
	}
}

func (t *tailnetView) ticket() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	for old, until := range t.tickets {
		if now.After(until) {
			delete(t.tickets, old)
		}
	}
	ticket := randomHex(32)
	t.tickets[ticket] = now.Add(ticketLife)
	return "http://" + t.host + viewPrefix + "open?ticket=" + ticket
}

func (t *tailnetView) redeem(ticket string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	until, ok := t.tickets[ticket]
	delete(t.tickets, ticket)
	return ok && time.Now().Before(until)
}

// sameUser asks Tailscale who is calling. The answer comes from the encrypted
// network itself, so a device cannot claim to be another.
func (t *tailnetView) sameUser(r *http.Request) bool {
	remote, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	addr := remote.Addr().Unmap()
	t.mu.Lock()
	answer, ok := t.users[addr]
	t.mu.Unlock()
	if !ok || time.Since(answer.at) > time.Minute {
		user, err := t.ts.UserOf(r.Context(), netip.AddrPortFrom(addr, remote.Port()))
		if err != nil {
			return false
		}
		answer = userAnswer{user: user, at: time.Now()}
		t.mu.Lock()
		t.users[addr] = answer
		t.mu.Unlock()
	}
	return answer.user != 0 && answer.user == t.self.User
}

func (t *tailnetView) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Host != t.host || !t.sameUser(r) {
		http.Error(w, "This result belongs to somebody else.", http.StatusForbidden)
		return
	}
	if r.URL.Path == viewPrefix+"open" {
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		if !t.redeem(r.URL.Query().Get("ticket")) {
			http.Error(w, "This link was already used or is too old. Open the result from Multica again.", http.StatusGone)
			return
		}
		http.SetCookie(w, &http.Cookie{Name: t.cookie, Value: t.session, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	c, err := r.Cookie(t.cookie)
	if err != nil || subtle.ConstantTimeCompare([]byte(c.Value), []byte(t.session)) != 1 {
		http.Error(w, "Open the result from Multica to see it here.", http.StatusForbidden)
		return
	}
	t.view.serve(w, r)
}

// exposed reports whether port answers on an address other devices can reach.
func exposed(port int) bool {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return false
	}
	for _, a := range addrs {
		prefix, err := netip.ParsePrefix(a.String())
		if err != nil {
			continue
		}
		addr := prefix.Addr().Unmap()
		if addr.IsLoopback() || addr.IsLinkLocalUnicast() || !addr.IsValid() {
			continue
		}
		conn, err := net.DialTimeout("tcp", netip.AddrPortFrom(addr, uint16(port)).String(), 300*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return true
		}
	}
	return false
}

// trimOrigin accepts the origin of the app that will frame a result. Anything
// that is not one cannot be named in a header.
func trimOrigin(origin string) string {
	origin = strings.TrimSuffix(strings.TrimSpace(origin), "/")
	scheme, host, ok := strings.Cut(origin, "://")
	if !ok || (scheme != "http" && scheme != "https") || host == "" || strings.ContainsAny(host, " ;,'\"/\\?#@*\r\n\t") {
		return ""
	}
	return origin
}
