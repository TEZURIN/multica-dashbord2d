package handler

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	// workReleaseLookback is how far back the first release of a workspace
	// reaches, so it does not collect everything ever merged.
	workReleaseLookback = 14 * 24 * time.Hour
	workReleasesListed  = 10
	maxWorkReleaseItems = 1000
	maxWorkReleaseName  = 60
	firstWorkRelease    = "1.0"
)

type WorkIssueRef struct {
	ID         string  `json:"id"`
	Identifier string  `json:"identifier"`
	Title      string  `json:"title"`
	ProjectID  *string `json:"project_id"`
	// Only in a release: its stage, and the issue it is a part of when the
	// viewer can see that one.
	Stage  *int32        `json:"stage,omitempty"`
	Parent *WorkIssueRef `json:"parent,omitempty"`
}

// WorkReleaseItem is one merged pull request in a release.
type WorkReleaseItem struct {
	PullRequestID string         `json:"pull_request_id"`
	Provider      string         `json:"provider"`
	RepoOwner     string         `json:"repo_owner"`
	RepoName      string         `json:"repo_name"`
	Number        int32          `json:"number"`
	Title         string         `json:"title"`
	HtmlURL       string         `json:"html_url"`
	MergedAt      *string        `json:"merged_at"`
	Issues        []WorkIssueRef `json:"issues"`
}

// workReleaseContents is a list of pull requests as one viewer sees it.
// HiddenCount is how many more there are on issues in private projects the
// viewer cannot open.
type workReleaseContents struct {
	Items       []WorkReleaseItem `json:"items"`
	HiddenCount int               `json:"hidden_count"`
}

// WorkReleaseResponse is a release a person recorded in Multica, or a version
// tag of a repository. CommitSHA is empty when Multica does not know the commit
// it stands for. OtherNumbers are its pull requests that no issue is linked to
// and Multica knows nothing else about; while ContentsKnown is false, nothing
// is known about what is in it at all.
type WorkReleaseResponse struct {
	workReleaseContents
	ID             string  `json:"id"`
	Source         string  `json:"source"` // recorded | tag
	Name           string  `json:"name"`
	ReleasedAt     string  `json:"released_at"`
	ReleasedByID   string  `json:"released_by_id"`
	ReleasedByName string  `json:"released_by_name"`
	RepoOwner      string  `json:"repo_owner"`
	RepoName       string  `json:"repo_name"`
	CommitSHA      string  `json:"commit_sha"`
	ContentsKnown  bool    `json:"contents_known"`
	OtherNumbers   []int32 `json:"other_numbers"`
}

type WorkNextReleaseResponse struct {
	workReleaseContents
	SuggestedName string `json:"suggested_name"`
	Since         string `json:"since"`
}

type WorkReleasesResponse struct {
	Releases   []WorkReleaseResponse   `json:"releases"`
	Next       WorkNextReleaseResponse `json:"next"`
	CanRelease bool                    `json:"can_release"`
}

// workReleaseRow is what ListReleasedWork and ListUnreleasedWork share: one
// row per pull request and linked issue.
type workReleaseRow struct {
	ID             pgtype.UUID
	Provider       string
	RepoOwner      string
	RepoName       string
	PrNumber       int32
	Title          string
	HtmlUrl        string
	MergedAt       pgtype.Timestamptz
	IssueID        pgtype.UUID
	IssueNumber    pgtype.Int4
	IssueTitle     pgtype.Text
	IssueProjectID pgtype.UUID
}

