package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/sync/errgroup"

	"github.com/multica-ai/multica/server/internal/integrations/ghsnapshot"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/qoderruntime"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Merging from the Work page.
//
// A person asks for a preview, which reads the pull request live from GitHub
// and lists everything that stands in the way, and then confirms what they
// were shown: the merge names the commit and the branch it goes into, and is
// refused when either moved. Multica adds its own conditions (green checks, no
// requested changes) on top of the repository's rules and never bypasses
// those: GitHub decides last. Agents cannot reach these routes.

const workMergeTimeout = 25 * time.Second

// Why a pull request cannot be merged. Clients translate these; an unknown one
// must still read as "not mergeable".
const (
	mergeBlockedProvider         = "provider_unsupported"
	mergeBlockedAppMissing       = "app_missing"
	mergeBlockedGitHubOff        = "github_off"
	mergeBlockedPermission       = "app_permission"
	mergeBlockedNoGitHub         = "connect_github"
	mergeBlockedNotAllowed       = "no_repo_access"
	mergeBlockedMerged           = "merged"
	mergeBlockedClosed           = "closed"
	mergeBlockedDraft            = "draft"
	mergeBlockedConflict         = "conflict"
	mergeBlockedChecksFailed     = "checks_failed"
	mergeBlockedChecksRunning    = "checks_running"
	mergeBlockedChangesRequested = "changes_requested"
	mergeBlockedBehind           = "behind"
	mergeBlockedRules            = "rules"
	mergeBlockedUnknown          = "unknown"
	// For shared pull requests, and the pull requests in them.
	mergeBlockedInShared        = "in_shared"
	mergeBlockedOutdated        = "outdated"
	mergeBlockedSourcesNotReady = "sources_not_ready"
	mergeBlockedMergeCommit     = "needs_merge_commit"
)

type WorkMergeBlocker struct {
	Code string `json:"code"`
	// Details names what the code is about: failed checks, or the people who
	// asked for changes.
	Details []string `json:"details"`
}

type WorkMergePullRequest struct {
	ID        string `json:"id"`
	Number    int32  `json:"number"`
	Title     string `json:"title"`
	HtmlURL   string `json:"html_url"`
	RepoOwner string `json:"repo_owner"`
	RepoName  string `json:"repo_name"`
	Branch    string `json:"branch"`
	Base      string `json:"base"`
	HeadSHA   string `json:"head_sha"`
	State     string `json:"state"`
}

type WorkMergePreview struct {
	PullRequest WorkMergePullRequest `json:"pull_request"`
	Issues      []WorkIssueRef       `json:"issues"`
	// ChecksTotal is zero when the repository runs no checks on this commit.
	// That does not block a merge, but the person should know.
	ChecksTotal int                `json:"checks_total"`
	Methods     []string           `json:"methods"`
	Blockers    []WorkMergeBlocker `json:"blockers"`
}

func (p *WorkMergePreview) block(code string, details ...string) {
	if details == nil {
		details = []string{}
	}
	p.Blockers = append(p.Blockers, WorkMergeBlocker{Code: code, Details: details})
}

// githubRepoAPI calls one repository with a token bound to it.
type githubRepoAPI struct {
	token       string
	owner, repo string
}

// githubRefusal is a reply other than 2xx.
type githubRefusal struct {
	Status  int
	Message string
}

func (e *githubRefusal) Error() string {
	return fmt.Sprintf("github status %d: %s", e.Status, e.Message)
}

func githubRefusalStatus(err error) int {
	var refusal *githubRefusal
	if errors.As(err, &refusal) {
		return refusal.Status
	}
	return 0
}

func (c githubRepoAPI) do(ctx context.Context, method, path string, body, out any) error {
	var payload io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = bytes.NewReader(encoded)
	}
	endpoint := strings.TrimRight(githubAPIBase, "/") + "/repos/" + url.PathEscape(c.owner) + "/" + url.PathEscape(c.repo) + path
	req, err := http.NewRequestWithContext(ctx, method, endpoint, payload)
	if err != nil {
		return err
	}
	setGitHubAPIHeaders(req, c.token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, githubAPIResponseLimit))
	if err != nil {
		return err
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		var reply struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &reply)
		return &githubRefusal{Status: res.StatusCode, Message: reply.Message}
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}

