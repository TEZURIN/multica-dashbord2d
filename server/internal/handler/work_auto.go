package handler

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/logger"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// WorkAutoIssue is an issue that goes on without a person.
type WorkAutoIssue struct {
	IssueID string `json:"issue_id"`
	// RootIssueID is the issue a person switched: this one, or one above it.
	RootIssueID string `json:"root_issue_id"`
	EnabledBy   string `json:"enabled_by"`
	DeveloperID string `json:"developer_id"`
	ReviewerID  string `json:"reviewer_id"`
	// Step is what happens next, Reason why it waits (service.WorkAuto...).
	Step      string `json:"step"`
	Reason    string `json:"reason"`
	FixRounds int32  `json:"fix_rounds"`
	Runs      int32  `json:"runs"`
}

type WorkAutoResponse struct {
	Issues      []WorkAutoIssue `json:"issues"`
	TasksAtOnce int             `json:"tasks_at_once"`
	RunLimit    int             `json:"run_limit"`
	FixLimit    int             `json:"fix_limit"`
}

// ListWorkAuto (GET /api/work/auto) lists what goes on without a person.
func (h *Handler) ListWorkAuto(w http.ResponseWriter, r *http.Request) {
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	rows, err := h.Queries.ListWorkAuto(r.Context(), member.WorkspaceID)
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	resp := WorkAutoResponse{
		Issues: []WorkAutoIssue{}, TasksAtOnce: service.WorkAutoTasksAtOnce,
		RunLimit: service.WorkAutoRunLimit, FixLimit: service.WorkAutoFixLimit,
	}
	for _, row := range rows {
		if !hidden.CanSeeProject(row.ProjectID) {
			continue
		}
		resp.Issues = append(resp.Issues, WorkAutoIssue{
			IssueID: uuidToString(row.IssueID), RootIssueID: uuidToString(row.RootIssueID), EnabledBy: uuidToString(row.EnabledBy),
			DeveloperID: uuidToString(row.DeveloperID), ReviewerID: uuidToString(row.ReviewerID),
			Step: row.Step, Reason: row.Reason, FixRounds: row.FixRounds, Runs: row.Runs,
		})
	}
	writeJSON(w, http.StatusOK, resp)
}

type SetWorkAutoRequest struct {
	Enabled     bool   `json:"enabled"`
	DeveloperID string `json:"developer_id"`
	ReviewerID  string `json:"reviewer_id"`
}

// SetWorkAuto (PUT /api/work/auto/{issueId}) switches one issue and its parts.
// Turning it off lets the runs that are going finish.
func (h *Handler) SetWorkAuto(w http.ResponseWriter, r *http.Request) {
	var req SetWorkAutoRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "issueId"))
	if !ok {
		return
	}
	auto := service.WorkAutoService{Tasks: h.TaskService}
	current, err := h.Queries.GetWorkAuto(r.Context(), db.GetWorkAutoParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		h.writeWorkAutoError(w, r, err)
		return
	}
	// Who switched it on can always switch it off.
	if (req.Enabled || !current.Enabled || current.EnabledBy != member.UserID) && !h.requireWorkAutoManager(w, r, member, issue) {
		return
	}
	if !req.Enabled {
		if _, err := auto.TurnOff(r.Context(), issue.WorkspaceID, issue.ID, false, service.TaskCancellationActor{}); err != nil {
			h.writeWorkAutoError(w, r, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}

	proposed := issue.Status == issuestatus.Backlog && parseIssueMetadata(issue.Metadata)["proposal"] == true
	if proposed || issue.TriageState.Valid || issuestatus.IsTerminal(r.Context(), h.Queries, issue.WorkspaceID, issue.Status) {
		writeError(w, http.StatusConflict, "the issue is closed or not accepted yet")
		return
	}
	developer, ok := h.workAutoAgent(w, r, member, req.DeveloperID, "developer")
	if !ok {
		return
	}
	reviewer, ok := h.workAutoAgent(w, r, member, req.ReviewerID, "reviewer")
	if !ok {
		return
	}
	// A rule that has not fired yet must not start a run beside the new ones.
	if _, err := auto.TurnOff(r.Context(), issue.WorkspaceID, issue.ID, false, service.TaskCancellationActor{}); err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	err = h.Queries.DropWorkAutoParts(r.Context(), db.DropWorkAutoPartsParams{WorkspaceID: issue.WorkspaceID, RootIssueID: issue.ID})
	if err == nil {
		err = h.Queries.EnableWorkAuto(r.Context(), db.EnableWorkAutoParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, EnabledBy: member.UserID, DeveloperID: developer, ReviewerID: reviewer,
		})
	}
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	auto.PublishChanged(issue.WorkspaceID)
	w.WriteHeader(http.StatusNoContent)
}

