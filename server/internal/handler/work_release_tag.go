package handler

import (
	"cmp"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	maxDaemonTagRepos   = 20
	maxDaemonTags       = 20
	maxDaemonTagNumbers = 1000
	maxDaemonTagName    = 100

	// workTagContentsVersion is how a daemon has to read the contents of tags to
	// be believed. Version 1, which does not say so, missed the pull requests
	// that came in through a release branch.
	workTagContentsVersion = 2
)

var commitSHARe = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)

type daemonGitHubTag struct {
	Name               string  `json:"name"`
	CommitSHA          string  `json:"commit_sha"`
	TaggedAt           string  `json:"tagged_at,omitempty"`
	Previous           string  `json:"previous"`
	ContentsKnown      bool    `json:"contents_known"`
	PullRequestNumbers []int32 `json:"pull_request_numbers,omitempty"`
}

type daemonGitHubTagRepo struct {
	RepoOwner string            `json:"repo_owner"`
	RepoName  string            `json:"repo_name"`
	Tags      []daemonGitHubTag `json:"tags"`
}

type daemonSyncGitHubTagsRequest struct {
	RepoOwner string            `json:"repo_owner"`
	RepoName  string            `json:"repo_name"`
	Names     []string          `json:"names"`
	Tags      []daemonGitHubTag `json:"tags"`

	ContentsVersion int `json:"contents_version"`
}

// daemonTagScope answers the checks both tag routes share, which are those of
// the local pull requests: an owner-bound daemon of a member, in a workspace
// with GitHub on. ok=false means the response is written.
func (h *Handler) daemonTagScope(w http.ResponseWriter, r *http.Request, empty any) (wsID, ownerID pgtype.UUID, ok bool) {
	workspaceID := strings.TrimSpace(chi.URLParam(r, "workspaceId"))
	if !h.requireDaemonWorkspaceAccess(w, r, workspaceID) {
		return wsID, ownerID, false
	}
	ownerID, hasOwner, visible := h.daemonLocalPROwner(r, workspaceID)
	if !visible {
		writeError(w, http.StatusNotFound, "not found")
		return wsID, ownerID, false
	}
	wsID, err := parseStrictUUID(workspaceID)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid workspace id")
		return wsID, ownerID, false
	}
	ws, err := h.Queries.GetWorkspace(r.Context(), wsID)
	if err != nil {
		writeError(w, http.StatusNotFound, "workspace not found")
		return wsID, ownerID, false
	}
	if !hasOwner || !githubFeaturesEnabled(ws) {
		writeJSON(w, http.StatusOK, empty)
		return wsID, ownerID, false
	}
	return wsID, ownerID, true
}

// ListDaemonGitHubTags (GET /api/daemon/workspaces/{workspaceId}/github/local-tags)
// returns the repositories whose version tags the calling daemon reads for the
// Work page, with the tags the server has.
func (h *Handler) ListDaemonGitHubTags(w http.ResponseWriter, r *http.Request) {
	out := []daemonGitHubTagRepo{}
	wsID, ownerID, ok := h.daemonTagScope(w, r, map[string]any{"repositories": out})
	if !ok {
		return
	}
	repos, err := h.Queries.ListLocalGitHubReposForOwner(r.Context(), db.ListLocalGitHubReposForOwnerParams{
		WorkspaceID: wsID, OwnerID: ownerID, MaxRows: maxDaemonTagRepos,
	})
	var tags []db.WorkRepoTag
	if err == nil && len(repos) > 0 {
		tags, err = h.Queries.ListWorkRepoTags(r.Context(), wsID)
	}
	if err != nil {
		slog.WarnContext(r.Context(), "daemon github tags: query failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list tags")
		return
	}
	for _, repo := range repos {
		one := daemonGitHubTagRepo{RepoOwner: repo.RepoOwner, RepoName: repo.RepoName, Tags: []daemonGitHubTag{}}
		for _, tag := range tags {
			if tag.RepoOwner == repo.RepoOwner && tag.RepoName == repo.RepoName {
				one.Tags = append(one.Tags, daemonGitHubTag{
					Name: tag.Name, CommitSHA: tag.CommitSha, Previous: tag.Previous, ContentsKnown: tag.ContentsKnown,
				})
			}
		}
		out = append(out, one)
	}
	writeJSON(w, http.StatusOK, map[string]any{"repositories": out})
}