func (c githubRepoAPI) pullRequest(ctx context.Context, number int32) (githubPullRequestJSON, error) {
	var pull githubPullRequestJSON
	raw := json.RawMessage{}
	if err := c.do(ctx, http.MethodGet, "/pulls/"+strconv.Itoa(int(number)), nil, &raw); err != nil {
		return pull, err
	}
	if err := json.Unmarshal(raw, &pull); err != nil || pull.Head.SHA == "" {
		return pull, errors.New("github returned an unreadable pull request")
	}
	pull.raw = raw
	return pull, nil
}

// changeRequesters lists who asked for changes and has not approved since.
func (c githubRepoAPI) changeRequesters(ctx context.Context, number int32) ([]string, error) {
	latest := map[string]string{}
	order := []string{}
	for page := 1; ; page++ {
		var reviews []struct {
			State string `json:"state"`
			User  struct {
				Login string `json:"login"`
			} `json:"user"`
		}
		path := fmt.Sprintf("/pulls/%d/reviews?per_page=100&page=%d", number, page)
		if err := c.do(ctx, http.MethodGet, path, nil, &reviews); err != nil {
			return nil, err
		}
		for _, review := range reviews {
			switch review.State {
			case "APPROVED", "CHANGES_REQUESTED", "DISMISSED":
				if _, seen := latest[review.User.Login]; !seen {
					order = append(order, review.User.Login)
				}
				latest[review.User.Login] = review.State
			}
		}
		if len(reviews) < 100 {
			break
		}
	}
	out := []string{}
	for _, login := range order {
		if latest[login] == "CHANGES_REQUESTED" {
			out = append(out, login)
		}
	}
	return out, nil
}

// canWrite reports whether the GitHub account may push to the repository. The
// id must match too: a login can be given up and taken by someone else.
func (c githubRepoAPI) canWrite(ctx context.Context, login string, userID int64) (bool, error) {
	var reply struct {
		Permission string `json:"permission"`
		User       struct {
			ID int64 `json:"id"`
		} `json:"user"`
	}
	err := c.do(ctx, http.MethodGet, "/collaborators/"+url.PathEscape(login)+"/permission", nil, &reply)
	if status := githubRefusalStatus(err); status == http.StatusNotFound {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return reply.User.ID == userID && (reply.Permission == "admin" || reply.Permission == "write"), nil
}

type githubPullRequestJSON struct {
	Number         int32  `json:"number"`
	Title          string `json:"title"`
	HTMLURL        string `json:"html_url"`
	State          string `json:"state"`
	Draft          bool   `json:"draft"`
	Merged         bool   `json:"merged"`
	Mergeable      *bool  `json:"mergeable"`
	MergeableState string `json:"mergeable_state"`
	Head           struct {
		Ref  string `json:"ref"`
		SHA  string `json:"sha"`
		Repo *struct {
			FullName string `json:"full_name"`
		} `json:"repo"`
	} `json:"head"`
	Base struct {
		Ref string `json:"ref"`
	} `json:"base"`

	raw json.RawMessage
}

// mirrorGitHubPullRequest stores a pull request just read from GitHub the way
// its webhook would. The webhook still arrives; a repeat changes nothing.
func (h *Handler) mirrorGitHubPullRequest(ctx context.Context, installationID int64, owner, repo, action string, pull githubPullRequestJSON) {
	body, err := json.Marshal(map[string]any{
		"action":       action,
		"pull_request": pull.raw,
		"repository":   map[string]any{"name": repo, "owner": map[string]any{"login": owner}},
		"installation": map[string]any{"id": installationID},
	})
	if err != nil {
		slog.WarnContext(ctx, "github: mirror pull request failed", "error", err)
		return
	}
	h.handlePullRequestEvent(ctx, body)
}

// workMergeTarget is the pull request a merge route names, and who asks.
type workMergeTarget struct {
	member   db.Member
	pr       db.GithubPullRequest
	github   bool
	issueIDs []pgtype.UUID
	preview  WorkMergePreview
}

// loadWorkMergeTarget answers 404 for a pull request of another workspace and
// for one whose issues the caller cannot see.
func (h *Handler) loadWorkMergeTarget(w http.ResponseWriter, r *http.Request) (workMergeTarget, bool) {
	var t workMergeTarget
	member, ok := h.workMember(w, r)
	if !ok {
		return t, false
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "prId"), "pull request id")
	if !ok {
		return t, false
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return t, false
	}
	t, err := h.findWorkMergeTarget(r.Context(), member, hidden, id)
	if err != nil {
		slog.WarnContext(r.Context(), "merge: load pull request failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load the pull request")
		return t, false
	}
	if len(t.preview.Issues) == 0 {
		writeError(w, http.StatusNotFound, "pull request not found")
		return t, false
	}
	return t, true
}

