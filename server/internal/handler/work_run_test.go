package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestWorkRunAccessIsPersonal(t *testing.T) {
	f := newWorkFixture(t)
	other := newWorkFixture(t)
	prID, _ := f.pullRequest(12, "open", nil)
	id := uuidToString(dbid.NewV7())
	dbfx.Exec(t, `INSERT INTO work_run(workspace_id,id,user_id,pull_request_id,runtime_id,daemon_id,repo_url,branch,head_sha,status,plan)
 VALUES($1,$2,$3,$4,$5,'sample','sample','topic','head','ready','{"source":"package","scripts_hash":"current"}')`,
		f.workspaceID, id, f.owner, prID, dbid.NewV7())
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM work_run WHERE workspace_id=$1 AND id=$2`, f.workspaceID, id)
	})
	for _, tc := range []struct {
		fixture *workFixture
		user    string
		want    int
	}{
		{f, f.user("Other admin", "admin"), http.StatusNotFound},
		{other, other.owner, http.StatusNotFound},
		{f, f.user("Guest", "guest"), http.StatusForbidden},
		{f, f.owner, http.StatusConflict},
	} {
		req := tc.fixture.request(tc.user, "POST", "/api/work/runs/"+id+"/start", map[string]string{"scripts_hash": "old", "start": "echo sample"})
		res := testutil.Call(t, testHandler.StartWorkRun, withURLParam(req, "workRunId", id))
		if res.Code != tc.want {
			t.Fatalf("start returned %d, want %d", res.Code, tc.want)
		}
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM work_run_command WHERE workspace_id=$1 AND run_id=$2`, f.workspaceID, id); n != 0 {
		t.Fatal("queued an unauthorized command")
	}
}

// computer registers a daemon of userID with the abilities it announced.
func (f *workFixture) computer(userID, daemonID, status string, capabilities ...string) string {
	f.t.Helper()
	metadata, _ := json.Marshal(map[string]any{"capabilities": capabilities})
	return dbfx.Runtime(f.t, daemonID, testutil.Cols{
		"workspace_id": f.workspaceID, "owner_id": userID, "daemon_id": daemonID, "runtime_mode": "local",
		"status": status, "metadata": string(metadata),
	})
}

func (f *workFixture) open(userID, prID, computerID string) *testutil.Response {
	f.t.Helper()
	return testutil.Call(f.t, testHandler.OpenWorkRun,
		f.request(userID, "POST", "/api/work/runs", map[string]string{"pull_request_id": prID, "computer_id": computerID}))
}

func (f *workFixture) runs(userID string) WorkRunsResponse {
	f.t.Helper()
	var out WorkRunsResponse
	testutil.Call(f.t, testHandler.ListWorkRuns, f.request(userID, "GET", "/api/work/runs", nil)).Want(http.StatusOK).JSON(&out)
	return out
}

// claim is what the daemon of a runtime is told to do, by action.
func (f *workFixture) claim(userID, runtimeID string) map[string]DaemonWorkRunCommand {
	f.t.Helper()
	var out struct {
		Commands []DaemonWorkRunCommand `json:"commands"`
	}
	req := withURLParam(f.request(userID, "POST", "/", nil), "runtimeId", runtimeID)
	testutil.Call(f.t, testHandler.ClaimWorkRunCommands, req).Want(http.StatusOK).JSON(&out)
	byAction := map[string]DaemonWorkRunCommand{}
	for _, c := range out.Commands {
		byAction[c.Action] = c
	}
	return byAction
}

func (f *workFixture) reportRun(userID, runtimeID, runID string, report map[string]any) {
	f.t.Helper()
	req := withURLParams(f.request(userID, "POST", "/", report), "runtimeId", runtimeID, "runId", runID)
	testutil.Call(f.t, testHandler.ReportWorkRun, req).Want(http.StatusOK)
}

func TestOpenWorkRunOnlyOnOwnUsableComputers(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.pullRequest(21, "open", nil)
	colleague := f.user("Colleague", "member")
	f.computer(f.owner, "new", "online", protocol.DaemonCapabilityBranchRunV1)
	f.computer(f.owner, "old", "online")
	f.computer(f.owner, "server", "online", protocol.DaemonCapabilityBranchRunOffV1)
	f.computer(f.owner, "asleep", "offline", protocol.DaemonCapabilityBranchRunV1)
	f.computer(colleague, "theirs", "online", protocol.DaemonCapabilityBranchRunV1)

	states := map[string]string{}
	for _, c := range f.runs(f.owner).Computers {
		states[c.ID] = c.State
	}
	want := map[string]string{"new": "ready", "old": "update", "server": "blocked", "asleep": "offline"}
	if len(states) != len(want) {
		t.Fatalf("computers %v, want %v", states, want)
	}
	for id, state := range want {
		if states[id] != state {
			t.Errorf("%s is %q, want %q", id, states[id], state)
		}
	}
	for id, code := range map[string]int{
		"old": http.StatusConflict, "server": http.StatusConflict, "asleep": http.StatusConflict,
		"theirs": http.StatusNotFound, "": http.StatusNotFound,
	} {
		f.open(f.owner, prID, id).Want(code)
	}
	f.open(f.user("Guest", "guest"), prID, "new").Want(http.StatusForbidden)
	if n := dbfx.Count(t, `SELECT count(*) FROM work_run_command WHERE workspace_id=$1`, f.workspaceID); n != 0 {
		t.Fatalf("%d commands were queued", n)
	}
	f.open(f.owner, prID, "new").Want(http.StatusAccepted)
	if got := f.runs(colleague).Runs; len(got) != 0 {
		t.Fatalf("a colleague sees %+v", got)
	}
}

