package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestUpdateAgentWorkRole(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	agentID := dbfx.Agent(t, "work-role agent", handlerTestRuntimeID(t), testutil.Cols{
		"custom_env": testutil.Raw("'{}'::jsonb"), "custom_args": testutil.Raw("'[]'::jsonb"),
	})
	role := func() string {
		a, err := testHandler.Queries.GetAgent(context.Background(), parseUUID(agentID))
		if err != nil {
			t.Fatal(err)
		}
		return a.WorkRole
	}
	if got := role(); got != "" {
		t.Fatalf("new agent work_role = %q, want none", got)
	}
	update := func(userID string, body map[string]any, headers map[string]string, want int) string {
		t.Helper()
		rec := updateToolDetails(t, agentID, userID, body, headers)
		if rec.Code != want {
			t.Fatalf("update %v = %d %s, want %d", body, rec.Code, rec.Body.String(), want)
		}
		return rec.Body.String()
	}

	var resp AgentResponse
	if err := json.Unmarshal([]byte(update(testUserID, map[string]any{"work_role": "reviewer"}, nil, http.StatusOK)), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.WorkRole != "reviewer" || role() != "reviewer" {
		t.Fatalf("response=%q stored=%q, want reviewer", resp.WorkRole, role())
	}

	update(testUserID, map[string]any{"work_role": "boss"}, nil, http.StatusBadRequest)
	update(createTestUserAndMember(t, "member"), map[string]any{"work_role": "developer"}, nil, http.StatusForbidden)
	update(testUserID, map[string]any{"work_role": "developer"},
		map[string]string{"X-Actor-Source": "task_token", "X-Agent-ID": agentID}, http.StatusForbidden)
	update(testUserID, map[string]any{"description": "Reviews"}, nil, http.StatusOK)
	if got := role(); got != "reviewer" {
		t.Fatalf("other or refused updates changed the role to %q", got)
	}

	update(testUserID, map[string]any{"work_role": ""}, nil, http.StatusOK)
	if got := role(); got != "" {
		t.Fatalf("cleared role is %q", got)
	}
}
