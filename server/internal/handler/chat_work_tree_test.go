package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func createWorkTreeChat(t *testing.T, agentID string, projectID any) ChatSessionResponse {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.CreateChatSession(w, withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/api/chat/sessions", map[string]any{
		"agent_id": agentID, "project_id": projectID, "work_tree": true,
	})))
	if w.Code != http.StatusCreated {
		t.Fatalf("CreateChatSession = %d: %s", w.Code, w.Body.String())
	}
	var session ChatSessionResponse
	if err := json.NewDecoder(w.Body).Decode(&session); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { testPool.Exec(context.Background(), testutil.DeleteChatSessionByID, session.ID) })
	return session
}

// sendAndClaim sends one message the way the panel does and returns what the
// agent's computer is handed for it.
func sendAndClaim(t *testing.T, sessionID, content string) (message, projectID string) {
	t.Helper()
	runtimeID := handlerTestRuntimeID(t)
	dbfx.Exec(t, `UPDATE agent_runtime SET status = 'online', last_seen_at = now() WHERE id = $1`, runtimeID)
	w := httptest.NewRecorder()
	req := withURLParam(newRequest(http.MethodPost, "/api/chat/sessions/"+sessionID+"/messages", map[string]any{"content": content}), "sessionId", sessionID)
	testHandler.SendChatMessage(w, withChatTestWorkspaceCtx(t, req))
	if w.Code != http.StatusCreated {
		t.Fatalf("SendChatMessage = %d: %s", w.Code, w.Body.String())
	}
	var sent SendChatMessageResponse
	if err := json.NewDecoder(w.Body).Decode(&sent); err != nil {
		t.Fatal(err)
	}
	dbfx.Exec(t, `UPDATE agent_task_queue SET priority = 1000 WHERE id = $1`, sent.TaskID)

	w = httptest.NewRecorder()
	testHandler.ClaimTaskByRuntime(w, withURLParam(newOwnerDaemonRequest(http.MethodPost, "/api/daemon/runtimes/"+runtimeID+"/claim", nil), "runtimeId", runtimeID))
	if w.Code != http.StatusOK {
		t.Fatalf("ClaimTaskByRuntime = %d: %s", w.Code, w.Body.String())
	}
	var claim struct {
		Task *struct {
			ID          string `json:"id"`
			ProjectID   string `json:"project_id"`
			ChatMessage string `json:"chat_message"`
		} `json:"task"`
	}
	if err := json.NewDecoder(w.Body).Decode(&claim); err != nil {
		t.Fatal(err)
	}
	if claim.Task == nil || claim.Task.ID != sent.TaskID {
		t.Fatalf("claimed %+v, want task %s", claim.Task, sent.TaskID)
	}
	return claim.Task.ChatMessage, claim.Task.ProjectID
}

func listedWorkTreeScopes(t *testing.T, query string) map[string]string {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.ListChatSessions(w, withChatTestWorkspaceCtx(t, newRequest(http.MethodGet, "/api/chat/sessions"+query, nil)))
	var sessions []ChatSessionResponse
	if err := json.NewDecoder(w.Body).Decode(&sessions); err != nil {
		t.Fatalf("list chats: %d: %v", w.Code, err)
	}
	scopes := make(map[string]string, len(sessions))
	for _, session := range sessions {
		scopes[session.ID] = session.WorkTreeScope
	}
	return scopes
}