// workReleaseContentsFor groups rows by pull request, in their order. A pull
// request is hidden when every issue it belongs to is hidden from the viewer.
func workReleaseContentsFor(rows []workReleaseRow, hidden projectaccess.Hidden, prefix string) workReleaseContents {
	out := workReleaseContents{Items: []WorkReleaseItem{}}
	type entry struct {
		item    WorkReleaseItem
		visible bool
	}
	entries := map[pgtype.UUID]*entry{}
	order := []*entry{}
	for _, row := range rows {
		e, ok := entries[row.ID]
		if !ok {
			e = &entry{item: WorkReleaseItem{
				PullRequestID: uuidToString(row.ID),
				Provider:      row.Provider,
				RepoOwner:     row.RepoOwner,
				RepoName:      row.RepoName,
				Number:        row.PrNumber,
				Title:         row.Title,
				HtmlURL:       row.HtmlUrl,
				MergedAt:      timestampToPtr(row.MergedAt),
				Issues:        []WorkIssueRef{},
			}}
			entries[row.ID] = e
			order = append(order, e)
		}
		if !row.IssueID.Valid {
			// Its issue was deleted. Only someone who sees every project may
			// see it, because its own can no longer be checked.
			e.visible = e.visible || hidden.Empty()
			continue
		}
		if !hidden.CanSeeProject(row.IssueProjectID) {
			continue
		}
		e.visible = true
		e.item.Issues = append(e.item.Issues, WorkIssueRef{
			ID:         uuidToString(row.IssueID),
			Identifier: prefix + "-" + strconv.Itoa(int(row.IssueNumber.Int32)),
			Title:      row.IssueTitle.String,
			ProjectID:  uuidToPtr(row.IssueProjectID),
		})
	}
	for _, e := range order {
		if e.visible {
			out.Items = append(out.Items, e.item)
		} else {
			out.HiddenCount++
		}
	}
	return out
}

// workReleaseStart is the time from which merged work counts: where the first
// release began, or two weeks back while there is none.
func workReleaseStart(ctx context.Context, q *db.Queries, workspaceID pgtype.UUID) (pgtype.Timestamptz, error) {
	since, err := q.GetWorkReleaseStart(ctx, workspaceID)
	if errors.Is(err, pgx.ErrNoRows) {
		return pgtype.Timestamptz{Time: time.Now().Add(-workReleaseLookback), Valid: true}, nil
	}
	return since, err
}

// listUnreleasedWork is what the next release holds: merged, in no recorded
// release, and not out with a version tag.
func listUnreleasedWork(ctx context.Context, q *db.Queries, workspaceID pgtype.UUID, since pgtype.Timestamptz) ([]workReleaseRow, error) {
	rows, err := q.ListUnreleasedWork(ctx, db.ListUnreleasedWorkParams{WorkspaceID: workspaceID, Since: since})
	if err != nil {
		return nil, err
	}
	tags, err := q.ListWorkRepoTags(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]workReleaseRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, workReleaseRow{
			ID: r.ID, Provider: r.Provider, RepoOwner: r.RepoOwner, RepoName: r.RepoName,
			PrNumber: r.PrNumber, Title: r.Title, HtmlUrl: r.HtmlUrl, MergedAt: r.MergedAt,
			IssueID:        r.IssueID,
			IssueNumber:    pgtype.Int4{Int32: r.IssueNumber, Valid: true},
			IssueTitle:     pgtype.Text{String: r.IssueTitle, Valid: true},
			IssueProjectID: r.IssueProjectID,
		})
	}
	return withoutTagged(out, tags), nil
}

var lastNumberRe = regexp.MustCompile(`(\d+)(\D*)$`)

// nextWorkReleaseName raises the last number in name: "1.4" becomes "1.5".
// A name without a number has no obvious successor.
func nextWorkReleaseName(name string) string {
	at := lastNumberRe.FindStringSubmatchIndex(name)
	if at == nil {
		return ""
	}
	n, err := strconv.Atoi(name[at[2]:at[3]])
	if err != nil {
		return ""
	}
	return name[:at[2]] + strconv.Itoa(n+1) + name[at[3]:]
}

// workMember resolves the workspace and the caller's membership. Guests have
// no part in releases and merging; the guest allowlist already refuses them.
func (h *Handler) workMember(w http.ResponseWriter, r *http.Request) (db.Member, bool) {
	workspaceID := h.resolveWorkspaceID(r)
	if _, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id"); !ok {
		return db.Member{}, false
	}
	member, ok := h.workspaceMember(w, r, workspaceID)
	if !ok {
		return db.Member{}, false
	}
	if projectaccess.IsGuestRole(member.Role) {
		writeError(w, http.StatusForbidden, "insufficient permissions")
		return db.Member{}, false
	}
	return member, true
}

