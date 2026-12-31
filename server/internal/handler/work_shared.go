package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/sync/errgroup"

	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Shared pull requests of the Work page.
//
// Combining makes a new branch from the common base, lets GitHub merge the
// head of every source into it, and opens a pull request for it. The branches
// of the sources are only read. So splitting cannot lose a commit: it closes
// the shared pull request, leaves its branch where it is, and the sources go
// on as they were. A source may be a shared pull request itself.
//
// Merging the shared pull request uses a merge commit, which keeps the commits
// of the sources; GitHub then marks the sources as merged too.

const (
	workSharedTimeout  = 90 * time.Second
	maxSharedSources   = 10
	sharedBranchPrefix = "multica/shared/"
	// sharedMergedShown is how long a merged one is still listed.
	sharedMergedShown = 14 * 24 * time.Hour
)

type WorkSharedSource struct {
	PullRequestID string `json:"pull_request_id"`
	Number        int32  `json:"number"`
	Title         string `json:"title"`
	State         string `json:"state"`
	HtmlURL       string `json:"html_url"`
	// Outdated: it has commits the shared pull request does not hold.
	Outdated bool `json:"outdated"`
	// IssueIDs is empty for a source that is a shared pull request itself.
	IssueIDs []string `json:"issue_ids"`
}

type WorkShared struct {
	ID          string                    `json:"id"`
	PullRequest GitHubPullRequestResponse `json:"pull_request"`
	Base        string                    `json:"base"`
	Sources     []WorkSharedSource        `json:"sources"`
	// HiddenCount is how many sources belong to issues in private projects
	// the viewer cannot open.
	HiddenCount int    `json:"hidden_count"`
	CreatedAt   string `json:"created_at"`
}

// workSharedRefusal says why nothing was combined, updated or split. Details
// names the pull requests it is about.
type workSharedRefusal struct {
	Code    string   `json:"code"`
	Error   string   `json:"error"`
	Details []string `json:"details"`
}

func refuseWorkShared(w http.ResponseWriter, code, message string, numbers ...int32) {
	writeJSON(w, http.StatusConflict, workSharedRefusal{Code: code, Error: message, Details: pullRequestNames(numbers...)})
}

// pullRequestNames writes numbers the way people do: #12.
func pullRequestNames(numbers ...int32) []string {
	names := make([]string, 0, len(numbers))
	for _, number := range numbers {
		names = append(names, "#"+strconv.Itoa(int(number)))
	}
	return names
}

// ListWorkShared (GET /api/work/shared) returns the open shared pull requests
// and those merged lately, with what each is made of.
func (h *Handler) ListWorkShared(w http.ResponseWriter, r *http.Request) {
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	shared, err := h.workShared(r.Context(), member.WorkspaceID, hidden)
	if err != nil {
		if writeQueryCancellation(w, r, err) {
			return
		}
		slog.WarnContext(r.Context(), "list shared pull requests failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list shared pull requests")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"shared": shared})
}

