package daemon

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/branchrun"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestServerOnThisComputer(t *testing.T) {
	cases := map[string]bool{
		"http://127.0.0.1:8080":   true,
		"http://[::1]:8080":       true,
		"https://192.0.2.10":      false,
		"https://[2001:db8::1]:1": false,
		"":                        false,
	}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil {
			cases["http://"+n.IP.String()+":8080"] = true
		}
	}
	for url, want := range cases {
		if got := serverOnThisComputer(t.Context(), url); got != want {
			t.Errorf("%q: got %v, want %v", url, got, want)
		}
	}
	off := &Daemon{cfg: Config{ServerBaseURL: "https://192.0.2.10", BranchRunsDisabled: true}}
	if off.branchRunsAllowed(t.Context()) {
		t.Error("runs although it was turned off")
	}
}

func TestDaemonSaysWhenItOpensNoResults(t *testing.T) {
	c := NewClient("http://127.0.0.1")
	has := func(name string) bool {
		return strings.Contains(","+c.capabilities(daemonClientCapabilities())+",", ","+name+",")
	}
	if !has(protocol.DaemonCapabilityBranchRunV1) || has(protocol.DaemonCapabilityBranchRunOffV1) {
		t.Fatal("does not offer results")
	}
	c.branchRunsOff.Store(true)
	if has(protocol.DaemonCapabilityBranchRunV1) || !has(protocol.DaemonCapabilityBranchRunOffV1) {
		t.Fatal("still offers results")
	}
}

func TestPrepareIsRefusedOnTheServersComputer(t *testing.T) {
	s := &branchRunService{
		manager: branchrun.NewManager(t.TempDir(), slog.Default()),
		allowed: func(context.Context) bool { return false },
		reports: make(chan branchrun.State, 4),
	}
	s.manager.Checkout = func(context.Context, branchrun.Request, string) error {
		t.Error("checked the branch out")
		return nil
	}
	id := "33333333-3333-3333-3333-333333333333"
	if _, err := s.carryOut(t.Context(), "runtime", BranchRunCommand{RunID: id, Action: "prepare"}); err != nil {
		t.Fatal(err)
	}
	if got := <-s.reports; got.RunID != id || got.Reason != branchrun.ReasonNotHere {
		t.Fatalf("got %+v", got)
	}
}

func TestNoAccessToARepositoryIsToldApart(t *testing.T) {
	for text, want := range map[string]bool{
		"git clone --bare: fatal: could not read Username for 'https://github.com': terminal prompts disabled: exit status 128":              true,
		"git clone --bare: remote: Repository not found.\nfatal: repository 'https://github.com/example/sample/' not found: exit status 128": true,
		"git clone --bare: fatal: unable to access: Could not resolve host: github.com: exit status 128":                                     false,
	} {
		err := withAccessHint(errors.New(text))
		if errors.Is(err, branchrun.ErrNoAccess) != want || !strings.Contains(err.Error(), text) {
			t.Errorf("%q became %q", text, err)
		}
	}
	if withAccessHint(nil) != nil {
		t.Error("made an error of none")
	}
}
