package handler

import (
	"context"
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/dbid"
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
