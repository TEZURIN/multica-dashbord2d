package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/multica-ai/multica/server/pkg/redact"
)

// "Open" on the Work page: the branch of a pull request runs on the computer of
// the person who clicked, and they look at the result.
//
// The code never runs here. The server only passes the person's clicks to a
// daemon that person owns, and what the daemon says back to that person. No
// other member, manager or agent can see a result, start one, or pick somebody
// else's computer: every read names the caller, and every command goes to a
// runtime whose owner is the caller.
//
// The first time a repository runs on a computer, and again when its commands
// change, the daemon only prepares it, and the person is shown what would run.
// What they agreed to is kept and used for the next branch.

const (
	// workRunAnswerWindow is how long a daemon may take to answer a click. A
	// command older than this is never carried out.
	workRunAnswerWindow     = 45 * time.Second
	workRunCommandRetention = 15 * time.Minute

	maxWorkRunReportBytes  = 3 << 20
	maxWorkRunPicture      = 1536 << 10
	maxWorkRunPlanBytes    = 64 << 10
	maxWorkRunCommandRunes = 2000
	maxWorkRunDetailRunes  = 1200
	maxWorkRunLogBytes     = 64 << 10

	// workRunQueued is the reason of a run whose daemon has not answered yet.
	workRunQueued = "queued"

	// workRunNative is the source of a plan that builds a program with a window
	// of its own.
	workRunNative = "native"
)

// The states the client is told beside the stored ones.
const (
	workRunUnanswered  = "unanswered"
	workRunUnreachable = "unreachable"
)

// Whether a computer can be used.
const (
	workComputerReady   = "ready"
	workComputerOffline = "offline"
	workComputerUpdate  = "update"
	// workComputerBlocked: it runs the Multica server, or its owner turned
	// results off there.
	workComputerBlocked = "blocked"
)

type WorkComputer struct {
	// ID is the daemon's; Desktop compares it with the daemon it runs.
	ID    string `json:"id"`
	Name  string `json:"name"`
	State string `json:"state"`

	runtime db.ListOwnComputersRow
}

type WorkRunPlan struct {
	Source    string `json:"source"`
	Install   string `json:"install"`
	Start     string `json:"start"`
	StaticDir string `json:"static_dir"`
	// Picture is how a native program draws its picture. Install is its build
	// and Start what opens its window.
	Picture     string            `json:"picture,omitempty"`
	Scripts     map[string]string `json:"scripts"`
	ScriptsHash string            `json:"scripts_hash"`
}

type WorkRun struct {
	ID string `json:"id"`
	// PullRequestID or ReleaseID says what runs; the other one is empty.
	PullRequestID  string       `json:"pull_request_id"`
	ReleaseID      string       `json:"release_id"`
	ComputerID     string       `json:"computer_id"`
	ComputerName   string       `json:"computer_name"`
	ComputerOnline bool         `json:"computer_online"`
	Branch         string       `json:"branch"`
	HeadSHA        string       `json:"head_sha"`
	Outdated       bool         `json:"outdated"`
	Status         string       `json:"status"`
	Reason         string       `json:"reason"`
	Detail         string       `json:"detail"`
	Plan           *WorkRunPlan `json:"plan"`
	URL            string       `json:"url"`
	PictureAt      *string      `json:"picture_at"`
	ExpiresAt      *string      `json:"expires_at"`
	CreatedAt      string       `json:"created_at"`
}

type WorkRunsResponse struct {
	Runs      []WorkRun      `json:"runs"`
	Computers []WorkComputer `json:"computers"`
}

type WorkRunCommandResponse struct {
	ID string `json:"id"`
	// Status is pending, succeeded, failed or unanswered.
	Status string `json:"status"`
	Error  string `json:"error"`
	Output string `json:"output"`
}

type workRunPayload struct {
	RepoURL     string `json:"repo_url,omitempty"`
	Branch      string `json:"branch,omitempty"`
	Commit      string `json:"commit,omitempty"`
	AppOrigin   string `json:"app_origin,omitempty"`
	Install     string `json:"install,omitempty"`
	Start       string `json:"start,omitempty"`
	ScriptsHash string `json:"scripts_hash,omitempty"`
}

