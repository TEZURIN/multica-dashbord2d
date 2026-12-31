package branchrun

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"
)

// A result is never opened at its own port. The daemon puts a view in front of
// it, which decides who may look and keeps the page apart from the app:
//
//   - On this computer the page lives at http://<secret>.localhost:<port>. The
//     host name is the key: another site, a rebound DNS name or a guess gets
//     nothing. It is also a site of its own, so cookies an app keeps for
//     "localhost" are not sent to it, which a port alone would not prevent.
//   - Inside a Tailscale network it lives at the computer's Tailscale address,
//     for devices of the same Tailscale user that opened a one-time link.
//
// The page is somebody's branch, so it is untrusted: Multica's cookies are
// never handed to it, and no site may frame it.

const (
	viewPrefix = "/__multica/"
	// appCookiePrefix is how the cookies of the Multica app start.
	appCookiePrefix = "multica"
	ticketLife      = 10 * time.Minute
)

type view struct {
	port   int    // where the run answers, on this computer
	secret string // the host name label on this computer
	origin string // the app origin, to reject phone links on the same host
	proxy  *httputil.ReverseProxy
	logger *slog.Logger

	local  *http.Server
	listen net.Listener

	mu      sync.Mutex
	tailnet *tailnetView
	closed  bool
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// loopbackDial reaches a server that listens on either loopback address:
// "localhost" is ::1 for some of them.
func loopbackDial(ctx context.Context, network, addr string) (net.Conn, error) {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	dialer := net.Dialer{Timeout: 5 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		if six, sixErr := dialer.DialContext(ctx, "tcp", net.JoinHostPort("::1", port)); sixErr == nil {
			return six, nil
		}
	}
	return conn, err
}

func loopbackTransport() *http.Transport {
	return &http.Transport{DialContext: loopbackDial, Proxy: nil, MaxIdleConnsPerHost: 16, IdleConnTimeout: 30 * time.Second}
}

func newView(port int, origin string, logger *slog.Logger) (*view, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("open the result's address: %w", err)
	}
	v := &view{port: port, secret: "r" + randomHex(16), origin: origin, logger: logger, listen: ln}
	v.proxy = &httputil.ReverseProxy{
		Transport:      loopbackTransport(),
		Rewrite:        v.rewrite,
		ModifyResponse: v.modify,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if !errors.Is(err, context.Canceled) {
				http.Error(w, "The branch is not answering.", http.StatusBadGateway)
			}
		},
		ErrorLog: slog.NewLogLogger(logger.Handler(), slog.LevelDebug),
	}
	v.local = &http.Server{Handler: http.HandlerFunc(v.serveLocal), ReadHeaderTimeout: 10 * time.Second}
	go v.local.Serve(ln)
	return v, nil
}

func (v *view) localHost() string {
	return fmt.Sprintf("%s.localhost:%d", v.secret, v.listen.Addr().(*net.TCPAddr).Port)
}

func (v *view) url() string { return "http://" + v.localHost() + "/" }

func (v *view) close() {
	v.mu.Lock()
	v.closed = true
	v.mu.Unlock()
	v.closeTailnet()
	_ = v.local.Close()
}

func (v *view) serveLocal(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(strings.ToLower(r.Host)), []byte(v.localHost())) != 1 {
		http.Error(w, "Not found.", http.StatusNotFound)
		return
	}
	v.serve(w, r)
}

func (v *view) serve(w http.ResponseWriter, r *http.Request) {
	v.proxy.ServeHTTP(w, r)
}

func (v *view) rewrite(r *httputil.ProxyRequest) {
	target := fmt.Sprintf("localhost:%d", v.port)
	public := "http://" + r.In.Host
	r.Out.URL.Scheme, r.Out.URL.Host, r.Out.Host = "http", target, target
	// Dev servers refuse sockets and requests from origins they do not know.
	if r.In.Header.Get("Origin") == public {
		r.Out.Header.Set("Origin", "http://"+target)
	}
	if ref := r.In.Header.Get("Referer"); strings.HasPrefix(ref, public+"/") {
		r.Out.Header.Set("Referer", "http://"+target+strings.TrimPrefix(ref, public))
	} else {
		r.Out.Header.Del("Referer")
	}
	r.Out.Header.Del("Cookie")
	for _, c := range r.In.Cookies() {
		if !isAppCookie(c.Name) {
			r.Out.AddCookie(c)
		}
	}

}

func isAppCookie(name string) bool {
	name = strings.ToLower(name)
	name = strings.TrimPrefix(strings.TrimPrefix(name, "__host-"), "__secure-")
	return strings.HasPrefix(name, appCookiePrefix)
}

func (v *view) modify(resp *http.Response) error {
	h := resp.Header
	for _, name := range []string{"X-Frame-Options", "Strict-Transport-Security", "Clear-Site-Data", "Alt-Svc"} {
		h.Del(name)
	}
	h.Add("Content-Security-Policy", "frame-ancestors 'none'")
	// The address is the key, so no other site gets to see it.
	h.Set("Referrer-Policy", "same-origin")

	cookies := resp.Cookies()
	h.Del("Set-Cookie")
	for _, c := range cookies {
		if !isAppCookie(c.Name) {
			c.Domain = ""
			h.Add("Set-Cookie", c.String())
		}
	}
	if loc, err := url.Parse(h.Get("Location")); err == nil && loc.Host != "" && v.isRunHost(loc.Host) {
		loc.Scheme, loc.Host = "", ""
		if loc.Path == "" {
			loc.Path = "/"
		}
		h.Set("Location", loc.String())
	}
	return nil
}

func (v *view) isRunHost(host string) bool {
	name, port, err := net.SplitHostPort(host)
	return err == nil && port == fmt.Sprint(v.port) &&
		(name == "localhost" || name == "127.0.0.1" || name == "::1")
}