// findWorkMergeTarget names no issues for a pull request that does not exist
// in the workspace or whose issues the member cannot see.
func (h *Handler) findWorkMergeTarget(ctx context.Context, member db.Member, hidden projectaccess.Hidden, id pgtype.UUID) (workMergeTarget, error) {
	t := workMergeTarget{member: member}
	found, exists, err := h.findPullRequestByID(ctx, member.WorkspaceID, id)
	if err == nil && exists {
		t.github = found.github
		if found.github {
			t.pr, err = h.Queries.GetGitHubPullRequestInWorkspace(ctx, db.GetGitHubPullRequestInWorkspaceParams{ID: id, WorkspaceID: member.WorkspaceID})
			if err == nil {
				t.issueIDs, err = h.Queries.ListWorkPullRequestIssueIDs(ctx, db.ListWorkPullRequestIssueIDsParams{
					PullRequestID: id, WorkspaceID: member.WorkspaceID,
				})
			}
		} else {
			t.issueIDs, err = h.Queries.ListIssueIDsForVCSPullRequest(ctx, id)
		}
	}
	if err != nil {
		return t, err
	}
	t.preview = WorkMergePreview{
		PullRequest: WorkMergePullRequest{
			ID: uuidToString(id), Number: found.Number, HtmlURL: found.URL,
			RepoOwner: found.RepoOwner, RepoName: found.RepoName,
		},
		Issues:   []WorkIssueRef{},
		Methods:  []string{},
		Blockers: []WorkMergeBlocker{},
	}
	prefix := h.getIssuePrefix(ctx, member.WorkspaceID)
	for _, issueID := range t.issueIDs {
		issue, err := h.Queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: issueID, WorkspaceID: member.WorkspaceID})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return t, err
		}
		if hidden.CanSeeProject(issue.ProjectID) {
			t.preview.Issues = append(t.preview.Issues, WorkIssueRef{
				ID: uuidToString(issue.ID), Identifier: prefix + "-" + strconv.Itoa(int(issue.Number)), Title: issue.Title,
				ProjectID: uuidToPtr(issue.ProjectID),
			})
		}
	}
	return t, nil
}

