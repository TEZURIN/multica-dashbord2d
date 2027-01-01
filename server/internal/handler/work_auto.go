package handler

import (
	"context"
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
	// Merges: it merges by itself when it is ready.
	Merges              bool `json:"merges"`
	MergesWithoutChecks bool `json:"merges_without_checks"`
}

// WorkAutoProject is a project whose issues go on without a person once a
// person starts them.
type WorkAutoProject struct {
	ProjectID   string `json:"project_id"`
	EnabledBy   string `json:"enabled_by"`
	DeveloperID string `json:"developer_id"`
	ReviewerID  string `json:"reviewer_id"`

	Merges              bool `json:"merges"`
	MergesWithoutChecks bool `json:"merges_without_checks"`
	// OutIssueIDs are the issues its switch does not bring in.
	OutIssueIDs []string `json:"out_issue_ids"`
}

type WorkAutoResponse struct {
	Issues      []WorkAutoIssue   `json:"issues"`
	Projects    []WorkAutoProject `json:"projects"`
	TasksAtOnce int               `json:"tasks_at_once"`
	RunLimit    int               `json:"run_limit"`
	FixLimit    int               `json:"fix_limit"`
	// Merging is "ready", or "no_github" when nothing can be merged from here.
	Merging string `json:"merging"`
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
		Issues: []WorkAutoIssue{}, Projects: []WorkAutoProject{}, TasksAtOnce: service.WorkAutoTasksAtOnce,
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
			Merges: row.Merges, MergesWithoutChecks: row.MergesWithoutChecks,
		})
	}
	if resp.Merging, err = h.workAutoMerging(r.Context(), member.WorkspaceID); err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	projects, err := h.Queries.ListWorkAutoProjects(r.Context(), member.WorkspaceID)
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	for _, row := range projects {
		if !hidden.CanSeeProject(row.ProjectID) {
			continue
		}
		out := make([]string, len(row.OutIssueIds))
		for i, id := range row.OutIssueIds {
			out[i] = uuidToString(id)
		}
		resp.Projects = append(resp.Projects, WorkAutoProject{
			ProjectID: uuidToString(row.ProjectID), EnabledBy: uuidToString(row.EnabledBy),
			DeveloperID: uuidToString(row.DeveloperID), ReviewerID: uuidToString(row.ReviewerID), OutIssueIDs: out,
			Merges: row.Merges, MergesWithoutChecks: row.MergesWithoutChecks,
		})
	}
	writeJSON(w, http.StatusOK, resp)
}

// workAutoMerging says whether the workspace has a GitHub App to merge with.
// Whether it covers a repository shows when something is ready there.
func (h *Handler) workAutoMerging(ctx context.Context, workspaceID pgtype.UUID) (string, error) {
	const none = "no_github"
	ws, err := h.getWorkspace(ctx, workspaceID)
	if err != nil || !githubFeaturesEnabled(ws) || !h.PRRefresh.Enabled() {
		return none, err
	}
	installations, err := h.Queries.ListGitHubInstallationsByWorkspace(ctx, workspaceID)
	if err != nil || len(installations) == 0 {
		return none, err
	}
	return "ready", nil
}

type SetWorkAutoRequest struct {
	Enabled     bool   `json:"enabled"`
	DeveloperID string `json:"developer_id"`
	ReviewerID  string `json:"reviewer_id"`
	SetWorkAutoMergesRequest
}

