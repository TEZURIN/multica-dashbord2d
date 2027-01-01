package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestWorkAutoSwitch(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	agent := func(name, role string) string {
		return dbfx.Agent(t, name, handlerTestRuntimeID(t), testutil.Cols{
			"work_role": role, "custom_env": testutil.Raw("'{}'::jsonb"), "custom_args": testutil.Raw("'[]'::jsonb"),
		})
	}
	developer, reviewer := agent("auto developer", "developer"), agent("auto reviewer", "reviewer")
	issue := dbfx.Issue(t, "goes on by itself")
	closed := dbfx.Issue(t, "over", testutil.Cols{"status": "done"})
	dbfx.Cleanup(t, "DELETE FROM work_auto WHERE issue_id=ANY($1)", []string{issue, closed})

	set := func(userID, issueID string, body map[string]any, want int) {
		t.Helper()
		rec := httptest.NewRecorder()
		testHandler.SetWorkAuto(rec, withURLParam(newRequestAs(userID, "PUT", "/api/work/auto/"+issueID, body), "issueId", issueID))
		if rec.Code != want {
			t.Fatalf("set %v = %d %s, want %d", body, rec.Code, rec.Body.String(), want)
		}
	}
	listed := func() *WorkAutoIssue {
		t.Helper()
		rec := httptest.NewRecorder()
		testHandler.ListWorkAuto(rec, newRequest("GET", "/api/work/auto", nil))
		var resp WorkAutoResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.TasksAtOnce == 0 || resp.RunLimit == 0 || resp.FixLimit == 0 {
			t.Fatalf("limits are missing: %+v", resp)
		}
		for _, one := range resp.Issues {
			if one.IssueID == issue {
				return &one
			}
		}
		return nil
	}
	on := map[string]any{"enabled": true, "developer_id": developer, "reviewer_id": reviewer}
	off := map[string]any{"enabled": false}

	member := createTestUserAndMember(t, "member")
	set(member, issue, on, http.StatusForbidden)
	set(testUserID, issue, map[string]any{"enabled": true, "developer_id": reviewer, "reviewer_id": reviewer}, http.StatusForbidden)
	set(testUserID, issue, map[string]any{"enabled": true, "developer_id": developer}, http.StatusBadRequest)
	set(testUserID, closed, on, http.StatusConflict)
	if listed() != nil {
		t.Fatal("a refused switch turned it on")
	}

	set(testUserID, issue, on, http.StatusNoContent)
	if got := listed(); got == nil || got.RootIssueID != issue || got.EnabledBy != testUserID || got.DeveloperID != developer {
		t.Fatalf("listed %+v", got)
	}
	set(member, issue, off, http.StatusForbidden)
	set(testUserID, issue, off, http.StatusNoContent)
	if listed() != nil {
		t.Fatal("still on")
	}

	set(testUserID, issue, on, http.StatusNoContent)
	stop := func(userID string) {
		t.Helper()
		rec := httptest.NewRecorder()
		testHandler.StopWorkAuto(rec, newRequestAs(userID, "POST", "/api/work/auto/stop", nil))
		if rec.Code != http.StatusNoContent {
			t.Fatalf("stop = %d %s", rec.Code, rec.Body.String())
		}
	}
	stop(member)
	if listed() == nil {
		t.Fatal("a member stopped what somebody else switched on")
	}
	stop(testUserID)
	if listed() != nil {
		t.Fatal("the stop left it on")
	}
}