// checkWorkMerge fills the target's preview from GitHub as it is now. An error
// means GitHub could not be asked; everything GitHub did answer that stands in
// the way is a blocker.
func (h *Handler) checkWorkMerge(ctx context.Context, t *workMergeTarget) (githubRepoAPI, int64, error) {
	var api githubRepoAPI
	p := &t.preview
	if !t.github {
		p.block(mergeBlockedProvider)
		return api, 0, nil
	}
	p.PullRequest.Title = t.pr.Title
	p.PullRequest.Branch = t.pr.Branch.String
	p.PullRequest.Base = t.pr.BaseRef.String
	p.PullRequest.HeadSHA = t.pr.HeadSha
	p.PullRequest.State = t.pr.State
	api, installationID, blocked, err := h.workRepoAPI(ctx, t.member.WorkspaceID, t.pr.RepoOwner, t.pr.RepoName)
	if err != nil {
		return api, 0, err
	}
	if blocked != "" {
		p.block(blocked)
		return api, 0, nil
	}

	var (
		pull       githubPullRequestJSON
		snapshot   *ghsnapshot.PRSnapshot
		requesters []string
		settings   struct {
			Merge  *bool `json:"allow_merge_commit"`
			Squash *bool `json:"allow_squash_merge"`
			Rebase *bool `json:"allow_rebase_merge"`
		}
		memberBlocker string
		shared        workSharedState
	)
	group, gctx := errgroup.WithContext(ctx)
	group.Go(func() (err error) {
		pull, err = api.pullRequest(gctx, t.pr.PrNumber)
		return err
	})
	group.Go(func() (err error) {
		snapshot, err = h.PRRefresh.Fetch(gctx, installationID, api.owner, api.repo, t.pr.PrNumber)
		return err
	})
	group.Go(func() (err error) {
		requesters, err = api.changeRequesters(gctx, t.pr.PrNumber)
		return err
	})
	group.Go(func() error { return api.do(gctx, http.MethodGet, "", nil, &settings) })
	group.Go(func() (err error) {
		memberBlocker, err = h.memberMergeBlocker(gctx, api, t.member)
		return err
	})
	group.Go(func() (err error) {
		shared, err = h.workSharedState(gctx, api, t.member.WorkspaceID, t.pr.ID)
		return err
	})
	if err := group.Wait(); err != nil {
		return api, installationID, err
	}

	state := derivePRState(pull.State, pull.Draft, pull.Merged)
	p.PullRequest = WorkMergePullRequest{
		ID: p.PullRequest.ID, Number: pull.Number, Title: pull.Title, HtmlURL: pull.HTMLURL,
		RepoOwner: api.owner, RepoName: api.repo, Branch: pull.Head.Ref, Base: pull.Base.Ref,
		HeadSHA: pull.Head.SHA, State: state,
	}
	if settings.Merge == nil || *settings.Merge {
		p.Methods = append(p.Methods, "merge")
	}
	if settings.Squash != nil && *settings.Squash {
		p.Methods = append(p.Methods, "squash")
	}
	if settings.Rebase != nil && *settings.Rebase {
		p.Methods = append(p.Methods, "rebase")
	}
	if shared.isShared {
		// Only a merge commit keeps the commits of the sources, which is how
		// GitHub knows that they are merged too.
		p.Methods = slices.DeleteFunc(p.Methods, func(method string) bool { return method != "merge" })
	}
	switch state {
	case "merged":
		p.block(mergeBlockedMerged)
		return api, installationID, nil
	case "closed":
		p.block(mergeBlockedClosed)
		return api, installationID, nil
	case "draft":
		p.block(mergeBlockedDraft)
	}
	if memberBlocker != "" {
		p.block(memberBlocker)
	}
	if pull.Mergeable != nil && !*pull.Mergeable {
		p.block(mergeBlockedConflict)
	}
	failed, running := []string{}, []string{}
	for _, check := range snapshot.Contexts {
		switch {
		case check.Status != "completed":
			running = append(running, check.Name)
		case check.Conclusion != "success" && check.Conclusion != "neutral" && check.Conclusion != "skipped":
			failed = append(failed, check.Name)
		}
	}
	p.ChecksTotal = len(snapshot.Contexts)
	if len(failed) > 0 {
		p.block(mergeBlockedChecksFailed, failed...)
	}
	if len(running) > 0 || (len(failed) == 0 && snapshot.HasChecks && snapshot.RollupState != "SUCCESS") {
		p.block(mergeBlockedChecksRunning, running...)
	}
	if shared.inside != 0 {
		p.block(mergeBlockedInShared, pullRequestNames(shared.inside)...)
	}
	if shared.isShared && len(p.Methods) == 0 {
		p.block(mergeBlockedMergeCommit)
	}
	if len(shared.notReady) > 0 {
		p.block(mergeBlockedSourcesNotReady, pullRequestNames(shared.notReady...)...)
	}
	if len(shared.outdated) > 0 {
		p.block(mergeBlockedOutdated, pullRequestNames(shared.outdated...)...)
	}
	for _, login := range shared.requesters {
		if !slices.Contains(requesters, login) {
			requesters = append(requesters, login)
		}
	}
	if len(requesters) > 0 {
		p.block(mergeBlockedChangesRequested, requesters...)
	}
	if len(p.Blockers) == 0 {
		// The repository's own verdict, for what the reasons above leave open.
		switch {
		case snapshot.HeadSHA != pull.Head.SHA || pull.Mergeable == nil || pull.MergeableState == "unknown":
			p.block(mergeBlockedUnknown)
		case pull.MergeableState == "behind":
			p.block(mergeBlockedBehind)
		case pull.MergeableState == "blocked" || pull.MergeableState == "dirty" || len(p.Methods) == 0:
			p.block(mergeBlockedRules)
		}
	}
	return api, installationID, nil
}

