package branchrun

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// TestSampleProgram is the project the tests below run, not a test: this same
// binary, started by the command a person agreed to.
func TestSampleProgram(t *testing.T) {
	listen := func(addr, file string) net.Listener {
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(ln.Addr().String()), 0o600); err != nil {
			t.Fatal(err)
		}
		return ln
	}
	switch {
	case slices.Contains(os.Args, "sample-helper"):
		defer listen("127.0.0.1:0", "helper.addr").Close()
		time.Sleep(time.Minute)
	case slices.Contains(os.Args, "sample-server"), slices.Contains(os.Args, "sample-open-server"):
		helper := exec.Command(os.Args[0], "-test.run=TestSampleProgram", "sample-helper")
		if err := helper.Start(); err != nil {
			t.Fatal(err)
		}
		if slices.Contains(os.Args, "sample-open-server") {
			defer listen("0.0.0.0:0", "open.addr").Close()
		}
		// Up only once its helper is, so the test can look for both.
		for range 200 {
			if _, err := os.Stat("helper.addr"); err == nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		ln := listen("127.0.0.1:"+os.Getenv("PORT"), "server.addr")
		_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fmt.Fprintf(w, "Sample project, secret=%q", os.Getenv("SAMPLE_SECRET"))
		}))
	default:
		t.Skip("only runs as the sample project")
	}
}

type sampleRun struct {
	*testing.T
	manager *Manager
	states  chan State
	id      string
}

func newSampleRun(t *testing.T) *sampleRun {
	t.Setenv("SAMPLE_SECRET", "private")
	r := &sampleRun{T: t, manager: NewManager(t.TempDir(), slog.Default()), states: make(chan State, 64),
		id: "22222222-2222-2222-2222-222222222222"}
	r.manager.Report = func(s State) { r.states <- s }
	r.manager.Browser = func() (string, bool) { return "", false }
	r.manager.Checkout = func(_ context.Context, _ Request, dest string) error {
		if err := os.Mkdir(dest, 0o700); err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dest, "package.json"), []byte(`{"scripts":{"dev":"sample"}}`), 0o600)
	}
	t.Cleanup(r.manager.Close)
	return r
}

func (r *sampleRun) wait(status string) State {
	r.Helper()
	limit := time.After(90 * time.Second)
	for {
		select {
		case s := <-r.states:
			if s.Status == status {
				return s
			}
			if s.Status == StatusFailed || s.Status == StatusStopped {
				r.Fatalf("waiting for %s, got %+v", status, s)
			}
		case <-limit:
			r.Fatalf("no %s", status)
		}
	}
}

func (r *sampleRun) start(mode string) {
	r.Helper()
	r.manager.Prepare(r.Context(), Request{RunID: r.id})
	plan := r.wait(StatusReady).Plan
	if _, err := os.Stat(filepath.Join(r.code(), "server.addr")); !os.IsNotExist(err) {
		r.Fatal("something ran before the person agreed")
	}
	command := fmt.Sprintf(`"%s" -test.run=TestSampleProgram %s`, os.Args[0], mode)
	if err := r.manager.Start(r.Context(), r.id, Commands{Start: command, ScriptsHash: plan.ScriptsHash}); err != nil {
		r.Fatal(err)
	}
}

func (r *sampleRun) code() string { return filepath.Join(r.manager.dir, "runs", r.id, "code") }

func (r *sampleRun) address(file string) string {
	r.Helper()
	raw, err := os.ReadFile(filepath.Join(r.code(), file))
	if err != nil {
		r.Fatal(err)
	}
	return string(raw)
}

// gone fails unless nothing of the run is left: neither process nor folder.
func (r *sampleRun) gone(addrs ...string) {
	r.Helper()
	for _, addr := range addrs {
		if conn, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
			conn.Close()
			r.Fatalf("%s still answers", addr)
		}
	}
	if _, err := os.Stat(filepath.Join(r.manager.dir, "runs", r.id)); !os.IsNotExist(err) {
		r.Fatalf("the checkout is still there: %v", err)
	}
	if r.manager.Busy() {
		r.Fatal("the run is still held")
	}
}

func TestOpenAndStopSampleProject(t *testing.T) {
	r := newSampleRun(t)
	r.start("sample-server")
	running := r.wait(StatusRunning)
	client := &http.Client{Transport: loopbackTransport(), Timeout: 10 * time.Second}
	defer client.CloseIdleConnections()
	res, err := client.Get(running.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusOK || string(body) != `Sample project, secret=""` {
		t.Fatalf("got %d %q", res.StatusCode, body)
	}
	server, helper := r.address("server.addr"), r.address("helper.addr")
	if err := r.manager.Stop(r.id); err != nil {
		t.Fatal(err)
	}
	if s := r.wait(StatusStopped); s.Reason != ReasonByPerson {
		t.Fatalf("unexpected end %+v", s)
	}
	r.gone(server, helper)
}

func TestSampleProjectEndsAtItsTimeLimit(t *testing.T) {
	r := newSampleRun(t)
	r.manager.Limits.Life = 5 * time.Second
	r.start("sample-server")
	if s := r.wait(StatusStopped); s.Reason != ReasonExpired {
		t.Fatalf("unexpected end %+v", s)
	}
	r.gone()
}

// The page itself is on localhost only, but something beside it is not.
func TestSampleProjectMayNotListenOnTheNetwork(t *testing.T) {
	r := newSampleRun(t)
	r.start("sample-open-server")
	s := r.wait(StatusFailed)
	if s.Reason != ReasonExposed || !strings.HasPrefix(s.Detail, "port ") {
		t.Fatalf("unexpected end %+v", s)
	}
	r.gone()
}

func TestRemoveAllTakesReadOnlyFolders(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "run")
	inner := filepath.Join(dir, "module")
	if err := os.MkdirAll(inner, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inner, "file"), nil, 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(inner, 0o500); err != nil {
		t.Fatal(err)
	}
	removeAll(dir)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("still there: %v", err)
	}
}