func TestWorkRunAsksOnceAndAgainWhenCommandsChange(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.pullRequest(22, "open", nil)
	runtimeID := f.computer(f.owner, "laptop", "online", protocol.DaemonCapabilityBranchRunV1)
	otherRuntime := f.computer(f.owner, "desktop", "online", protocol.DaemonCapabilityBranchRunV1)

	// ready opens the branch and answers for the daemon with a plan.
	ready := func(computer, runtime, hash string) string {
		t.Helper()
		var opened struct{ ID string }
		f.open(f.owner, prID, computer).Want(http.StatusAccepted).JSON(&opened)
		if _, ok := f.claim(f.owner, runtime)["prepare"]; !ok {
			t.Fatal("the daemon was not asked to prepare")
		}
		f.reportRun(f.owner, runtime, opened.ID, map[string]any{"status": "ready", "plan": map[string]any{
			"source": "package", "install": "npm ci", "start": "npm run dev", "scripts_hash": hash,
		}})
		return opened.ID
	}
	started := func(runtime string) (DaemonWorkRunCommand, bool) {
		cmd, ok := f.claim(f.owner, runtime)["start"]
		return cmd, ok
	}

	first := ready("laptop", runtimeID, "one")
	if cmd, ok := started(runtimeID); ok {
		t.Fatalf("started without asking: %+v", cmd)
	}
	agree := f.request(f.owner, "POST", "/", map[string]string{"install": "npm ci", "start": "npm run dev -- --open", "scripts_hash": "one"})
	testutil.Call(t, testHandler.StartWorkRun, withURLParam(agree, "workRunId", first)).Want(http.StatusAccepted)
	if cmd, ok := started(runtimeID); !ok || cmd.Start != "npm run dev -- --open" {
		t.Fatalf("got %+v, want what the person wrote", cmd)
	}

	ready("laptop", runtimeID, "one")
	if cmd, ok := started(runtimeID); !ok || cmd.Start != "npm run dev -- --open" {
		t.Fatalf("asked again for the same commands: %+v", cmd)
	}
	ready("laptop", runtimeID, "two")
	if cmd, ok := started(runtimeID); ok {
		t.Fatalf("ran changed commands without asking: %+v", cmd)
	}
	ready("desktop", otherRuntime, "one")
	if cmd, ok := started(otherRuntime); ok {
		t.Fatalf("a yes for one computer counted on another: %+v", cmd)
	}
}

func TestStopWorkRunSaysWhenTheComputerIsAway(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.pullRequest(23, "open", nil)
	runtimeID := f.computer(f.owner, "laptop", "online", protocol.DaemonCapabilityBranchRunV1)
	var opened struct{ ID string }
	f.open(f.owner, prID, "laptop").Want(http.StatusAccepted).JSON(&opened)
	dbfx.Exec(t, `UPDATE agent_runtime SET status = 'offline' WHERE id = $1`, runtimeID)
	stop := withURLParam(f.request(f.owner, "POST", "/", nil), "workRunId", opened.ID)
	testutil.Call(t, testHandler.StopWorkRun, stop).Want(http.StatusOK)
	if got := f.runs(f.owner).Runs; len(got) != 1 || got[0].Status != "stopped" || got[0].Reason != "stop_pending" {
		t.Fatalf("got %+v", got)
	}
}

func TestNativeWorkRunOpensItsWindowOnRequest(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.pullRequest(24, "open", nil)
	runtimeID := f.computer(f.owner, "laptop", "online", protocol.DaemonCapabilityBranchRunV1)
	var opened struct{ ID string }
	f.open(f.owner, prID, "laptop").Want(http.StatusAccepted).JSON(&opened)
	f.claim(f.owner, runtimeID)
	window := func(userID string) *testutil.Response {
		t.Helper()
		return testutil.Call(t, testHandler.OpenWorkRunWindow, withURLParam(f.request(userID, "POST", "/", nil), "workRunId", opened.ID))
	}
	f.reportRun(f.owner, runtimeID, opened.ID, map[string]any{"status": "ready", "plan": map[string]any{
		"source": "native", "install": "make", "start": "out/app", "picture": "out/app --shot {picture}", "scripts_hash": "one",
	}})
	if got := f.runs(f.owner).Runs; len(got) != 1 || got[0].Plan == nil || got[0].Plan.Picture != "out/app --shot {picture}" {
		t.Fatalf("the person is shown %+v", got)
	}
	window(f.owner).Want(http.StatusConflict)

	agree := f.request(f.owner, "POST", "/", map[string]string{"install": "", "start": "something else", "scripts_hash": "one"})
	testutil.Call(t, testHandler.StartWorkRun, withURLParam(agree, "workRunId", opened.ID)).Want(http.StatusAccepted)
	if cmd := f.claim(f.owner, runtimeID)["start"]; cmd.Install != "make" || cmd.Start != "out/app" {
		t.Fatalf("got %+v, want what the repository says", cmd)
	}
	f.reportRun(f.owner, runtimeID, opened.ID, map[string]any{"status": "running"})
	if cmd, ok := f.claim(f.owner, runtimeID)["open"]; ok {
		t.Fatalf("a window opens by itself: %+v", cmd)
	}
	window(f.user("Other admin", "admin")).Want(http.StatusNotFound)
	window(f.owner).Want(http.StatusAccepted)
	if _, ok := f.claim(f.owner, runtimeID)["open"]; !ok {
		t.Fatal("the daemon was not asked to open the window")
	}
}