// workRepoAPI opens one repository with the workspace's GitHub App, or says
// which blocker keeps Multica from writing there.
func (h *Handler) workRepoAPI(ctx context.Context, workspaceID pgtype.UUID, owner, repo string) (githubRepoAPI, int64, string, error) {
	var api githubRepoAPI
	ws, err := h.getWorkspace(ctx, workspaceID)
	if err != nil {
		return api, 0, "", err
	}
	if !githubFeaturesEnabled(ws) {
		return api, 0, mergeBlockedGitHubOff, nil
	}
	if !h.PRRefresh.Enabled() {
		return api, 0, mergeBlockedAppMissing, nil
	}
	token, installationID, err := h.issueRepositoryToken(ctx, uuidToString(workspaceID), owner, repo, map[string]string{"workflows": "write"})
	switch {
	case errors.Is(err, qoderruntime.ErrGitHubAppNotCovered):
		return api, 0, mergeBlockedAppMissing, nil
	case errors.Is(err, qoderruntime.ErrGitHubAppPermissions):
		return api, 0, mergeBlockedPermission, nil
	case err != nil:
		return api, 0, "", err
	}
	return githubRepoAPI{token: token, owner: owner, repo: repo}, installationID, "", nil
}

// memberMergeBlocker says why this person may not merge into the repository,
// or "". Workspace owners and admins connected it, so they may. Everyone else
// needs write access on GitHub, like merging there would.
func (h *Handler) memberMergeBlocker(ctx context.Context, api githubRepoAPI, member db.Member) (string, error) {
	if projectaccess.IsManagerRole(member.Role) {
		return "", nil
	}
	user, err := h.Queries.GetUser(ctx, member.UserID)
	if err != nil {
		return "", err
	}
	if !user.GithubUserID.Valid || user.GithubLogin.String == "" {
		return mergeBlockedNoGitHub, nil
	}
	allowed, err := api.canWrite(ctx, user.GithubLogin.String, user.GithubUserID.Int64)
	if err != nil {
		return "", err
	}
	if !allowed {
		return mergeBlockedNotAllowed, nil
	}
	return "", nil
}

func writeWorkGitHubUnavailable(w http.ResponseWriter, r *http.Request, err error) {
	if writeQueryCancellation(w, r, err) {
		return
	}
	slog.WarnContext(r.Context(), "merge: github could not be asked", "error", err)
	writeErrorCode(w, http.StatusBadGateway, "github_unavailable", "GitHub did not answer; try again in a moment")
}

// GetWorkMerge (GET /api/work/pull-requests/{prId}/merge) says what merging
// would do and what stands in its way.
func (h *Handler) GetWorkMerge(w http.ResponseWriter, r *http.Request) {
	t, ok := h.loadWorkMergeTarget(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), workMergeTimeout)
	defer cancel()
	if _, _, err := h.checkWorkMerge(ctx, &t); err != nil {
		writeWorkGitHubUnavailable(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, t.preview)
}

