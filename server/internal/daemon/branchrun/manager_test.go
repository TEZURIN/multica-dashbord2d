package branchrun

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestConsentBindsCheckoutScripts(t *testing.T) {
	m := NewManager(t.TempDir(), slog.Default())
	t.Cleanup(m.Close)
	var last State
	m.Report = func(s State) { last = s }
	var manifest string
	m.Checkout = func(_ context.Context, _ Request, dest string) error {
		if err := os.Mkdir(dest, 0700); err != nil {
			return err
		}
		manifest = filepath.Join(dest, "package.json")
		return os.WriteFile(manifest, []byte(`{"scripts":{"dev":"vite"}}`), 0600)
	}
	req := Request{RunID: "11111111-1111-1111-1111-111111111111"}
	m.Prepare(t.Context(), req)
	if last.Status != StatusReady || last.Plan == nil || !strings.Contains(last.Plan.Start, "127.0.0.1") {
		t.Fatalf("expected a pending local plan, got %+v", last)
	}
	if err := os.WriteFile(manifest, []byte(`{"scripts":{"dev":"vite","predev":"echo changed"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := m.Start(t.Context(), req.RunID, Commands{Start: "echo sample", ScriptsHash: last.Plan.ScriptsHash}); err != nil {
		t.Fatal(err)
	}
	if last.Reason != ReasonScriptsChanged || m.Busy() {
		t.Fatalf("unexpected state %+v", last)
	}
	if _, err := os.Stat(manifest); !os.IsNotExist(err) {
		t.Fatalf("checkout was not removed: %v", err)
	}
}

func TestStaticFolderMustStayInCheckout(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "index.html"), []byte("sample"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "public")); err != nil {
		t.Skip(err)
	}
	if Detect(root).Source == SourceStatic {
		t.Fatal("detected an external folder")
	}
	if srv, err := serveFolder(root, "public", 0); err == nil {
		srv.Close()
		t.Fatal("served an external folder")
	}
}

func TestRunEnvironment(t *testing.T) {
	home := t.TempDir()
	env, err := runEnv([]string{"PATH=tools", "HOME=old", "MULTICA_TOKEN=private", "AWS_SECRET_ACCESS_KEY=private", "NODE_OPTIONS=private"}, home, t.TempDir(), "marker", 4321)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(env, "\n"), "private") || !slices.Contains(env, "HOME="+home) || !slices.Contains(env, "HOST=127.0.0.1") || !slices.Contains(env, "PORT=4321") {
		t.Fatal("unexpected run environment")
	}
}

func TestStopRunProcess(t *testing.T) {
	if os.Getenv("BRANCH_TEST_CHILD") == "yes" {
		time.Sleep(time.Minute)
		return
	}
	token := randomHex(16)
	cmd := exec.Command(os.Args[0], "-test.run=^TestStopRunProcess$")
	cmd.Env = append(os.Environ(), "BRANCH_TEST_CHILD=yes", runMarkerEnv+"="+token)
	tree, err := startTree(cmd, token, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.close()
	if !tree.stop() {
		t.Fatal("stop left processes behind")
	}
	select {
	case <-tree.done:
	case <-time.After(15 * time.Second):
		t.Fatal("process did not exit")
	}
}