// ListWorkReleases (GET /api/work/releases) returns the latest releases and
// what the next one would hold.
func (h *Handler) ListWorkReleases(w http.ResponseWriter, r *http.Request) {
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	resp, err := h.workReleases(r.Context(), member, hidden)
	if err != nil {
		if writeQueryCancellation(w, r, err) {
			return
		}
		slog.WarnContext(r.Context(), "list work releases failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list releases")
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) workReleases(ctx context.Context, member db.Member, hidden projectaccess.Hidden) (WorkReleasesResponse, error) {
	wsID := member.WorkspaceID
	resp := WorkReleasesResponse{
		Releases:   []WorkReleaseResponse{},
		CanRelease: projectaccess.IsManagerRole(member.Role),
	}
	releases, err := h.Queries.ListWorkReleases(ctx, db.ListWorkReleasesParams{WorkspaceID: wsID, Limit: workReleasesListed})
	if err != nil {
		return resp, err
	}
	names := make([]string, 0, len(releases))
	for _, release := range releases {
		names = append(names, release.Name)
	}
	released, err := h.Queries.ListReleasedWork(ctx, db.ListReleasedWorkParams{WorkspaceID: wsID, Names: names})
	if err != nil {
		return resp, err
	}
	byRelease := map[string][]workReleaseRow{}
	for _, row := range released {
		byRelease[row.ReleaseName] = append(byRelease[row.ReleaseName], workReleaseRow{
			ID: row.ID, Provider: row.Provider, RepoOwner: row.RepoOwner, RepoName: row.RepoName,
			PrNumber: row.PrNumber, Title: row.Title, HtmlUrl: row.HtmlUrl, MergedAt: row.MergedAt,
			IssueID: row.IssueID, IssueNumber: row.IssueNumber, IssueTitle: row.IssueTitle,
			IssueProjectID: row.IssueProjectID,
		})
	}
	prefix := h.getIssuePrefix(ctx, wsID)
	for _, release := range releases {
		resp.Releases = append(resp.Releases, WorkReleaseResponse{
			workReleaseContents: workReleaseContentsFor(byRelease[release.Name], hidden, prefix),
			ID:                  release.Name,
			Source:              "recorded",
			Name:                release.Name,
			ReleasedAt:          timestampToString(release.ReleasedAt),
			ReleasedByID:        uuidToString(release.ReleasedBy),
			ReleasedByName:      release.ReleasedByName,
			ContentsKnown:       true,
			OtherNumbers:        []int32{},
		})
	}
	tags, err := h.Queries.ListWorkRepoTags(ctx, wsID)
	if err != nil {
		return resp, err
	}
	tagged, err := h.workTagReleases(ctx, wsID, tags, hidden, prefix)
	if err != nil {
		return resp, err
	}
	resp.Releases = mergeWorkReleases(resp.Releases, tagged)
	if len(resp.Releases) > workReleasesListed {
		resp.Releases = resp.Releases[:workReleasesListed]
	}
	if err := h.placeReleasedIssues(ctx, wsID, resp.Releases, hidden, prefix); err != nil {
		return resp, err
	}

	since, err := workReleaseStart(ctx, h.Queries, wsID)
	if err != nil {
		return resp, err
	}
	next, err := listUnreleasedWork(ctx, h.Queries, wsID, since)
	if err != nil {
		return resp, err
	}
	resp.Next = WorkNextReleaseResponse{
		workReleaseContents: workReleaseContentsFor(next, hidden, prefix),
		SuggestedName:       firstWorkRelease,
		Since:               timestampToString(since),
	}
	if len(resp.Releases) > 0 {
		resp.Next.SuggestedName = nextWorkReleaseName(resp.Releases[0].Name)
	}
	return resp, nil
}

// placeReleasedIssues adds the stage and the parent of every issue in the
// releases, so that a past tree can show big tasks as one card.
func (h *Handler) placeReleasedIssues(ctx context.Context, wsID pgtype.UUID, releases []WorkReleaseResponse, hidden projectaccess.Hidden, prefix string) error {
	issues := map[string][]*WorkIssueRef{}
	ids := []pgtype.UUID{}
	for _, release := range releases {
		for i := range release.Items {
			for j := range release.Items[i].Issues {
				issue := &release.Items[i].Issues[j]
				if issues[issue.ID] == nil {
					ids = append(ids, parseUUID(issue.ID))
				}
				issues[issue.ID] = append(issues[issue.ID], issue)
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	places, err := h.Queries.ListWorkIssuePlaces(ctx, db.ListWorkIssuePlacesParams{WorkspaceID: wsID, Ids: ids})
	if err != nil {
		return err
	}
	for _, place := range places {
		for _, issue := range issues[uuidToString(place.ID)] {
			if place.Stage.Valid {
				issue.Stage = &place.Stage.Int32
			}
			if place.ParentID.Valid && hidden.CanSeeProject(place.ParentProjectID) {
				issue.Parent = &WorkIssueRef{
					ID:         uuidToString(place.ParentID),
					Identifier: prefix + "-" + strconv.Itoa(int(place.ParentNumber.Int32)),
					Title:      place.ParentTitle.String,
					ProjectID:  uuidToPtr(place.ParentProjectID),
				}
			}
		}
	}
	return nil
}

type createWorkReleaseRequest struct {
	Name           string   `json:"name"`
	PullRequestIDs []string `json:"pull_request_ids"`
}

// CreateWorkRelease (POST /api/work/releases) records a release of the pull
// requests the person was shown. Work merged after they looked stays in the
// next release. Nothing outside Multica is started.
func (h *Handler) CreateWorkRelease(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	if !projectaccess.IsManagerRole(member.Role) {
		writeErrorCode(w, http.StatusForbidden, "not_allowed", "only workspace owners and admins can release")
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	var req createWorkReleaseRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	name := strings.Join(strings.Fields(req.Name), " ")
	if name == "" || len([]rune(name)) > maxWorkReleaseName {
		writeErrorCode(w, http.StatusBadRequest, "invalid_name", "a release needs a name of at most 60 characters")
		return
	}
	if len(req.PullRequestIDs) == 0 || len(req.PullRequestIDs) > maxWorkReleaseItems {
		writeErrorCode(w, http.StatusBadRequest, "empty", "a release needs at least one merged pull request")
		return
	}
	wanted := map[string]bool{}
	for _, raw := range req.PullRequestIDs {
		id, ok := parseUUIDOrBadRequest(w, raw, "pull_request_ids")
		if !ok {
			return
		}
		wanted[uuidToString(id)] = true
	}

	ctx := r.Context()
	fail := func(err error) {
		slog.WarnContext(ctx, "create work release failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to create the release")
	}
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		fail(err)
		return
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)
	since, err := workReleaseStart(ctx, qtx, member.WorkspaceID)
	if err != nil {
		fail(err)
		return
	}
	created, err := qtx.CreateWorkRelease(ctx, db.CreateWorkReleaseParams{
		WorkspaceID: member.WorkspaceID, Name: name, ReleasedBy: parseUUID(userID), CollectsSince: since,
	})
	if isUniqueViolation(err) {
		writeErrorCode(w, http.StatusConflict, "name_taken", "there is already a release with this name")
		return
	}
	if err != nil {
		fail(err)
		return
	}
	if created == 0 {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}
	rows, err := listUnreleasedWork(ctx, qtx, member.WorkspaceID, since)
	if err != nil {
		fail(err)
		return
	}
	items := db.AddWorkReleaseItemsParams{WorkspaceID: member.WorkspaceID, ReleaseName: name}
	for _, item := range workReleaseContentsFor(rows, hidden, "").Items {
		if wanted[item.PullRequestID] {
			items.PullRequestIds = append(items.PullRequestIds, parseUUID(item.PullRequestID))
			items.Providers = append(items.Providers, item.Provider)
		}
	}
	const changed = "the next release changed since you looked"
	if len(items.PullRequestIds) != len(wanted) {
		writeErrorCode(w, http.StatusConflict, "changed", changed)
		return
	}
	err = qtx.AddWorkReleaseItems(ctx, items)
	if isUniqueViolation(err) {
		writeErrorCode(w, http.StatusConflict, "changed", changed)
		return
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		fail(err)
		return
	}
	h.publish(protocol.EventWorkReleased, uuidToString(member.WorkspaceID), "member", userID, map[string]any{})
	writeJSON(w, http.StatusCreated, map[string]string{"name": name})
}