type workMergeRequest struct {
	// HeadSHA and Base are what the person confirmed.
	HeadSHA string `json:"head_sha"`
	Base    string `json:"base"`
	Method  string `json:"method"`
}

// workMergeRefusal is a refusal with the pull request as it is now, so the
// person can decide again without another request.
type workMergeRefusal struct {
	Code    string           `json:"code"`
	Error   string           `json:"error"`
	Preview WorkMergePreview `json:"preview"`
}

// MergeWorkPullRequest (POST /api/work/pull-requests/{prId}/merge) merges what
// the person confirmed. Repeating it is safe: a pull request that is already
// merged answers like the first time.
func (h *Handler) MergeWorkPullRequest(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	t, ok := h.loadWorkMergeTarget(w, r)
	if !ok {
		return
	}
	var req workMergeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.HeadSHA == "" || req.Base == "" {
		writeError(w, http.StatusBadRequest, "head_sha and base are required")
		return
	}
	// Once GitHub may have the merge, a closed browser must not leave the
	// outcome unread.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*workMergeTimeout)
	defer cancel()
	problem, err := h.mergeWorkTarget(ctx, &t, req, nil)
	switch {
	case err != nil:
		writeWorkGitHubUnavailable(w, r, err)
	case problem.Code == "unclear":
		writeErrorCode(w, http.StatusBadGateway, problem.Code, problem.Message)
	case problem.Code != "":
		writeJSON(w, http.StatusConflict, workMergeRefusal{Code: problem.Code, Error: problem.Message, Preview: t.preview})
	default:
		if problem.mergedNow {
			for _, issueID := range t.issueIDs {
				h.recordIssueActivity(ctx, t.member.WorkspaceID, issueID, "member", userID, "pr_merged", linkedGitHubPR(t.pr).activityDetails())
			}
		}
		writeJSON(w, http.StatusOK, t.preview)
	}
}

// workMergeOutcome is merged when Code is empty.
type workMergeOutcome struct {
	Code, Message string
	// mergedNow is false when it was merged already.
	mergedNow bool
}