// SyncDaemonGitHubTags (POST /api/daemon/workspaces/{workspaceId}/github/sync-tags)
// stores the version tags of one repository: names is all of them, tags the new
// and changed ones. A daemon can only report a repository in which its owner
// linked a pull request, and only what the tags are, never what Multica does.
func (h *Handler) SyncDaemonGitHubTags(w http.ResponseWriter, r *http.Request) {
	wsID, ownerID, ok := h.daemonTagScope(w, r, map[string]any{"synced": 0})
	if !ok {
		return
	}
	var req daemonSyncGitHubTagsRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	params, problem := workRepoTagParams(wsID, req)
	if problem != "" {
		writeError(w, http.StatusBadRequest, problem)
		return
	}
	ctx := r.Context()
	fail := func(err error) {
		slog.WarnContext(ctx, "daemon github tags: sync failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to store tags")
	}
	repos, err := h.Queries.ListLocalGitHubReposForOwner(ctx, db.ListLocalGitHubReposForOwnerParams{
		WorkspaceID: wsID, OwnerID: ownerID, MaxRows: maxDaemonTagRepos,
	})
	if err != nil {
		fail(err)
		return
	}
	if !slices.Contains(repos, db.ListLocalGitHubReposForOwnerRow{RepoOwner: req.RepoOwner, RepoName: req.RepoName}) {
		writeError(w, http.StatusForbidden, "no pull request of this repository is linked by the owner of this daemon")
		return
	}
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		fail(err)
		return
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)
	for _, tag := range params {
		stored, err := qtx.UpsertWorkRepoTag(ctx, tag)
		if err != nil {
			fail(err)
			return
		}
		if stored == 0 {
			writeError(w, http.StatusNotFound, "workspace not found")
			return
		}
	}
	err = qtx.DeleteWorkRepoTagsExcept(ctx, db.DeleteWorkRepoTagsExceptParams{
		WorkspaceID: wsID, RepoOwner: req.RepoOwner, RepoName: req.RepoName, Names: append([]string{}, req.Names...),
	})
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		fail(err)
		return
	}
	h.publish(protocol.EventWorkReleased, uuidToString(wsID), "system", "", map[string]any{})
	writeJSON(w, http.StatusOK, map[string]any{"synced": len(params)})
}

// workRepoTagParams checks a report. The rows are in order of name, so two
// reports at once take their locks in the same order.
func workRepoTagParams(wsID pgtype.UUID, req daemonSyncGitHubTagsRequest) ([]db.UpsertWorkRepoTagParams, string) {
	if len(req.Names) > maxDaemonTags || len(req.Tags) > maxDaemonTags {
		return nil, "too many tags"
	}
	out := make([]db.UpsertWorkRepoTagParams, 0, len(req.Tags))
	for _, tag := range req.Tags {
		at, err := time.Parse(time.RFC3339, tag.TaggedAt)
		if err != nil || tag.Name == "" || len(tag.Name) > maxDaemonTagName || len(tag.Previous) > maxDaemonTagName ||
			!commitSHARe.MatchString(tag.CommitSHA) || len(tag.PullRequestNumbers) > maxDaemonTagNumbers ||
			!slices.Contains(req.Names, tag.Name) {
			return nil, "invalid tag"
		}
		numbers := []int32{}
		known := tag.ContentsKnown && req.ContentsVersion >= workTagContentsVersion
		if known {
			numbers = append(numbers, tag.PullRequestNumbers...)
		}
		out = append(out, db.UpsertWorkRepoTagParams{
			WorkspaceID: wsID, RepoOwner: req.RepoOwner, RepoName: req.RepoName, Name: tag.Name,
			CommitSha: tag.CommitSHA, TaggedAt: pgtype.Timestamptz{Time: at, Valid: true}, Previous: tag.Previous,
			ContentsKnown: known, PullRequestNumbers: numbers,
		})
	}
	slices.SortFunc(out, func(a, b db.UpsertWorkRepoTagParams) int { return cmp.Compare(a.Name, b.Name) })
	return out, ""
}

// workRepoKey names a repository the way both pull requests and tags store it.
type workRepoKey struct{ owner, name string }

// tagHolds reports whether a merged pull request went out with one of the tags
// of its repository, newest first. What lies before the oldest tag Multica
// keeps, or in a tag whose contents could not be read, is told by the time of
// the merge: that is enough to not announce it as coming next.
func tagHolds(tags []db.WorkRepoTag, number int32, mergedAt pgtype.Timestamptz) bool {
	for i, tag := range tags {
		if slices.Contains(tag.PullRequestNumbers, number) {
			return true
		}
		if (!tag.ContentsKnown || i == len(tags)-1) && mergedAt.Valid && !mergedAt.Time.After(tag.TaggedAt.Time) {
			return true
		}
	}
	return false
}

func tagsByRepo(tags []db.WorkRepoTag) map[workRepoKey][]db.WorkRepoTag {
	out := map[workRepoKey][]db.WorkRepoTag{}
	for _, tag := range tags {
		key := workRepoKey{tag.RepoOwner, tag.RepoName}
		out[key] = append(out[key], tag)
	}
	return out
}

// withoutTagged drops the rows of pull requests that went out with a tag.
func withoutTagged(rows []workReleaseRow, tags []db.WorkRepoTag) []workReleaseRow {
	if len(tags) == 0 {
		return rows
	}
	byRepo := tagsByRepo(tags)
	return slices.DeleteFunc(rows, func(row workReleaseRow) bool {
		return row.Provider == "github" && tagHolds(byRepo[workRepoKey{row.RepoOwner, row.RepoName}], row.PrNumber, row.MergedAt)
	})
}

