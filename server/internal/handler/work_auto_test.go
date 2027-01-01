package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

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