// mergeWorkTarget merges the commit that was confirmed if nothing stands in the
// way. An error means GitHub did not answer and nothing was merged. lastLook,
// when given, is asked right before the merge and returns why it must not
// happen after all.
func (h *Handler) mergeWorkTarget(ctx context.Context, t *workMergeTarget, req workMergeRequest, lastLook func() string) (workMergeOutcome, error) {
	var out workMergeOutcome
	refuse := func(code, message string) (workMergeOutcome, error) {
		return workMergeOutcome{Code: code, Message: message}, nil
	}
	api, installationID, err := h.checkWorkMerge(ctx, t)
	if err != nil {
		return out, err
	}
	now := t.preview.PullRequest
	merged := now.State == "merged"
	switch {
	case merged:
	case len(t.preview.Blockers) > 0:
		return refuse("blocked", "the pull request cannot be merged now")
	case now.HeadSHA != req.HeadSHA || now.Base != req.Base && req.Base != "":
		// Without webhooks nobody else says so about a pull request of the App.
		if t.pr.InstallationID > 0 && now.HeadSHA != t.pr.HeadSha {
			if pull, err := api.pullRequest(ctx, now.Number); err == nil {
				h.mirrorGitHubPullRequest(ctx, installationID, api.owner, api.repo, "synchronize", pull)
			}
		}
		return refuse("changed", "the pull request changed since you looked")
	}
	if !merged {
		if lastLook != nil {
			if code := lastLook(); code != "" {
				return refuse(code, "")
			}
		}
		method := t.preview.Methods[0]
		for _, allowed := range t.preview.Methods {
			if allowed == req.Method {
				method = allowed
			}
		}
		mergeErr := api.do(ctx, http.MethodPut, fmt.Sprintf("/pulls/%d/merge", now.Number), map[string]string{
			"sha": req.HeadSHA, "merge_method": method,
		}, nil)
		out.mergedNow = mergeErr == nil
		if mergeErr != nil {
			// The answer may have been lost, or someone else was first: only the
			// pull request itself can tell.
			slog.WarnContext(ctx, "merge: github refused or did not answer", "error", mergeErr)
			after, readErr := api.pullRequest(ctx, now.Number)
			switch {
			case readErr != nil:
				return refuse("unclear", "GitHub did not say whether the merge went through; look at the pull request before trying again")
			case after.Merged:
				// Merged after all, by this request or another one.
			case after.Head.SHA != req.HeadSHA || githubRefusalStatus(mergeErr) == http.StatusConflict:
				t.preview.PullRequest.HeadSHA = after.Head.SHA
				return refuse("changed", "the pull request changed since you looked")
			case githubRefusalStatus(mergeErr) >= 400 && githubRefusalStatus(mergeErr) < 500:
				t.preview.block(mergeBlockedRules)
				return refuse("refused", firstNonEmpty(mergeErr.(*githubRefusal).Message, "GitHub refused the merge"))
			default:
				return out, mergeErr
			}
		}
	}

	if after, err := api.pullRequest(ctx, now.Number); err != nil {
		// The webhook brings the new state.
		slog.WarnContext(ctx, "merge: read merged pull request failed", "error", err)
	} else {
		h.mirrorGitHubPullRequest(ctx, installationID, api.owner, api.repo, "closed", after)
	}
	t.preview.PullRequest.State = "merged"
	t.preview.Blockers = []WorkMergeBlocker{}
	return out, nil
}

// MergeWorkAuto merges for an issue that goes on without a person, with the
// rights of whoever allowed it and under the same conditions as by hand. It
// returns what stood in the way, or "".
func (h *Handler) MergeWorkAuto(ctx context.Context, req service.WorkAutoMergeRequest) (string, error) {
	id, err := util.ParseUUID(req.PullRequestID)
	if err != nil {
		return "", err
	}
	member, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: req.UserID, WorkspaceID: req.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && projectaccess.IsGuestRole(member.Role) {
		return mergeBlockedNotAllowed, nil
	}
	if err != nil {
		return "", err
	}
	hidden, err := projectaccess.ForPrincipals(ctx, h.Queries, req.WorkspaceID, req.UserID)
	if err != nil {
		return "", err
	}
	t, err := h.findWorkMergeTarget(ctx, member, hidden, id)
	if err != nil {
		return "", err
	}
	if len(t.preview.Issues) == 0 {
		return mergeBlockedNotAllowed, nil
	}
	// A restart of the server must not leave the outcome unread.
	ctx, cancel := context.WithTimeout(withMemberWakeupActor(context.WithoutCancel(ctx), req.UserID), 2*workMergeTimeout)
	defer cancel()
	out, err := h.mergeWorkTarget(ctx, &t, workMergeRequest{HeadSHA: req.Head}, func() string {
		on, err := h.Queries.GetWorkAutoMerges(ctx, db.GetWorkAutoMergesParams{WorkspaceID: req.WorkspaceID, IssueID: req.IssueID})
		switch {
		case err != nil || !on.Merges:
			return "stopped"
		case t.preview.ChecksTotal == 0 && !on.MergesWithoutChecks:
			return "no_checks"
		}
		return ""
	})
	switch {
	case err != nil:
		return "", err
	case out.Code == "blocked":
		return t.preview.Blockers[0].Code, nil
	case out.Code == "refused":
		return mergeBlockedRules, nil
	case out.mergedNow:
		for _, issueID := range t.issueIDs {
			h.recordIssueActivity(ctx, req.WorkspaceID, issueID, "system", "", "pr_merged", linkedGitHubPR(t.pr).activityDetails())
		}
	}
	return out.Code, nil
}