func workRunEnded(status string) bool { return status == "stopped" || status == "failed" }

func parseWorkRunPlan(raw []byte) *WorkRunPlan {
	if len(raw) == 0 {
		return nil
	}
	var plan WorkRunPlan
	if json.Unmarshal(raw, &plan) != nil {
		return nil
	}
	if plan.Scripts == nil {
		plan.Scripts = map[string]string{}
	}
	return &plan
}

// workComputers lists the caller's own computers, one per daemon.
func (h *Handler) workComputers(ctx context.Context, member db.Member) ([]WorkComputer, error) {
	rows, err := h.Queries.ListOwnComputers(ctx, db.ListOwnComputersParams{WorkspaceID: member.WorkspaceID, OwnerID: member.UserID})
	if err != nil {
		return nil, err
	}
	out := []WorkComputer{}
	for _, row := range rows {
		name := strings.TrimSpace(row.CustomName.String)
		if name == "" {
			name = strings.TrimSpace(row.DeviceInfo)
		}
		if name == "" {
			name = row.Name
		}
		c := WorkComputer{ID: row.DaemonID.String, Name: name, State: workComputerOffline, runtime: row}
		if row.Status == "online" {
			c.State = workComputerUpdate
			var meta struct {
				Capabilities []string `json:"capabilities"`
			}
			if json.Unmarshal(row.Metadata, &meta) == nil {
				switch {
				case slices.Contains(meta.Capabilities, protocol.DaemonCapabilityBranchRunOffV1):
					c.State = workComputerBlocked
				case slices.Contains(meta.Capabilities, protocol.DaemonCapabilityBranchRunV1):
					c.State = workComputerReady
				}
			}
		}
		// Rows of one computer are neighbours, the online ones first.
		if n := len(out); n > 0 && out[n-1].ID == c.ID {
			if c.State == workComputerReady && out[n-1].State != workComputerReady {
				out[n-1] = c
			}
			continue
		}
		out = append(out, c)
	}
	return out, nil
}

func (h *Handler) workRunFailure(w http.ResponseWriter, r *http.Request, what string, err error) {
	slog.WarnContext(r.Context(), "work run: "+what, "error", err)
	writeError(w, http.StatusInternalServerError, "failed to handle the result")
}