// SetWorkAutoMergesRequest is the second switch: merging by itself as well.
type SetWorkAutoMergesRequest struct {
	Merges              bool `json:"merges"`
	MergesWithoutChecks bool `json:"merges_without_checks"`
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
	if (req.Enabled || !current.Enabled || current.EnabledBy != member.UserID) && !h.requireWorkAutoManager(w, r, member, issue.ProjectID) {
		return
	}
	if !req.Enabled {
		// First, so that the switch of its project does not bring it in meanwhile.
		err := h.Queries.KeepOutOfWorkAutoProject(r.Context(), db.KeepOutOfWorkAutoProjectParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
		if err != nil {
			h.writeWorkAutoError(w, r, err)
			return
		}
		off, err := auto.TurnOff(r.Context(), issue.WorkspaceID, issue.ID, false, service.TaskCancellationActor{})
		if err != nil {
			h.writeWorkAutoError(w, r, err)
			return
		}
		if !off {
			auto.PublishChanged(issue.WorkspaceID)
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
	if err == nil && req.Merges {
		_, err = h.Queries.SetWorkAutoMerges(r.Context(), db.SetWorkAutoMergesParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Merges: true, MergesWithoutChecks: req.MergesWithoutChecks, MergesBy: member.UserID,
		})
	}
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	auto.PublishChanged(issue.WorkspaceID)
	w.WriteHeader(http.StatusNoContent)
}

// SetWorkAutoProject (PUT /api/work/auto/projects/{projectId}) switches a whole
// project. What is going on already stays as it is when it is turned on.
func (h *Handler) SetWorkAutoProject(w http.ResponseWriter, r *http.Request) {
	var req SetWorkAutoRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	projectID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "projectId"), "project_id")
	if !ok {
		return
	}
	project, ok := h.workAutoProject(w, r, member, projectID)
	if !ok {
		return
	}
	auto := service.WorkAutoService{Tasks: h.TaskService}
	if !req.Enabled {
		if err := auto.TurnOffProject(r.Context(), project.WorkspaceID, project.ID, false, service.TaskCancellationActor{}); err != nil {
			h.writeWorkAutoError(w, r, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if project.ArchivedAt.Valid {
		writeError(w, http.StatusConflict, "the project is archived")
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
	if err := auto.TurnOnProject(r.Context(), db.EnableWorkAutoProjectParams{
		EnabledBy: member.UserID, DeveloperID: developer, ReviewerID: reviewer, WorkspaceID: project.WorkspaceID, ProjectID: project.ID,
	}); err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	if req.Merges {
		if _, err := auto.SetProjectMerges(r.Context(), db.SetWorkAutoProjectMergesParams{
			WorkspaceID: project.WorkspaceID, ProjectID: project.ID, Merges: true, MergesWithoutChecks: req.MergesWithoutChecks, MergesBy: member.UserID,
		}); err != nil {
			h.writeWorkAutoError(w, r, err)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// workAutoProject resolves a project the member manages, or answers.
func (h *Handler) workAutoProject(w http.ResponseWriter, r *http.Request, member db.Member, id pgtype.UUID) (db.Project, bool) {
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return db.Project{}, false
	}
	project, err := h.Queries.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{ID: id, WorkspaceID: member.WorkspaceID})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		h.writeWorkAutoError(w, r, err)
		return project, false
	}
	if err != nil || !hidden.CanSeeProject(project.ID) {
		writeError(w, http.StatusNotFound, "project not found")
		return project, false
	}
	return project, h.requireWorkAutoManager(w, r, member, project.ID)
}

// SetWorkAutoMerges (PUT /api/work/auto/{issueId}/merges) lets an issue that
// goes on without a person merge by itself too, or takes that back.
func (h *Handler) SetWorkAutoMerges(w http.ResponseWriter, r *http.Request) {
	req, member, ok := h.workAutoMergesRequest(w, r)
	if !ok {
		return
	}
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "issueId"))
	if !ok || !h.requireWorkAutoManager(w, r, member, issue.ProjectID) {
		return
	}
	n, err := h.Queries.SetWorkAutoMerges(r.Context(), db.SetWorkAutoMergesParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Merges: req.Merges, MergesWithoutChecks: req.MergesWithoutChecks, MergesBy: member.UserID,
	})
	h.answerWorkAutoMerges(w, r, member.WorkspaceID, n, err)
}

// SetWorkAutoProjectMerges (PUT /api/work/auto/projects/{projectId}/merges)
// does the same for a project and the issues its switch brought in.
func (h *Handler) SetWorkAutoProjectMerges(w http.ResponseWriter, r *http.Request) {
	req, member, ok := h.workAutoMergesRequest(w, r)
	if !ok {
		return
	}
	projectID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "projectId"), "project_id")
	if !ok {
		return
	}
	project, ok := h.workAutoProject(w, r, member, projectID)
	if !ok {
		return
	}
	auto := service.WorkAutoService{Tasks: h.TaskService}
	n, err := auto.SetProjectMerges(r.Context(), db.SetWorkAutoProjectMergesParams{
		WorkspaceID: project.WorkspaceID, ProjectID: project.ID, Merges: req.Merges, MergesWithoutChecks: req.MergesWithoutChecks, MergesBy: member.UserID,
	})
	h.answerWorkAutoMerges(w, r, member.WorkspaceID, n, err)
}

func (h *Handler) workAutoMergesRequest(w http.ResponseWriter, r *http.Request) (SetWorkAutoMergesRequest, db.Member, bool) {
	var req SetWorkAutoMergesRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return req, db.Member{}, false
	}
	req.MergesWithoutChecks = req.MergesWithoutChecks && req.Merges
	member, ok := h.workMember(w, r)
	return req, member, ok
}

// answerWorkAutoMerges refuses the second switch where the first is off.
func (h *Handler) answerWorkAutoMerges(w http.ResponseWriter, r *http.Request, ws pgtype.UUID, n int64, err error) {
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	if n == 0 {
		writeError(w, http.StatusConflict, "it does not go on without a person")
		return
	}
	auto := service.WorkAutoService{Tasks: h.TaskService}
	auto.PublishChanged(ws)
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
	projects, err := h.Queries.ListWorkAutoProjects(r.Context(), member.WorkspaceID)
	if err != nil {
		h.writeWorkAutoError(w, r, err)
		return
	}
	mayStop := func(enabledBy, projectID pgtype.UUID) bool {
		return enabledBy == member.UserID || projectaccess.IsManagerRole(member.Role) && hidden.CanSeeProject(projectID)
	}
	auto := service.WorkAutoService{Tasks: h.TaskService}
	actor := h.taskCancellationActor(r.Context(), "member", uuidToString(member.UserID))
	var errs []error
	// Projects first, so that they bring in nothing new.
	for _, row := range projects {
		if mayStop(row.EnabledBy, row.ProjectID) {
			errs = append(errs, auto.TurnOffProject(r.Context(), member.WorkspaceID, row.ProjectID, true, actor))
		}
	}
	// Parts go off with the issue a person switched, and so follow it again
	// when it is switched on.
	roots := map[pgtype.UUID]bool{}
	for _, row := range rows {
		if !mayStop(row.EnabledBy, row.ProjectID) || roots[row.RootIssueID] {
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

// requireWorkAutoManager answers 403 unless the member manages the
// project. An issue without a project is the workspace managers' business.
func (h *Handler) requireWorkAutoManager(w http.ResponseWriter, r *http.Request, member db.Member, projectID pgtype.UUID) bool {
	const denied = "only who manages the project can let agents work without a person"
	if projectaccess.IsManagerRole(member.Role) {
		return true
	}
	if !projectID.Valid {
		writeError(w, http.StatusForbidden, denied)
		return false
	}
	project, err := h.Queries.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{ID: projectID, WorkspaceID: member.WorkspaceID})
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