func (h *Handler) workShared(ctx context.Context, workspaceID pgtype.UUID, hidden projectaccess.Hidden) ([]WorkShared, error) {
	out := []WorkShared{}
	rows, err := h.Queries.ListSharedPullRequests(ctx, db.ListSharedPullRequestsParams{
		WorkspaceID: workspaceID, MergedSince: pgtype.Timestamptz{Time: time.Now().Add(-sharedMergedShown), Valid: true},
	})
	if err != nil || len(rows) == 0 {
		return out, err
	}
	sourceRows, err := h.Queries.ListSharedPullRequestSources(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	ids := make([]pgtype.UUID, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.PullRequestID)
	}
	pulls, err := h.Queries.ListPullRequestsByID(ctx, db.ListPullRequestsByIDParams{WorkspaceID: workspaceID, Ids: ids})
	if err != nil {
		return nil, err
	}
	pullByID := map[pgtype.UUID]GitHubPullRequestResponse{}
	for _, pull := range pulls {
		pullByID[pull.ID] = issuePullRequestRowToResponse(db.ListPullRequestsByIssueRow(pull), h.PRRefresh.Enabled())
	}

	// Sources by the shared pull request they are in, once each.
	type source struct {
		WorkSharedSource
		id      pgtype.UUID
		visible bool
	}
	inside := map[pgtype.UUID][]*source{}
	for _, row := range sourceRows {
		own := inside[row.SharedPullRequestID]
		var s *source
		if n := len(own); n > 0 && own[n-1].id == row.ID {
			s = own[n-1]
		} else {
			s = &source{id: row.ID, WorkSharedSource: WorkSharedSource{
				PullRequestID: uuidToString(row.ID), Number: row.PrNumber, Title: row.Title, State: row.State,
				HtmlURL: row.HtmlUrl, Outdated: row.State != "merged" && row.CombinedSha != row.HeadSha, IssueIDs: []string{},
			}}
			inside[row.SharedPullRequestID] = append(own, s)
		}
		switch {
		case !row.IssueID.Valid:
			// Only someone who sees every project may see one whose issue is
			// gone: its project can no longer be checked.
			s.visible = s.visible || hidden.Empty()
		case hidden.CanSeeProject(row.IssueProjectID):
			s.visible = true
			s.IssueIDs = append(s.IssueIDs, uuidToString(row.IssueID))
		}
	}
	// A shared pull request can be seen by whoever sees something in it.
	var canSee func(id pgtype.UUID, depth int) bool
	canSee = func(id pgtype.UUID, depth int) bool {
		return depth < len(rows)+1 && slices.ContainsFunc(inside[id], func(s *source) bool {
			return s.visible || canSee(s.id, depth+1)
		})
	}
	for _, row := range rows {
		pull, ok := pullByID[row.PullRequestID]
		if !ok || !canSee(row.PullRequestID, 0) {
			continue
		}
		shared := WorkShared{
			ID: uuidToString(row.ID), PullRequest: pull, Base: row.BaseRef.String,
			Sources: []WorkSharedSource{}, CreatedAt: timestampToString(row.CreatedAt),
		}
		for _, s := range inside[row.PullRequestID] {
			if s.visible || canSee(s.id, 0) {
				shared.Sources = append(shared.Sources, s.WorkSharedSource)
			} else {
				shared.HiddenCount++
			}
		}
		out = append(out, shared)
	}
	return out, nil
}

// workSharedState is what being shared, or being part of a shared pull
// request, means for merging it.
type workSharedState struct {
	isShared bool
	// inside is the open shared pull request this one is part of, or 0.
	inside int32
	// notReady are sources that were closed or are drafts now.
	notReady []int32
	// outdated are sources with commits that are not in it yet.
	outdated   []int32
	requesters []string
}

func (h *Handler) workSharedState(ctx context.Context, api githubRepoAPI, workspaceID, pullRequestID pgtype.UUID) (workSharedState, error) {
	var state workSharedState
	inside, err := h.Queries.GetOpenSharedPullRequestOf(ctx, db.GetOpenSharedPullRequestOfParams{WorkspaceID: workspaceID, PullRequestID: pullRequestID})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return state, err
	}
	state.inside = inside
	sources, err := h.sharedSources(ctx, workspaceID, pullRequestID)
	if err != nil || len(sources) == 0 {
		return state, err
	}
	state.isShared = true

	var mu sync.Mutex
	group, gctx := errgroup.WithContext(ctx)
	group.SetLimit(5)
	for _, source := range sources {
		group.Go(func() error {
			pull, err := api.pullRequest(gctx, source.PrNumber)
			if err != nil {
				return err
			}
			if pull.Merged {
				return nil
			}
			requesters, err := api.changeRequesters(gctx, source.PrNumber)
			if err != nil {
				return err
			}
			mu.Lock()
			defer mu.Unlock()
			if pull.State != "open" || pull.Draft {
				state.notReady = append(state.notReady, source.PrNumber)
			} else if pull.Head.SHA != source.CombinedSha {
				state.outdated = append(state.outdated, source.PrNumber)
			}
			state.requesters = append(state.requesters, requesters...)
			return nil
		})
	}
	err = group.Wait()
	slices.Sort(state.notReady)
	slices.Sort(state.outdated)
	slices.Sort(state.requesters)
	return state, err
}