// visibleWorkRepos are the repositories with tags that the viewer may know:
// they can see an issue with work in them.
func (h *Handler) visibleWorkRepos(ctx context.Context, wsID pgtype.UUID, hidden projectaccess.Hidden) (map[workRepoKey]bool, error) {
	projects, err := h.Queries.ListWorkRepoProjects(ctx, wsID)
	if err != nil {
		return nil, err
	}
	visible := map[workRepoKey]bool{}
	for _, row := range projects {
		if hidden.CanSeeProject(row.ProjectID) {
			visible[workRepoKey{row.RepoOwner, row.RepoName}] = true
		}
	}
	return visible, nil
}

// visibleWorkRepoTag finds a version tag by its id, which is also the id of its
// release. A tag the viewer may not know is not found.
func (h *Handler) visibleWorkRepoTag(ctx context.Context, wsID, id pgtype.UUID, hidden projectaccess.Hidden) (tag db.WorkRepoTag, found bool, err error) {
	tags, err := h.Queries.ListWorkRepoTags(ctx, wsID)
	if err != nil {
		return tag, false, err
	}
	at := slices.IndexFunc(tags, func(tag db.WorkRepoTag) bool { return tag.ID == id })
	if at < 0 {
		return tag, false, nil
	}
	visible, err := h.visibleWorkRepos(ctx, wsID, hidden)
	return tags[at], visible[workRepoKey{tags[at].RepoOwner, tags[at].RepoName}], err
}

// workTagReleases turns the version tags into releases as one viewer sees
// them, newest first. A tag of a repository none of whose issues they can see
// is left out.
func (h *Handler) workTagReleases(ctx context.Context, wsID pgtype.UUID, tags []db.WorkRepoTag, hidden projectaccess.Hidden, prefix string) ([]WorkReleaseResponse, error) {
	if len(tags) == 0 {
		return nil, nil
	}
	visible, err := h.visibleWorkRepos(ctx, wsID, hidden)
	if err != nil {
		return nil, err
	}
	work, err := h.Queries.ListTaggedWork(ctx, wsID)
	if err != nil {
		return nil, err
	}
	rows := map[pgtype.UUID][]workReleaseRow{}
	known := map[pgtype.UUID]map[int32]bool{}
	for _, row := range work {
		rows[row.TagID] = append(rows[row.TagID], workReleaseRow{
			ID: row.ID, Provider: "github", RepoOwner: row.RepoOwner, RepoName: row.RepoName,
			PrNumber: row.PrNumber, Title: row.Title, HtmlUrl: row.HtmlUrl, MergedAt: row.MergedAt,
			IssueID: row.IssueID, IssueNumber: row.IssueNumber, IssueTitle: row.IssueTitle,
			IssueProjectID: row.IssueProjectID,
		})
		if known[row.TagID] == nil {
			known[row.TagID] = map[int32]bool{}
		}
		known[row.TagID][row.PrNumber] = true
	}
	out := []WorkReleaseResponse{}
	for _, tag := range tags {
		if !visible[workRepoKey{tag.RepoOwner, tag.RepoName}] {
			continue
		}
		release := WorkReleaseResponse{
			workReleaseContents: workReleaseContentsFor(rows[tag.ID], hidden, prefix),
			ID:                  uuidToString(tag.ID),
			Source:              "tag",
			Name:                tag.Name,
			ReleasedAt:          timestampToString(tag.TaggedAt),
			RepoOwner:           tag.RepoOwner,
			RepoName:            tag.RepoName,
			CommitSHA:           tag.CommitSha,
			ContentsKnown:       tag.ContentsKnown,
			OtherNumbers:        []int32{},
		}
		for _, number := range tag.PullRequestNumbers {
			if !known[tag.ID][number] {
				release.OtherNumbers = append(release.OtherNumbers, number)
			}
		}
		out = append(out, release)
	}
	return out, nil
}

// releaseTitle compares "v1.4" and "1.4" as the same release.
func releaseTitle(name string) string {
	return strings.TrimPrefix(strings.ToLower(strings.TrimSpace(name)), "v")
}

// mergeWorkReleases puts the releases people recorded and the tags in one list,
// newest first. A tag with the name of a recorded release that has work of its
// repository is that release; it adds the commit.
func mergeWorkReleases(recorded, tagged []WorkReleaseResponse) []WorkReleaseResponse {
	for _, tag := range tagged {
		at := slices.IndexFunc(recorded, func(release WorkReleaseResponse) bool {
			return release.Source == "recorded" && release.CommitSHA == "" && releaseTitle(release.Name) == releaseTitle(tag.Name) &&
				slices.ContainsFunc(release.Items, func(item WorkReleaseItem) bool {
					return item.RepoOwner == tag.RepoOwner && item.RepoName == tag.RepoName
				})
		})
		if at < 0 {
			recorded = append(recorded, tag)
			continue
		}
		release := &recorded[at]
		release.ID, release.RepoOwner, release.RepoName, release.CommitSHA = tag.ID, tag.RepoOwner, tag.RepoName, tag.CommitSHA
	}
	slices.SortStableFunc(recorded, func(a, b WorkReleaseResponse) int {
		at, _ := time.Parse(time.RFC3339, a.ReleasedAt)
		bt, _ := time.Parse(time.RFC3339, b.ReleasedAt)
		return bt.Compare(at)
	})
	return recorded
}
