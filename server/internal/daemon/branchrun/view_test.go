package branchrun

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the static project path through both HTTP listeners without a real
// daemon, repository, Tailscale installation, or browser profile.
func TestStaticProjectPreview(t *testing.T) {
	checkout := t.TempDir()
	const page = "<html><body>Sample project</body></html>"
	if err := os.WriteFile(filepath.Join(checkout, "index.html"), []byte(page), 0600); err != nil {
		t.Fatal(err)
	}
	plan := Detect(checkout)
	if plan.Source != SourceStatic || plan.Start != "" || plan.Install != "" {
		t.Fatalf("unexpected plan %+v", plan)
	}
	port, err := freePort()
	if err != nil {
		t.Fatal(err)
	}
	origin, err := serveFolder(checkout, plan.StaticDir, port)
	if err != nil {
		t.Fatal(err)
	}
	defer origin.Shutdown(t.Context())
	preview, err := newView(port, "", slog.Default())
	if err != nil {
		t.Fatal(err)
	}
	defer preview.close()
	client := &http.Client{Transport: loopbackTransport(), Timeout: 10 * time.Second}
	defer client.CloseIdleConnections()
	for _, tc := range []struct {
		host string
		want int
	}{
		{"localhost", http.StatusNotFound}, {preview.localHost(), http.StatusOK},
	} {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, preview.url(), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = tc.host
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != tc.want {
			t.Fatalf("response %d, want %d: %v", resp.StatusCode, tc.want, err)
		}
		if tc.want == http.StatusOK && (string(body) != page || resp.Header.Get("Content-Security-Policy") != "frame-ancestors 'none'") {
			t.Fatal("unexpected preview or framing policy")
		}
	}
	preview.close()
	if res, err := client.Get(preview.url()); err == nil {
		res.Body.Close()
		t.Fatal("stopped preview still reachable")
	}
}

type fakeNetwork struct{ user int64 }

func (f fakeNetwork) Self(context.Context) (TailscaleSelf, error) {
	return TailscaleSelf{User: f.user}, nil
}
func (f fakeNetwork) UserOf(context.Context, netip.AddrPort) (int64, error) { return f.user, nil }

func TestPhonePreviewTicket(t *testing.T) {
	v := &tailnetView{ts: fakeNetwork{42}, self: TailscaleSelf{User: 42}, host: "preview.test", cookie: "sample", session: "sample-session", tickets: map[string]time.Time{}, users: map[netip.Addr]userAnswer{}}
	link, err := url.Parse(v.ticket())
	if err != nil {
		t.Fatal(err)
	}
	open := func(remote string, want int) {
		req := httptest.NewRequest(http.MethodGet, link.String(), nil)
		req.RemoteAddr = remote
		res := httptest.NewRecorder()
		v.ServeHTTP(res, req)
		if res.Code != want {
			t.Fatalf("phone response %d, want %d", res.Code, want)
		}
	}
	v.ts = fakeNetwork{7}
	open("192.0.2.1:1234", http.StatusForbidden)
	v.ts = fakeNetwork{42}
	open("192.0.2.2:1234", http.StatusSeeOther)
	open("192.0.2.2:1234", http.StatusGone)
}