// sharedSources lists what a shared pull request is made of, once each and to
// any depth, what is inside before what holds it.
func (h *Handler) sharedSources(ctx context.Context, workspaceID, pullRequestID pgtype.UUID) ([]db.ListSharedPullRequestSourcesRow, error) {
	rows, err := h.Queries.ListSharedPullRequestSources(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out := []db.ListSharedPullRequestSourcesRow{}
	seen := map[pgtype.UUID]bool{pullRequestID: true}
	var add func(id pgtype.UUID)
	add = func(id pgtype.UUID) {
		for _, row := range rows {
			if row.SharedPullRequestID == id && !seen[row.ID] {
				seen[row.ID] = true
				add(row.ID)
				out = append(out, row)
			}
		}
	}
	add(pullRequestID)
	return out, nil
}

// gitRefPath escapes a branch name for a URL, where its slashes stay.
func gitRefPath(branch string) string {
	return strings.ReplaceAll(url.PathEscape(branch), "%2F", "/")
}

// mergeInto merges a commit into a branch that Multica made. It reports false
// when the two conflict.
func (c githubRepoAPI) mergeInto(ctx context.Context, branch, sha string, number int32) (bool, error) {
	err := c.do(ctx, http.MethodPost, "/merges", map[string]string{
		"base": branch, "head": sha, "commit_message": fmt.Sprintf("Combine #%d", number),
	}, nil)
	if githubRefusalStatus(err) == http.StatusConflict {
		return false, nil
	}
	return err == nil, err
}

// openPullRequest opens a pull request for a branch. When the answer is lost
// it looks whether GitHub opened it all the same.
func (c githubRepoAPI) openPullRequest(ctx context.Context, branch, base, title, body string) (githubPullRequestJSON, error) {
	var pull githubPullRequestJSON
	raw := json.RawMessage{}
	err := c.do(ctx, http.MethodPost, "/pulls", map[string]string{"title": title, "head": branch, "base": base, "body": body}, &raw)
	if err != nil {
		var found []struct {
			Number int32 `json:"number"`
		}
		query := "/pulls?state=open&head=" + url.QueryEscape(c.owner+":"+branch)
		if listErr := c.do(ctx, http.MethodGet, query, nil, &found); listErr != nil || len(found) != 1 {
			return pull, err
		}
		return c.pullRequest(ctx, found[0].Number)
	}
	if err := json.Unmarshal(raw, &pull); err != nil || pull.Number == 0 {
		return pull, errors.New("github returned an unreadable pull request")
	}
	pull.raw = raw
	return pull, nil
}

// writeWorkSharedFailure answers for a GitHub call that did not work out.
func writeWorkSharedFailure(w http.ResponseWriter, r *http.Request, err error) {
	if status := githubRefusalStatus(err); status >= 400 && status < 500 {
		var refusal *githubRefusal
		errors.As(err, &refusal)
		refuseWorkShared(w, "refused", firstNonEmpty(refusal.Message, "GitHub refused"))
		return
	}
	writeWorkGitHubUnavailable(w, r, err)
}

// CreateWorkShared (POST /api/work/shared) combines open pull requests into a
// new one. Nothing is kept when they conflict with each other.
func (h *Handler) CreateWorkShared(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	var req struct {
		PullRequestIDs []string `json:"pull_request_ids"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	ids := []pgtype.UUID{}
	for _, raw := range req.PullRequestIDs {
		id, ok := parseUUIDOrBadRequest(w, raw, "pull_request_ids")
		if !ok {
			return
		}
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	if len(ids) < 2 || len(ids) > maxSharedSources {
		writeErrorCode(w, http.StatusBadRequest, "wrong_count", fmt.Sprintf("combine 2 to %d pull requests", maxSharedSources))
		return
	}

	// Like a merge: a closed browser must not leave half of it behind.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), workSharedTimeout)
	defer cancel()
	prs := make([]db.GithubPullRequest, 0, len(ids))
	for _, id := range ids {
		pr, code, err := h.visibleWorkPullRequest(ctx, member.WorkspaceID, id, hidden)
		if err != nil {
			slog.WarnContext(ctx, "combine: load pull request failed", "error", err)
			writeError(w, http.StatusInternalServerError, "failed to load the pull requests")
			return
		}
		switch code {
		case "":
		case mergeBlockedProvider:
			refuseWorkShared(w, code, "only pull requests on GitHub can be combined")
			return
		default:
			writeError(w, http.StatusNotFound, "pull request not found")
			return
		}
		prs = append(prs, pr)
	}
	owner, repo := prs[0].RepoOwner, prs[0].RepoName
	for _, pr := range prs {
		if !strings.EqualFold(pr.RepoOwner, owner) || !strings.EqualFold(pr.RepoName, repo) {
			refuseWorkShared(w, "different_repository", "the pull requests are in different repositories")
			return
		}
	}
	slices.SortFunc(prs, func(a, b db.GithubPullRequest) int { return int(a.PrNumber - b.PrNumber) })

	api, installationID, ok := h.workSharedAPI(w, r, ctx, member, owner, repo)
	if !ok {
		return
	}
	pulls := make([]githubPullRequestJSON, len(prs))
	group, gctx := errgroup.WithContext(ctx)
	group.SetLimit(5)
	for i, pr := range prs {
		group.Go(func() (err error) {
			pulls[i], err = api.pullRequest(gctx, pr.PrNumber)
			return err
		})
	}
	if err := group.Wait(); err != nil {
		writeWorkGitHubUnavailable(w, r, err)
		return
	}
	var notOpen, forks, numbers []int32
	for _, pull := range pulls {
		numbers = append(numbers, pull.Number)
		if pull.State != "open" || pull.Draft {
			notOpen = append(notOpen, pull.Number)
		}
		if pull.Head.Repo == nil || !strings.EqualFold(pull.Head.Repo.FullName, owner+"/"+repo) {
			forks = append(forks, pull.Number)
		}
	}
	base := pulls[0].Base.Ref
	switch {
	case len(notOpen) > 0:
		refuseWorkShared(w, "not_open", "only open pull requests that are not drafts can be combined", notOpen...)
		return
	case slices.ContainsFunc(pulls, func(pull githubPullRequestJSON) bool { return pull.Base.Ref != base }):
		refuseWorkShared(w, "different_base", "the pull requests go into different branches")
		return
	case len(forks) > 0:
		refuseWorkShared(w, "fork", "pull requests from forks cannot be combined", forks...)
		return
	}

	// Reserve the sources first: from here on a second click is refused.
	sharedID := parseUUID(uuid.NewString())
	reserved := db.AddSharedPullRequestSourcesParams{WorkspaceID: member.WorkspaceID, SharedID: sharedID}
	for i, pr := range prs {
		reserved.PullRequestIds = append(reserved.PullRequestIds, pr.ID)
		reserved.HeadShas = append(reserved.HeadShas, pulls[i].Head.SHA)
	}
	created, err := h.reserveWorkShared(ctx, reserved, parseUUID(userID))
	if isUniqueViolation(err) {
		var taken []int32
		for _, pr := range prs {
			_, lookupErr := h.Queries.GetOpenSharedPullRequestOf(ctx, db.GetOpenSharedPullRequestOfParams{WorkspaceID: member.WorkspaceID, PullRequestID: pr.ID})
			if lookupErr == nil {
				taken = append(taken, pr.PrNumber)
			}
		}
		refuseWorkShared(w, mergeBlockedInShared, "already part of a shared pull request", taken...)
		return
	}
	if err != nil {
		slog.WarnContext(ctx, "combine: reserve failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to combine the pull requests")
		return
	}
	if created == 0 {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}

	branch := sharedBranchPrefix + uuidToString(sharedID)[:8]
	// drop removes what this request made. The sources were never written to.
	drop := func() {
		if err := api.do(ctx, http.MethodDelete, "/git/refs/heads/"+gitRefPath(branch), nil, nil); err != nil {
			slog.WarnContext(ctx, "combine: delete own branch failed", "error", err)
		}
		if err := h.Queries.DeleteSharedPullRequest(ctx, db.DeleteSharedPullRequestParams{WorkspaceID: member.WorkspaceID, SharedID: sharedID}); err != nil {
			slog.WarnContext(ctx, "combine: release sources failed", "error", err)
		}
	}
	var tip struct {
		Object struct {
			SHA string `json:"sha"`
		} `json:"object"`
	}
	err = api.do(ctx, http.MethodGet, "/git/ref/heads/"+gitRefPath(base), nil, &tip)
	if err == nil {
		err = api.do(ctx, http.MethodPost, "/git/refs", map[string]string{"ref": "refs/heads/" + branch, "sha": tip.Object.SHA}, nil)
	}
	if err != nil {
		drop()
		writeWorkSharedFailure(w, r, err)
		return
	}
	for _, pull := range pulls {
		merged, err := api.mergeInto(ctx, branch, pull.Head.SHA, pull.Number)
		if err != nil {
			drop()
			writeWorkSharedFailure(w, r, err)
			return
		}
		if !merged {
			drop()
			refuseWorkShared(w, "conflict", "the pull requests conflict with each other", pull.Number)
			return
		}
	}
	names := strings.Join(pullRequestNames(numbers...), ", ")
	opened, err := api.openPullRequest(ctx, branch, base, "Combine "+names,
		"Combines "+names+".\n\nMerge it with a merge commit, so that these pull requests are marked as merged too. Closing it changes nothing in them.")
	if err != nil {
		drop()
		writeWorkSharedFailure(w, r, err)
		return
	}
	h.mirrorGitHubPullRequest(ctx, installationID, owner, repo, "opened", opened)
	row, err := h.Queries.GetGitHubPullRequest(ctx, db.GetGitHubPullRequestParams{
		WorkspaceID: member.WorkspaceID, RepoOwner: owner, RepoName: repo, PrNumber: opened.Number,
	})
	if err == nil {
		err = h.Queries.SetSharedPullRequestOpened(ctx, db.SetSharedPullRequestOpenedParams{WorkspaceID: member.WorkspaceID, ID: sharedID, PullRequestID: row.ID})
	}
	if err != nil {
		// Without its record it would be a stray pull request.
		slog.WarnContext(ctx, "combine: store shared pull request failed", "error", err)
		drop()
		writeError(w, http.StatusInternalServerError, "failed to combine the pull requests")
		return
	}
	// Now that it has a card, its checks are worth reading.
	h.PRRefresh.EnqueueIfConsumed(ctx, installationID, owner, repo, opened.Number)
	h.publish(protocol.EventWorkShared, uuidToString(member.WorkspaceID), "member", userID, map[string]any{})
	writeJSON(w, http.StatusCreated, map[string]any{"id": uuidToString(sharedID), "number": opened.Number, "html_url": opened.HTMLURL})
}

func (h *Handler) reserveWorkShared(ctx context.Context, sources db.AddSharedPullRequestSourcesParams, userID pgtype.UUID) (int64, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)
	created, err := qtx.CreateSharedPullRequest(ctx, db.CreateSharedPullRequestParams{
		WorkspaceID: sources.WorkspaceID, ID: sources.SharedID, CreatedBy: userID,
	})
	if err != nil || created == 0 {
		return created, err
	}
	if err := qtx.ReleaseSharedPullRequestSources(ctx, sources.WorkspaceID); err != nil {
		return 0, err
	}
	if err := qtx.AddSharedPullRequestSources(ctx, sources); err != nil {
		return 0, err
	}
	return created, tx.Commit(ctx)
}

// visibleWorkPullRequest loads a pull request when the caller can see an issue
// of it. The code is "" or says why it cannot be used.
func (h *Handler) visibleWorkPullRequest(ctx context.Context, workspaceID, id pgtype.UUID, hidden projectaccess.Hidden) (db.GithubPullRequest, string, error) {
	const notFound = "not_found"
	found, exists, err := h.findPullRequestByID(ctx, workspaceID, id)
	if err != nil || !exists {
		return db.GithubPullRequest{}, notFound, err
	}
	var issueIDs []pgtype.UUID
	if found.github {
		issueIDs, err = h.Queries.ListWorkPullRequestIssueIDs(ctx, db.ListWorkPullRequestIssueIDsParams{PullRequestID: id, WorkspaceID: workspaceID})
	} else {
		issueIDs, err = h.Queries.ListIssueIDsForVCSPullRequest(ctx, id)
	}
	if err != nil {
		return db.GithubPullRequest{}, notFound, err
	}
	visible := false
	for _, issueID := range issueIDs {
		issue, err := h.Queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: issueID, WorkspaceID: workspaceID})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return db.GithubPullRequest{}, notFound, err
		}
		if hidden.CanSeeProject(issue.ProjectID) {
			visible = true
			break
		}
	}
	switch {
	case !visible:
		return db.GithubPullRequest{}, notFound, nil
	case !found.github:
		return db.GithubPullRequest{}, mergeBlockedProvider, nil
	}
	pr, err := h.Queries.GetGitHubPullRequestInWorkspace(ctx, db.GetGitHubPullRequestInWorkspaceParams{ID: id, WorkspaceID: workspaceID})
	return pr, "", err
}

// workSharedAPI opens the repository for a person who may write to it, or
// answers the request with the reason.
func (h *Handler) workSharedAPI(w http.ResponseWriter, r *http.Request, ctx context.Context, member db.Member, owner, repo string) (githubRepoAPI, int64, bool) {
	api, installationID, blocked, err := h.workRepoAPI(ctx, member.WorkspaceID, owner, repo)
	if err == nil && blocked == "" {
		blocked, err = h.memberMergeBlocker(ctx, api, member)
	}
	if err != nil {
		writeWorkGitHubUnavailable(w, r, err)
		return api, 0, false
	}
	if blocked != "" {
		refuseWorkShared(w, blocked, "Multica cannot write to this repository for you")
		return api, 0, false
	}
	return api, installationID, true
}

// workSharedTarget is the shared pull request a route names, read live.
type workSharedTarget struct {
	member         db.Member
	id             pgtype.UUID
	pr             db.GithubPullRequest
	api            githubRepoAPI
	installationID int64
	pull           githubPullRequestJSON
}

func (h *Handler) loadWorkShared(w http.ResponseWriter, r *http.Request, ctx context.Context) (workSharedTarget, bool) {
	var t workSharedTarget
	member, ok := h.workMember(w, r)
	if !ok {
		return t, false
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "sharedId"), "shared pull request id")
	if !ok {
		return t, false
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return t, false
	}
	shared, err := h.Queries.GetSharedPullRequest(ctx, db.GetSharedPullRequestParams{WorkspaceID: member.WorkspaceID, ID: id})
	code := ""
	if err == nil && shared.PullRequestID.Valid {
		t.pr, code, err = h.visibleWorkPullRequest(ctx, member.WorkspaceID, shared.PullRequestID, hidden)
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		slog.WarnContext(ctx, "load shared pull request failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load the shared pull request")
		return t, false
	}
	if err != nil || code != "" || !shared.PullRequestID.Valid {
		writeError(w, http.StatusNotFound, "shared pull request not found")
		return t, false
	}
	t.member, t.id = member, id
	if t.api, t.installationID, ok = h.workSharedAPI(w, r, ctx, member, t.pr.RepoOwner, t.pr.RepoName); !ok {
		return t, false
	}
	if t.pull, err = t.api.pullRequest(ctx, t.pr.PrNumber); err != nil {
		writeWorkGitHubUnavailable(w, r, err)
		return t, false
	}
	return t, true
}

// UpdateWorkShared (POST /api/work/shared/{sharedId}/update) brings in what was
// added to the sources since they were combined, what is inside first.
func (h *Handler) UpdateWorkShared(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), workSharedTimeout)
	defer cancel()
	t, ok := h.loadWorkShared(w, r, ctx)
	if !ok {
		return
	}
	if t.pull.State != "open" {
		refuseWorkShared(w, "not_open", "the shared pull request is not open", t.pull.Number)
		return
	}
	sources, err := h.sharedSources(ctx, t.member.WorkspaceID, t.pr.ID)
	if err != nil {
		slog.WarnContext(ctx, "update shared pull request failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to update the shared pull request")
		return
	}
	// The tree learns of what was done even when a later step fails.
	defer h.publish(protocol.EventWorkShared, uuidToString(t.member.WorkspaceID), "member", userID, map[string]any{})
	branches := map[pgtype.UUID]string{t.pr.ID: t.pull.Head.Ref}
	numbers := map[pgtype.UUID]int32{t.pr.ID: t.pull.Number}
	for _, source := range sources {
		numbers[source.ID] = source.PrNumber
	}
	for _, source := range sources {
		pull, err := t.api.pullRequest(ctx, source.PrNumber)
		if err != nil {
			writeWorkGitHubUnavailable(w, r, err)
			return
		}
		if pull.State != "open" || pull.Head.SHA == source.CombinedSha {
			continue
		}
		into, known := branches[source.SharedPullRequestID]
		if !known {
			holder, err := t.api.pullRequest(ctx, numbers[source.SharedPullRequestID])
			if err != nil {
				writeWorkGitHubUnavailable(w, r, err)
				return
			}
			into = holder.Head.Ref
			branches[source.SharedPullRequestID] = into
		}
		merged, err := t.api.mergeInto(ctx, into, pull.Head.SHA, pull.Number)
		if err != nil {
			writeWorkSharedFailure(w, r, err)
			return
		}
		if !merged {
			refuseWorkShared(w, "conflict", "the new commits conflict with the others", pull.Number)
			return
		}
		if err := h.Queries.SetSharedPullRequestSourceHead(ctx, db.SetSharedPullRequestSourceHeadParams{
			WorkspaceID: t.member.WorkspaceID, SharedID: source.SharedID, PullRequestID: source.ID, HeadSha: pull.Head.SHA,
		}); err != nil {
			slog.WarnContext(ctx, "update shared pull request failed", "error", err)
			writeError(w, http.StatusInternalServerError, "failed to update the shared pull request")
			return
		}
	}
	for id := range branches {
		if after, err := t.api.pullRequest(ctx, numbers[id]); err == nil {
			h.mirrorGitHubPullRequest(ctx, t.installationID, t.api.owner, t.api.repo, "synchronize", after)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// SplitWorkShared (POST /api/work/shared/{sharedId}/split) closes the shared
// pull request. Its branch and everything in the sources stay as they are.
func (h *Handler) SplitWorkShared(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), workSharedTimeout)
	defer cancel()
	t, ok := h.loadWorkShared(w, r, ctx)
	if !ok {
		return
	}
	if t.pull.Merged {
		refuseWorkShared(w, "merged", "the shared pull request is already merged", t.pull.Number)
		return
	}
	inside, err := h.Queries.GetOpenSharedPullRequestOf(ctx, db.GetOpenSharedPullRequestOfParams{WorkspaceID: t.member.WorkspaceID, PullRequestID: t.pr.ID})
	if err == nil {
		refuseWorkShared(w, mergeBlockedInShared, "it is part of another shared pull request; split that one first", inside)
		return
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		slog.WarnContext(ctx, "split shared pull request failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to split the shared pull request")
		return
	}
	if t.pull.State == "open" {
		path := fmt.Sprintf("/pulls/%d", t.pull.Number)
		closeErr := t.api.do(ctx, http.MethodPatch, path, map[string]string{"state": "closed"}, nil)
		after, err := t.api.pullRequest(ctx, t.pull.Number)
		switch {
		case err != nil && closeErr != nil:
			writeWorkSharedFailure(w, r, closeErr)
			return
		case err == nil && after.Merged:
			// Someone merged it at the same moment.
			h.mirrorGitHubPullRequest(ctx, t.installationID, t.api.owner, t.api.repo, "closed", after)
			refuseWorkShared(w, "merged", "the shared pull request is already merged", t.pull.Number)
			return
		case err == nil && after.State == "open":
			writeWorkSharedFailure(w, r, firstError(closeErr, errors.New("github kept the pull request open")))
			return
		case err == nil:
			h.mirrorGitHubPullRequest(ctx, t.installationID, t.api.owner, t.api.repo, "closed", after)
		}
	}
	if err := h.Queries.DeleteSharedPullRequest(ctx, db.DeleteSharedPullRequestParams{WorkspaceID: t.member.WorkspaceID, SharedID: t.id}); err != nil {
		slog.WarnContext(ctx, "split shared pull request failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to split the shared pull request")
		return
	}
	h.publish(protocol.EventWorkShared, uuidToString(t.member.WorkspaceID), "member", userID, map[string]any{})
	w.WriteHeader(http.StatusNoContent)
}

func firstError(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}