// StopWorkAuto (POST /api/work/auto/stop) ends the runs on everything that
// goes on without a person and switches it off: all of it for an owner or
// admin, what they switched on themselves for anybody else.
func (h *Handler) StopWorkAuto(w http.ResponseWriter, r *http.Request) {
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	rows, err := h.Queries.ListWorkAuto(r.Context(), member.WorkspaceID)
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	auto := service.WorkAutoService{Tasks: h.TaskService}
	actor := h.taskCancellationActor(r.Context(), "member", uuidToString(member.UserID))
	var errs []error
	// Parts go off with the issue a person switched, and so follow it again
	// when it is switched on.
	roots := map[pgtype.UUID]bool{}
	for _, row := range rows {
		if row.EnabledBy != member.UserID && !(projectaccess.IsManagerRole(member.Role) && hidden.CanSeeProject(row.ProjectID)) {
			continue
		}
		if roots[row.RootIssueID] {
			continue
		}
		roots[row.RootIssueID] = true
		if _, err := auto.TurnOff(r.Context(), member.WorkspaceID, row.RootIssueID, true, actor); err != nil {
			errs = append(errs, err)
		}
	}
	if err := errors.Join(errs...); err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// requireWorkAutoManager answers 403 unless the member manages the issue's
// project. An issue without a project is the workspace managers' business.
func (h *Handler) requireWorkAutoManager(w http.ResponseWriter, r *http.Request, member db.Member, issue db.Issue) bool {
	const denied = "only who manages the project can let agents work without a person"
	if projectaccess.IsManagerRole(member.Role) {
		return true
	}
	if !issue.ProjectID.Valid {
		writeError(w, http.StatusForbidden, denied)
		return false
	}
	project, err := h.Queries.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{ID: issue.ProjectID, WorkspaceID: issue.WorkspaceID})
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return false
	}
	return h.requireProjectAccessManager(w, r, member, project, denied)
}

// workAutoAgent resolves an agent a person gave the role to and may run.
func (h *Handler) workAutoAgent(w http.ResponseWriter, r *http.Request, member db.Member, id, role string) (pgtype.UUID, bool) {
	agentID, ok := parseUUIDOrBadRequest(w, id, role+"_id")
	if !ok {
		return pgtype.UUID{}, false
	}
	agent, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{ID: agentID, WorkspaceID: member.WorkspaceID})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		h.writeWorkAutoError(w, r, err)
		return pgtype.UUID{}, false
	}
	// One answer for every case, so it does not say which agents exist.
	if err != nil || agent.WorkRole != role || agent.ArchivedAt.Valid || !agent.RuntimeID.Valid ||
		!service.CanMemberInvokeAgent(r.Context(), h.Queries, agent, member.UserID, member.WorkspaceID) {
		writeError(w, http.StatusForbidden, "you cannot run this "+role)
		return pgtype.UUID{}, false
	}
	return agent.ID, true
}

// mayRecordWorkReview keeps an agent that does not review from writing that
// its own work can be merged.
func (h *Handler) mayRecordWorkReview(w http.ResponseWriter, r *http.Request, issue db.Issue) bool {
	kind, id := h.resolveActor(r, requestUserID(r), uuidToString(issue.WorkspaceID))
	if kind != "agent" {
		return true
	}
	agentID, ok := parseUUIDOrBadRequest(w, id, "agent_id")
	if !ok {
		return false
	}
	agent, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{ID: agentID, WorkspaceID: issue.WorkspaceID})
	if err != nil || agent.WorkRole != "reviewer" {
		writeError(w, http.StatusForbidden, "only an agent with the reviewer role records the result of a review")
		return false
	}
	return true
}

func (h *Handler) writeWorkAutoError(w http.ResponseWriter, r *http.Request, err error) {
	if writeQueryCancellation(w, r, err) {
		return
	}
	slog.WarnContext(r.Context(), "work without a person failed", append(logger.RequestAttrs(r), "error", err)...)
	writeError(w, http.StatusInternalServerError, "failed to change how agents work here")
}