func TestWorkTreeChat_ProjectFromMessageToRun(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "WorkTreeChatAgent", []byte("[]"))
	projectID := dbfx.Project(t, "Notes app")
	otherProjectID := dbfx.Project(t, "Another app")
	root := dbfx.Issue(t, "Root", testutil.Cols{"project_id": projectID})
	child := dbfx.Issue(t, "Child", testutil.Cols{"project_id": projectID, "parent_issue_id": root})
	grandchild := dbfx.Issue(t, "Grandchild", testutil.Cols{"project_id": projectID, "parent_issue_id": child, "status": "done"})
	elsewhere := dbfx.Issue(t, "Elsewhere", testutil.Cols{"project_id": otherProjectID})

	session := createWorkTreeChat(t, agentID, projectID)
	if session.WorkTreeScope != workTreeScopeProject || session.ProjectID == nil || *session.ProjectID != projectID {
		t.Fatalf("created = %+v", session)
	}
	for _, query := range []string{"", "?status=all"} {
		if got := listedWorkTreeScopes(t, query)[session.ID]; got != workTreeScopeProject {
			t.Fatalf("list%s scope = %q", query, got)
		}
	}

	message, claimedProject := sendAndClaim(t, session.ID, "Put the tree in order")
	if claimedProject != projectID {
		t.Fatalf("claim project = %q", claimedProject)
	}
	command := "multica issue list --project " + projectID + " --limit 100 --output json"
	for _, want := range []string{"about the whole tree", `"Notes app"`, command, "sub-issues at every level", "Issues of other projects are not part of it"} {
		if !strings.Contains(message, want) {
			t.Errorf("message lacks %q:\n%s", want, message)
		}
	}
	if !strings.HasSuffix(message, "\n\nPut the tree in order") {
		t.Errorf("the user's words changed:\n%s", message)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM chat_message WHERE chat_session_id = $1 AND content = 'Put the tree in order'`, session.ID); n != 1 {
		t.Errorf("stored messages with the user's own words = %d, want 1", n)
	}

	// What that command asks the server for.
	w := httptest.NewRecorder()
	testHandler.ListIssues(w, withChatTestWorkspaceCtx(t, newRequest(http.MethodGet, "/api/issues?"+url.Values{
		"workspace_id": {testWorkspaceID}, "project_id": {projectID}, "limit": {"100"},
	}.Encode(), nil)))
	if w.Code != http.StatusOK {
		t.Fatalf("ListIssues = %d: %s", w.Code, w.Body.String())
	}
	listed := w.Body.String()
	for _, id := range []string{root, child, grandchild} {
		if !strings.Contains(listed, `"id":"`+id+`"`) {
			t.Errorf("the tree lacks issue %s", id)
		}
	}
	if strings.Contains(listed, elsewhere) {
		t.Error("the tree holds an issue of another project")
	}
}

func TestWorkTreeChat_WorkspaceScope(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "WorkTreeWorkspaceAgent", []byte("[]"))
	session := createWorkTreeChat(t, agentID, nil)
	if session.WorkTreeScope != workTreeScopeWorkspace || session.ProjectID != nil {
		t.Fatalf("created = %+v", session)
	}
	message, _ := sendAndClaim(t, session.ID, "What is stuck?")
	if !strings.Contains(message, "every issue of this workspace that you can read") || !strings.Contains(message, "`multica issue list --limit 100") {
		t.Errorf("message = %s", message)
	}
}

func TestWorkTreeChat_KeepsItsProject(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "WorkTreeKeepAgent", []byte("[]"))
	projectID := dbfx.Project(t, "Kept project")
	session := createWorkTreeChat(t, agentID, projectID)

	w := httptest.NewRecorder()
	req := withURLParam(newRequest(http.MethodPatch, "/api/chat/sessions/"+session.ID, map[string]any{"project_id": nil}), "sessionId", session.ID)
	testHandler.UpdateChatSession(w, withChatTestWorkspaceCtx(t, req))
	if w.Code != http.StatusConflict {
		t.Fatalf("moving the chat = %d: %s", w.Code, w.Body.String())
	}

	// A deleted project clears project_id. The chat must not grow to the
	// whole workspace then.
	dbfx.Exec(t, `UPDATE chat_session SET project_id = NULL WHERE id = $1`, session.ID)
	message, claimedProject := sendAndClaim(t, session.ID, "Go on")
	if claimedProject != "" || strings.Contains(message, "multica issue list") || !strings.Contains(message, "can no longer open") {
		t.Errorf("claim after the project is gone: project %q, message:\n%s", claimedProject, message)
	}
}

func TestWorkTreeChat_OtherChatsAreUnchanged(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "WorkTreePlainAgent", []byte("[]"))
	sessionID := createChatSessionWithProjectForTest(t, agentID, dbfx.Project(t, "Plain project"))
	if message, _ := sendAndClaim(t, sessionID, "Hello"); message != "Hello" {
		t.Errorf("message = %q", message)
	}
}