func TestWorkAutoProjectSwitch(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	agent := func(role string) string {
		return dbfx.Agent(t, "project "+role, handlerTestRuntimeID(t), testutil.Cols{
			"work_role": role, "custom_env": testutil.Raw("'{}'::jsonb"), "custom_args": testutil.Raw("'[]'::jsonb"),
		})
	}
	project := dbfx.Project(t, "goes on by itself")
	archived := dbfx.Project(t, "put away", testutil.Cols{"archived_at": testutil.Raw("now()")})
	issue := dbfx.Issue(t, "kept out", testutil.Cols{"project_id": project})
	dbfx.Cleanup(t, "DELETE FROM work_auto WHERE issue_id=$1", issue)
	dbfx.Cleanup(t, "DELETE FROM work_auto_project WHERE project_id=ANY($1)", []string{project, archived})
	on := map[string]any{"enabled": true, "developer_id": agent("developer"), "reviewer_id": agent("reviewer")}
	off := map[string]any{"enabled": false}

	set := func(userID, projectID string, body map[string]any, want int) {
		t.Helper()
		rec := httptest.NewRecorder()
		testHandler.SetWorkAutoProject(rec, withURLParam(newRequestAs(userID, "PUT", "/api/work/auto/projects/"+projectID, body), "projectId", projectID))
		if rec.Code != want {
			t.Fatalf("set %v = %d %s, want %d", body, rec.Code, rec.Body.String(), want)
		}
	}
	listed := func() *WorkAutoProject {
		t.Helper()
		rec := httptest.NewRecorder()
		testHandler.ListWorkAuto(rec, newRequest("GET", "/api/work/auto", nil))
		var resp WorkAutoResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		for _, one := range resp.Projects {
			if one.ProjectID == project {
				return &one
			}
		}
		return nil
	}

	set(createTestUserAndMember(t, "member"), project, on, http.StatusForbidden)
	set(testUserID, archived, on, http.StatusConflict)
	set(testUserID, issue, on, http.StatusNotFound)
	if listed() != nil {
		t.Fatal("a refused switch turned it on")
	}
	set(testUserID, project, on, http.StatusNoContent)
	rec := httptest.NewRecorder()
	testHandler.SetWorkAuto(rec, withURLParam(newRequest("PUT", "/api/work/auto/"+issue, off), "issueId", issue))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("keep out = %d %s", rec.Code, rec.Body.String())
	}
	if got := listed(); got == nil || got.EnabledBy != testUserID || len(got.OutIssueIDs) != 1 || got.OutIssueIDs[0] != issue {
		t.Fatalf("listed %+v", got)
	}
	set(testUserID, project, off, http.StatusNoContent)
	if listed() != nil {
		t.Fatal("still on")
	}
	set(testUserID, project, on, http.StatusNoContent)
	rec = httptest.NewRecorder()
	testHandler.StopWorkAuto(rec, newRequest("POST", "/api/work/auto/stop", nil))
	if rec.Code != http.StatusNoContent || listed() != nil {
		t.Fatalf("stop = %d, listed %+v", rec.Code, listed())
	}
}

func TestOnlyAReviewerRecordsAReview(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	issue := dbfx.Issue(t, "reviewed")
	key := "review.00000000-0000-4000-8000-000000000001"
	record := func(role string) int {
		t.Helper()
		agent := dbfx.Agent(t, "records as "+role, handlerTestRuntimeID(t), testutil.Cols{
			"work_role": role, "custom_env": testutil.Raw("'{}'::jsonb"), "custom_args": testutil.Raw("'[]'::jsonb"),
		})
		task := dbfx.Task(t, agent, testutil.Cols{"issue_id": issue, "status": "running", "runtime_id": handlerTestRuntimeID(t)})
		req := newRequest("PUT", "/api/issues/"+issue+"/metadata/"+key, map[string]any{"value": "merge 0123456"})
		req.Header.Set("X-Actor-Source", "task_token")
		req.Header.Set("X-Agent-ID", agent)
		req.Header.Set("X-Task-ID", task)
		rec := httptest.NewRecorder()
		testHandler.SetIssueMetadataKey(rec, withURLParams(req, "id", issue, "key", key))
		return rec.Code
	}
	if got := record("developer"); got != http.StatusForbidden {
		t.Errorf("developer = %d, want 403", got)
	}
	if got := record("reviewer"); got != http.StatusOK {
		t.Errorf("reviewer = %d, want 200", got)
	}
}

func TestMergeWorkAuto(t *testing.T) {
	type state struct {
		merges, withoutChecks bool
		head                  string
	}
	allowed := state{merges: true, head: "head-1"}
	for name, tc := range map[string]struct {
		state   state
		arrange func(f *workFixture, gh *fakeWorkGitHub)
		want    string
	}{
		"merges what was reviewed":     {state: allowed},
		"not a commit nobody reviewed": {state: state{merges: true, head: "head-0"}, want: "changed"},
		"not once it is switched off":  {state: state{head: "head-1"}, want: "stopped"},
		"not without checks": {state: allowed, want: "no_checks", arrange: func(_ *workFixture, gh *fakeWorkGitHub) {
			gh.checks = []map[string]any{}
		}},
		"without checks when that is allowed": {state: state{true, true, "head-1"}, arrange: func(_ *workFixture, gh *fakeWorkGitHub) {
			gh.checks = []map[string]any{}
		}},
		"not with a failed check": {state: state{true, true, "head-1"}, want: "checks_failed", arrange: func(_ *workFixture, gh *fakeWorkGitHub) {
			gh.checks = []map[string]any{workCheck("test", "completed", "failure")}
		}},
		"not against the rules of the repository": {state: allowed, want: "rules", arrange: func(_ *workFixture, gh *fakeWorkGitHub) {
			gh.pull["mergeable_state"] = "blocked"
		}},
		"not without the GitHub App": {state: allowed, want: "app_missing", arrange: func(f *workFixture, _ *fakeWorkGitHub) {
			dbfx.Exec(f.t, "DELETE FROM github_installation WHERE workspace_id=$1", f.workspaceID)
		}},
		"not for somebody who may not merge there any more": {state: allowed, want: "connect_github", arrange: func(f *workFixture, _ *fakeWorkGitHub) {
			dbfx.Exec(f.t, "UPDATE member SET role='member' WHERE workspace_id=$1 AND user_id=$2", f.workspaceID, f.owner)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWorkFixture(t)
			prID, issueID := f.pullRequest(7, "open", nil)
			gh := f.connect()
			dbfx.Cleanup(t, "DELETE FROM work_auto WHERE workspace_id=$1", f.workspaceID)
			dbfx.Exec(t, `INSERT INTO work_auto (workspace_id, issue_id, root_issue_id, enabled, enabled_by, developer_id, reviewer_id, merges, merges_without_checks)
				VALUES ($1, $2, $2, true, $3, gen_random_uuid(), gen_random_uuid(), $4, $5)`, f.workspaceID, issueID, f.owner, tc.state.merges, tc.state.withoutChecks)
			if tc.arrange != nil {
				tc.arrange(f, gh)
			}
			got, err := testHandler.MergeWorkAuto(t.Context(), service.WorkAutoMergeRequest{
				WorkspaceID: parseUUID(f.workspaceID), IssueID: parseUUID(issueID), PullRequestID: prID, Head: tc.state.head, UserID: parseUUID(f.owner),
			})
			if err != nil || got != tc.want {
				t.Fatalf("merge = %q, %v, want %q", got, err, tc.want)
			}
			merged := 0
			if tc.want == "" {
				merged = 1
			}
			if gh.mergeCount() != merged {
				t.Fatalf("merges = %d, want %d", gh.mergeCount(), merged)
			}
			if n := dbfx.Count(t, "SELECT count(*) FROM activity_log WHERE issue_id=$1 AND action='pr_merged' AND actor_type='system'", issueID); n != merged {
				t.Fatalf("activities = %d, want %d", n, merged)
			}
		})
	}
}