// ListWorkRuns (GET /api/work/runs) returns the caller's results and computers.
func (h *Handler) ListWorkRuns(w http.ResponseWriter, r *http.Request) {
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	computers, err := h.workComputers(r.Context(), member)
	if err != nil {
		h.workRunFailure(w, r, "list computers", err)
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	rows, err := h.Queries.ListWorkRuns(r.Context(), db.ListWorkRunsParams{HiddenProjectIds: hidden.Param(), WorkspaceID: member.WorkspaceID, UserID: member.UserID})
	if err != nil {
		h.workRunFailure(w, r, "list runs", err)
		return
	}
	resp := WorkRunsResponse{Runs: []WorkRun{}, Computers: computers}
	now := time.Now()
	for _, row := range rows {
		run := WorkRun{
			ID: uuidToString(row.ID), PullRequestID: uuidToString(row.PullRequestID), ReleaseID: uuidToString(row.RepoTagID),
			ComputerID: row.DaemonID, ComputerName: row.ComputerName, ComputerOnline: row.ComputerOnline,
			Branch: row.Branch, HeadSHA: row.HeadSha, Outdated: row.Outdated,
			Status: row.Status, Reason: row.Reason, Detail: row.Detail, Plan: parseWorkRunPlan(row.Plan), URL: row.Url,
			PictureAt: timestampToPtr(row.PictureAt), ExpiresAt: timestampToPtr(row.ExpiresAt), CreatedAt: timestampToString(row.CreatedAt),
		}
		switch {
		case workRunEnded(run.Status):
		case !run.ComputerOnline:
			run.Status = workRunUnreachable
		case run.Reason == workRunQueued && now.Sub(row.UpdatedAt.Time) > workRunAnswerWindow:
			run.Status = workRunUnanswered
		}
		resp.Runs = append(resp.Runs, run)
	}
	writeJSON(w, http.StatusOK, resp)
}

type openWorkRunRequest struct {
	PullRequestID string `json:"pull_request_id"`
	// ReleaseID asks for a release instead of a pull request.
	ReleaseID  string `json:"release_id"`
	ComputerID string `json:"computer_id"`
}

// workRunTarget is what a result shows: the branch of a pull request, or a
// release as its version tag has it.
type workRunTarget struct {
	pullRequestID, repoTagID     pgtype.UUID
	owner, repo, branch, headSHA string
}

func (t workRunTarget) id() pgtype.UUID {
	if t.repoTagID.Valid {
		return t.repoTagID
	}
	return t.pullRequestID
}

// workRunTarget finds what the caller asked to run. ok=false means the
// response is written.
func (h *Handler) workRunTarget(w http.ResponseWriter, r *http.Request, member db.Member, req openWorkRunRequest, hidden projectaccess.Hidden) (target workRunTarget, ok bool) {
	ctx := r.Context()
	if req.ReleaseID != "" {
		id, ok := parseUUIDOrBadRequest(w, req.ReleaseID, "release_id")
		if !ok {
			return target, false
		}
		tag, found, err := h.visibleWorkRepoTag(ctx, member.WorkspaceID, id, hidden)
		if err != nil {
			h.workRunFailure(w, r, "load release", err)
			return target, false
		}
		if !found {
			writeErrorCode(w, http.StatusNotFound, "not_found", "release not found")
			return target, false
		}
		return workRunTarget{repoTagID: tag.ID, owner: tag.RepoOwner, repo: tag.RepoName, branch: tag.Name, headSHA: tag.CommitSha}, true
	}
	id, ok := parseUUIDOrBadRequest(w, req.PullRequestID, "pull_request_id")
	if !ok {
		return target, false
	}
	pr, code, err := h.visibleWorkPullRequest(ctx, member.WorkspaceID, id, hidden)
	if err != nil {
		h.workRunFailure(w, r, "load pull request", err)
		return target, false
	}
	if code != "" {
		status := http.StatusConflict
		if code == "not_found" {
			status = http.StatusNotFound
		}
		writeErrorCode(w, status, code, "this pull request cannot be opened here")
		return target, false
	}
	if pr.HeadSha == "" || pr.Branch.String == "" {
		writeErrorCode(w, http.StatusConflict, "no_branch", "Multica does not know the branch of this pull request yet")
		return target, false
	}
	return workRunTarget{pullRequestID: id, owner: pr.RepoOwner, repo: pr.RepoName, branch: pr.Branch.String, headSHA: pr.HeadSha}, true
}

// OpenWorkRun (POST /api/work/runs) asks one of the caller's computers to
// prepare the branch of a pull request, or a release. It runs nothing unless the caller
// agreed to the same commands on that computer before.
func (h *Handler) OpenWorkRun(w http.ResponseWriter, r *http.Request) {
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	var req openWorkRunRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	target, ok := h.workRunTarget(w, r, member, req, hidden)
	if !ok {
		return
	}
	ctx := r.Context()
	computers, err := h.workComputers(ctx, member)
	if err != nil {
		h.workRunFailure(w, r, "list computers", err)
		return
	}
	at := slices.IndexFunc(computers, func(c WorkComputer) bool { return c.ID == req.ComputerID })
	if at < 0 {
		// Also the answer for a computer that is somebody else's.
		writeErrorCode(w, http.StatusNotFound, "no_computer", "this is not one of your computers")
		return
	}
	computer := computers[at]
	switch computer.State {
	case workComputerOffline:
		writeErrorCode(w, http.StatusConflict, "computer_offline", "this computer is offline")
		return
	case workComputerUpdate:
		writeErrorCode(w, http.StatusConflict, "computer_update", "update Multica on this computer to open results on it")
		return
	case workComputerBlocked:
		writeErrorCode(w, http.StatusConflict, "computer_blocked", "results do not open on this computer")
		return
	}
	if !h.requireMachineGrant(w, r, computer.runtime.ID) {
		return
	}

	live, err := h.Queries.ListLiveWorkRunsOf(ctx, db.ListLiveWorkRunsOfParams{WorkspaceID: member.WorkspaceID, UserID: member.UserID, TargetID: target.id()})
	if err != nil {
		h.workRunFailure(w, r, "list live runs", err)
		return
	}
	for _, old := range live {
		if err := h.stopWorkRun(ctx, member.WorkspaceID, old.ID, old.RuntimeID, "replaced"); err != nil {
			h.workRunFailure(w, r, "stop the last run", err)
			return
		}
	}
	if err := h.Queries.DeleteEndedWorkRunsOf(ctx, db.DeleteEndedWorkRunsOfParams{WorkspaceID: member.WorkspaceID, UserID: member.UserID, TargetID: target.id()}); err != nil {
		h.workRunFailure(w, r, "clear ended runs", err)
		return
	}
	run, err := h.Queries.CreateWorkRun(ctx, db.CreateWorkRunParams{
		WorkspaceID: member.WorkspaceID, ID: dbid.NewV7(), UserID: member.UserID, PullRequestID: target.pullRequestID, RepoTagID: target.repoTagID,
		RuntimeID: computer.runtime.ID, DaemonID: computer.ID,
		RepoUrl: "https://github.com/" + url.PathEscape(target.owner) + "/" + url.PathEscape(target.repo),
		Branch:  target.branch, HeadSha: target.headSHA, AppOrigin: workRunAppOrigin(r.Header.Get("Origin")),
	})
	if err == nil {
		_, err = h.queueWorkRunCommand(ctx, run.WorkspaceID, run.ID, run.RuntimeID, "prepare", workRunPayload{
			RepoURL: run.RepoUrl, Branch: run.Branch, Commit: run.HeadSha, AppOrigin: run.AppOrigin,
		})
	}
	if err != nil {
		h.workRunFailure(w, r, "open", err)
		return
	}
	h.publishWorkRunChanged(run)
	writeJSON(w, http.StatusAccepted, map[string]string{"id": uuidToString(run.ID)})
}

// workRunAppOrigin is the web app the result may be framed by. Desktop is not
// on the web and sends none that counts.
func workRunAppOrigin(origin string) string {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func (h *Handler) queueWorkRunCommand(ctx context.Context, workspaceID, runID, runtimeID pgtype.UUID, action string, payload workRunPayload) (db.WorkRunCommand, error) {
	raw, _ := json.Marshal(payload)
	cmd, err := h.Queries.CreateWorkRunCommand(ctx, db.CreateWorkRunCommandParams{
		WorkspaceID: workspaceID, ID: dbid.NewV7(), RunID: runID, RuntimeID: runtimeID, Action: action, Payload: raw,
	})
	if err == nil {
		h.requestDaemonPendingWork(uuidToString(runtimeID), protocol.PendingWorkKindBranchRun)
	}
	return cmd, err
}

// stopWorkRun ends the run for its person at once and tells the daemon. One
// that is offline now hears it when it next reports on the run.
func (h *Handler) stopWorkRun(ctx context.Context, workspaceID, runID, runtimeID pgtype.UUID, reason string) error {
	if err := h.Queries.EndWorkRun(ctx, db.EndWorkRunParams{WorkspaceID: workspaceID, ID: runID, Reason: reason}); err != nil {
		return err
	}
	_, err := h.queueWorkRunCommand(ctx, workspaceID, runID, runtimeID, "stop", workRunPayload{})
	return err
}

func (h *Handler) publishWorkRunChanged(run db.WorkRun) {
	h.publish(protocol.EventWorkRunChanged, uuidToString(run.WorkspaceID), "member", uuidToString(run.UserID), map[string]any{
		"run_id": uuidToString(run.ID),
	})
}

// loadWorkRun loads one of the caller's own results. Somebody else's is not
// found, whatever their role.
func (h *Handler) loadWorkRun(w http.ResponseWriter, r *http.Request) (db.WorkRun, bool) {
	member, ok := h.workMember(w, r)
	if !ok {
		return db.WorkRun{}, false
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "workRunId"), "run id")
	if !ok {
		return db.WorkRun{}, false
	}
	run, err := h.Queries.GetWorkRun(r.Context(), db.GetWorkRunParams{WorkspaceID: member.WorkspaceID, ID: id, UserID: member.UserID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "result not found")
		return db.WorkRun{}, false
	}
	if err != nil {
		h.workRunFailure(w, r, "load", err)
		return db.WorkRun{}, false
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return db.WorkRun{}, false
	}
	visible := false
	if run.RepoTagID.Valid {
		_, visible, err = h.visibleWorkRepoTag(r.Context(), member.WorkspaceID, run.RepoTagID, hidden)
	} else {
		var code string
		_, code, err = h.visibleWorkPullRequest(r.Context(), member.WorkspaceID, run.PullRequestID, hidden)
		visible = code == ""
	}
	if err != nil {
		h.workRunFailure(w, r, "check project access", err)
		return db.WorkRun{}, false
	}
	if !visible {
		writeError(w, http.StatusNotFound, "result not found")
		return db.WorkRun{}, false
	}
	return run, true
}

type startWorkRunRequest struct {
	Install string `json:"install"`
	Start   string `json:"start"`
	// ScriptsHash names the plan the caller was shown.
	ScriptsHash string `json:"scripts_hash"`
}

// StartWorkRun (POST /api/work/runs/{workRunId}/start) is the caller's yes to the
// commands they were shown, or to their own version of them.
func (h *Handler) StartWorkRun(w http.ResponseWriter, r *http.Request) {
	run, ok := h.loadWorkRun(w, r)
	if !ok {
		return
	}
	var req startWorkRunRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.Install, req.Start = strings.TrimSpace(req.Install), strings.TrimSpace(req.Start)
	plan := parseWorkRunPlan(run.Plan)
	if plan != nil && plan.Source == workRunNative {
		// The daemon runs what the repository says; an edit would be a promise
		// nobody keeps.
		req.Install, req.Start = plan.Install, plan.Start
	}
	switch {
	case run.Status != "ready" || plan == nil:
		writeErrorCode(w, http.StatusConflict, "not_waiting", "this result is not waiting for an answer")
		return
	case req.ScriptsHash != plan.ScriptsHash:
		writeErrorCode(w, http.StatusConflict, "changed", "the commands changed; look at them again")
		return
	case req.Start == "" && plan.Source != "static",
		len([]rune(req.Install)) > maxWorkRunCommandRunes, len([]rune(req.Start)) > maxWorkRunCommandRunes,
		strings.ContainsAny(req.Install+req.Start, "\x00\r\n"):
		writeErrorCode(w, http.StatusBadRequest, "invalid_command", "a command is one line of at most 2000 characters")
		return
	}
	if !h.requireMachineGrant(w, r, run.RuntimeID) {
		return
	}
	if err := h.Queries.SetWorkRunConsent(r.Context(), db.SetWorkRunConsentParams{
		WorkspaceID: run.WorkspaceID, UserID: run.UserID, DaemonID: run.DaemonID, RepoUrl: run.RepoUrl,
		Install: req.Install, Start: req.Start, ScriptsHash: plan.ScriptsHash,
	}); err != nil {
		h.workRunFailure(w, r, "record consent", err)
		return
	}
	if err := h.startWorkRun(r.Context(), run, workRunPayload{Install: req.Install, Start: req.Start, ScriptsHash: plan.ScriptsHash}); err != nil {
		h.workRunFailure(w, r, "start", err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"id": uuidToString(run.ID)})
}

func (h *Handler) startWorkRun(ctx context.Context, run db.WorkRun, payload workRunPayload) error {
	queued, err := h.Queries.QueueWorkRunStart(ctx, db.QueueWorkRunStartParams{WorkspaceID: run.WorkspaceID, ID: run.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // The first of two clicks did it.
	}
	if err != nil {
		return err
	}
	if _, err := h.queueWorkRunCommand(ctx, run.WorkspaceID, run.ID, run.RuntimeID, "start", payload); err != nil {
		return err
	}
	h.publishWorkRunChanged(queued)
	return nil
}

// StopWorkRun (POST /api/work/runs/{workRunId}/stop).
func (h *Handler) StopWorkRun(w http.ResponseWriter, r *http.Request) {
	run, ok := h.loadWorkRun(w, r)
	if !ok {
		return
	}
	if !workRunEnded(run.Status) {
		// An offline computer cannot confirm. It stops the branch when it is
		// back, or at the time limit, and the person is told that.
		reason := "by_person"
		if rt, err := h.Queries.GetAgentRuntime(r.Context(), run.RuntimeID); err != nil || rt.Status != "online" {
			reason = "stop_pending"
		}
		if err := h.stopWorkRun(r.Context(), run.WorkspaceID, run.ID, run.RuntimeID, reason); err != nil {
			h.workRunFailure(w, r, "stop", err)
			return
		}
		h.publishWorkRunChanged(run)
	}
	writeJSON(w, http.StatusOK, map[string]string{"id": uuidToString(run.ID)})
}

// ShareWorkRun (POST /api/work/runs/{workRunId}/share) asks for a link that opens
// the result on another device of the caller, inside their Tailscale network.
func (h *Handler) ShareWorkRun(w http.ResponseWriter, r *http.Request) { h.askWorkRun(w, r, "share") }

func (h *Handler) UnshareWorkRun(w http.ResponseWriter, r *http.Request) {
	h.askWorkRun(w, r, "unshare")
}

func (h *Handler) ReadWorkRunLog(w http.ResponseWriter, r *http.Request) { h.askWorkRun(w, r, "log") }

// OpenWorkRunWindow (POST /api/work/runs/{workRunId}/open) shows the window of a
// built native program, on the computer that built it. Nothing but this click
// opens one.
func (h *Handler) OpenWorkRunWindow(w http.ResponseWriter, r *http.Request) {
	run, ok := h.loadWorkRun(w, r)
	if !ok {
		return
	}
	if plan := parseWorkRunPlan(run.Plan); run.Status != "running" || plan == nil || plan.Source != workRunNative {
		writeErrorCode(w, http.StatusConflict, "no_window", "this result has no window to open")
		return
	}
	if !h.requireMachineGrant(w, r, run.RuntimeID) {
		return
	}
	h.queueWorkRunQuestion(w, r, run, "open")
}

func (h *Handler) askWorkRun(w http.ResponseWriter, r *http.Request, action string) {
	run, ok := h.loadWorkRun(w, r)
	if !ok {
		return
	}
	if workRunEnded(run.Status) {
		writeErrorCode(w, http.StatusConflict, "ended", "this result is not running")
		return
	}
	h.queueWorkRunQuestion(w, r, run, action)
}

// queueWorkRunQuestion queues a command whose answer the caller asks for next.
func (h *Handler) queueWorkRunQuestion(w http.ResponseWriter, r *http.Request, run db.WorkRun, action string) {
	cmd, err := h.queueWorkRunCommand(r.Context(), run.WorkspaceID, run.ID, run.RuntimeID, action, workRunPayload{})
	if err != nil {
		h.workRunFailure(w, r, action, err)
		return
	}
	writeJSON(w, http.StatusAccepted, workRunCommandResponse(cmd, time.Now()))
}

func workRunCommandResponse(cmd db.WorkRunCommand, now time.Time) WorkRunCommandResponse {
	resp := WorkRunCommandResponse{ID: uuidToString(cmd.ID), Status: cmd.Status, Error: cmd.Error, Output: cmd.Output}
	if cmd.Status == "pending" || cmd.Status == "claimed" {
		resp.Status = "pending"
		if now.Sub(cmd.CreatedAt.Time) > workRunAnswerWindow {
			resp.Status = workRunUnanswered
		}
	}
	return resp
}

// GetWorkRunCommand (GET /api/work/runs/{workRunId}/commands/{commandId}).
func (h *Handler) GetWorkRunCommand(w http.ResponseWriter, r *http.Request) {
	run, ok := h.loadWorkRun(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "commandId"), "command id")
	if !ok {
		return
	}
	cmd, err := h.Queries.GetWorkRunCommand(r.Context(), db.GetWorkRunCommandParams{WorkspaceID: run.WorkspaceID, RunID: run.ID, ID: id})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "command not found")
		return
	}
	if err != nil {
		h.workRunFailure(w, r, "load command", err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, workRunCommandResponse(cmd, time.Now()))
}