func TestWorkAutoMergesIsASecondSwitch(t *testing.T) {
	f := newWorkFixture(t)
	_, issueID := f.pullRequest(7, "open", nil)
	project := dbfx.Project(t, "Merges", testutil.Cols{"workspace_id": f.workspaceID})
	dbfx.Cleanup(t, "DELETE FROM work_auto WHERE workspace_id=$1", f.workspaceID)
	dbfx.Cleanup(t, "DELETE FROM work_auto_project WHERE workspace_id=$1", f.workspaceID)
	yes := map[string]any{"merges": true, "merges_without_checks": true}
	ofIssue := func(userID string, want int) {
		t.Helper()
		req := withURLParam(f.request(userID, "PUT", "/api/work/auto/"+issueID+"/merges", yes), "issueId", issueID)
		testutil.Call(t, testHandler.SetWorkAutoMerges, req).Want(want)
	}
	ofProject := func(want int) {
		t.Helper()
		req := withURLParam(f.request(f.owner, "PUT", "/api/work/auto/projects/"+project+"/merges", yes), "projectId", project)
		testutil.Call(t, testHandler.SetWorkAutoProjectMerges, req).Want(want)
	}
	listed := func() WorkAutoResponse {
		t.Helper()
		return testutil.Decode[WorkAutoResponse](t, testHandler.ListWorkAuto, f.request(f.owner, "GET", "/api/work/auto", nil), http.StatusOK)
	}

	// Nothing to add to while the first one is off.
	ofIssue(f.owner, http.StatusConflict)
	ofProject(http.StatusConflict)
	if got := listed().Merging; got != "no_github" {
		t.Fatalf("merging = %q without GitHub", got)
	}
	dbfx.Exec(t, `INSERT INTO work_auto (workspace_id, issue_id, root_issue_id, enabled, enabled_by, developer_id, reviewer_id, project_id)
		VALUES ($1, $2, $2, true, $3, gen_random_uuid(), gen_random_uuid(), $4)`, f.workspaceID, issueID, f.owner, project)
	dbfx.Exec(t, `INSERT INTO work_auto_project (workspace_id, project_id, enabled_by, developer_id, reviewer_id)
		VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid())`, f.workspaceID, project, f.owner)
	f.connect()
	if got := listed(); got.Merging != "ready" || got.Issues[0].Merges || got.Projects[0].Merges {
		t.Fatalf("before: %+v", got)
	}
	ofIssue(f.user("Plain", "member"), http.StatusForbidden)
	// The project takes the issues it brought in along.
	ofProject(http.StatusNoContent)
	if got := listed(); !got.Issues[0].MergesWithoutChecks || !got.Projects[0].Merges {
		t.Fatalf("after: %+v", got)
	}
	// Whoever allows the merging is the one whose rights on GitHub count.
	admin := f.user("Admin", "admin")
	ofIssue(admin, http.StatusNoContent)
	if n := dbfx.Count(t, "SELECT count(*) FROM work_auto WHERE issue_id=$1 AND enabled_by=$2 AND merges_by=$3", issueID, f.owner, admin); n != 1 {
		t.Error("the merge does not go by who allowed it")
	}
}