// GetWorkRunPicture (GET /api/work/runs/{workRunId}/picture) returns the image the
// card shows, taken on the caller's computer.
func (h *Handler) GetWorkRunPicture(w http.ResponseWriter, r *http.Request) {
	run, ok := h.loadWorkRun(w, r)
	if !ok {
		return
	}
	if len(run.Picture) == 0 {
		writeError(w, http.StatusNotFound, "no picture yet")
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	_, _ = w.Write(run.Picture)
}

// Daemon side.

type DaemonWorkRunCommand struct {
	ID          string `json:"id"`
	RunID       string `json:"run_id"`
	Action      string `json:"action"`
	WorkspaceID string `json:"workspace_id"`
	workRunPayload
}

// ClaimWorkRunCommands hands a daemon what its owner clicked.
func (h *Handler) ClaimWorkRunCommands(w http.ResponseWriter, r *http.Request) {
	rt, ok := h.requireDaemonRuntimeAccess(w, r, chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	rows, err := h.Queries.ClaimWorkRunCommands(r.Context(), db.ClaimWorkRunCommandsParams{
		WorkspaceID: rt.WorkspaceID, RuntimeID: rt.ID,
		PendingAfter: pgtype.Timestamptz{Time: time.Now().Add(-workRunAnswerWindow), Valid: true},
	})
	if err != nil {
		h.workRunFailure(w, r, "claim", err)
		return
	}
	slices.SortFunc(rows, func(a, b db.WorkRunCommand) int { return a.CreatedAt.Time.Compare(b.CreatedAt.Time) })
	out := make([]DaemonWorkRunCommand, 0, len(rows))
	for _, c := range rows {
		cmd := DaemonWorkRunCommand{ID: uuidToString(c.ID), RunID: uuidToString(c.RunID), Action: c.Action, WorkspaceID: uuidToString(c.WorkspaceID)}
		_ = json.Unmarshal(c.Payload, &cmd.workRunPayload)
		out = append(out, cmd)
	}
	writeJSON(w, http.StatusOK, map[string]any{"commands": out})
}

type workRunCommandResult struct {
	OK     bool   `json:"ok"`
	Error  string `json:"error"`
	Output string `json:"output"`
}

var workRunCodeRE = regexp.MustCompile(`^[a-z_]{1,40}$`)

// ReportWorkRunCommand records the answer to a claimed command.
func (h *Handler) ReportWorkRunCommand(w http.ResponseWriter, r *http.Request) {
	rt, ok := h.requireDaemonRuntimeAccess(w, r, chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "commandId"), "command id")
	if !ok {
		return
	}
	var req workRunCommandResult
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8*maxWorkRunLogBytes)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	params := db.CompleteWorkRunCommandParams{WorkspaceID: rt.WorkspaceID, ID: id, RuntimeID: rt.ID, Status: "succeeded"}
	if req.OK {
		params.Output = req.Output
		// A link is a key, not text to clean up; anything else is output.
		if !workRunLinkRE.MatchString(req.Output) {
			params.Output = redact.Text(util.SanitizeTextForPostgres(req.Output))
			if len(params.Output) > maxWorkRunLogBytes {
				params.Output = strings.ToValidUTF8(params.Output[len(params.Output)-maxWorkRunLogBytes:], "")
			}
		}
	} else {
		params.Status = "failed"
		params.Error = "failed"
		if workRunCodeRE.MatchString(req.Error) {
			params.Error = req.Error
		}
	}
	if _, err := h.Queries.CompleteWorkRunCommand(r.Context(), params); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "command not found")
			return
		}
		h.workRunFailure(w, r, "record answer", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type workRunReport struct {
	Status    string       `json:"status"`
	Reason    string       `json:"reason"`
	Detail    string       `json:"detail"`
	Plan      *WorkRunPlan `json:"plan"`
	URL       string       `json:"url"`
	ExpiresAt *time.Time   `json:"expires_at"`
	Picture   []byte       `json:"picture"`
}

// The only addresses a result can have: on the computer itself, and inside a
// Tailscale network. The app opens nothing else, whatever a daemon reports.
var (
	workRunURLRE  = regexp.MustCompile(`^http://r[0-9a-f]{32}\.localhost:[0-9]{1,5}/$`)
	workRunLinkRE = regexp.MustCompile(`^http://100\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}:[0-9]{1,5}/__multica/open\?ticket=[0-9a-f]{64}$`)
)

// ReportWorkRun records how a run stands. ended tells the daemon that the
// person does not have this run any more, so it should stop.
func (h *Handler) ReportWorkRun(w http.ResponseWriter, r *http.Request) {
	rt, ok := h.requireDaemonRuntimeAccess(w, r, chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "runId"), "run id")
	if !ok {
		return
	}
	var req workRunReport
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxWorkRunReportBytes)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	switch req.Status {
	case "preparing", "ready", "installing", "starting", "running", "stopped", "failed":
	default:
		writeError(w, http.StatusBadRequest, "invalid status")
		return
	}
	if req.Reason != "" && (!workRunCodeRE.MatchString(req.Reason) || req.Reason == workRunQueued) ||
		req.URL != "" && !workRunURLRE.MatchString(req.URL) {
		writeError(w, http.StatusBadRequest, "invalid report")
		return
	}
	params := db.ReportWorkRunParams{
		WorkspaceID: rt.WorkspaceID, ID: id, RuntimeID: rt.ID,
		Status: req.Status, Reason: req.Reason, Url: req.URL,
		Detail: truncateRunes(redact.Text(util.SanitizeTextForPostgres(req.Detail)), maxWorkRunDetailRunes),
	}
	if req.Status != "running" {
		params.Url = ""
	}
	if req.ExpiresAt != nil {
		params.ExpiresAt = pgtype.Timestamptz{Time: *req.ExpiresAt, Valid: true}
	}
	if req.Status == "ready" {
		raw, err := json.Marshal(req.Plan)
		if err != nil || req.Plan == nil || req.Plan.ScriptsHash == "" || len(raw) > maxWorkRunPlanBytes {
			// Never ask for consent to a partial list of scripts.
			params.Status, params.Reason = "failed", "invalid_plan"
		} else {
			params.Plan = raw
		}
	}
	if len(req.Picture) <= maxWorkRunPicture && bytes.HasPrefix(req.Picture, []byte{0xFF, 0xD8, 0xFF}) {
		params.Picture = req.Picture
	}
	ctx := r.Context()
	run, err := h.Queries.ReportWorkRun(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		writeJSON(w, http.StatusOK, map[string]bool{"ended": true})
		return
	}
	if err != nil {
		h.workRunFailure(w, r, "record report", err)
		return
	}
	h.publishWorkRunChanged(run)
	if run.Status == "ready" && params.Status == "ready" {
		if err := h.startAgreedWorkRun(ctx, run, req.Plan.ScriptsHash); err != nil {
			// The person is asked instead.
			slog.WarnContext(ctx, "work run: start without asking failed", "error", err)
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ended": workRunEnded(run.Status)})
}

// startAgreedWorkRun goes on without asking when the person agreed to exactly
// this plan on this computer before.
func (h *Handler) startAgreedWorkRun(ctx context.Context, run db.WorkRun, scriptsHash string) error {
	consent, err := h.Queries.GetWorkRunConsent(ctx, db.GetWorkRunConsentParams{
		WorkspaceID: run.WorkspaceID, UserID: run.UserID, DaemonID: run.DaemonID, RepoUrl: run.RepoUrl,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	// A later approval in another tab cannot authorize an earlier checkout
	// that is still waiting for its own answer.
	if scriptsHash == "" || consent.ScriptsHash != scriptsHash || !consent.AgreedAt.Time.Before(run.CreatedAt.Time) {
		return nil
	}
	return h.startWorkRun(ctx, run, workRunPayload{Install: consent.Install, Start: consent.Start, ScriptsHash: scriptsHash})
}

// SweepWorkRunCommands deletes answered and expired commands, with the links
// and logs in them.
func SweepWorkRunCommands(ctx context.Context, queries *db.Queries, now time.Time) (int64, error) {
	return queries.DeleteWorkRunCommandsBefore(ctx, pgtype.Timestamptz{Time: now.Add(-workRunCommandRetention), Valid: true})
}
