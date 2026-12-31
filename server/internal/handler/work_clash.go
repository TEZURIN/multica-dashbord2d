package handler

import (
	"cmp"
	"context"
	"log/slog"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"golang.org/x/sync/errgroup"

	"github.com/multica-ai/multica/server/internal/integrations/ghsnapshot"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Clash warnings of the Work page: open pull requests into the same branch
// that change the same place.
//
// GitHub counts the changed lines from the commit a branch started at. Only
// when both started at the same one do their line numbers mean the same, so
// only then the warning speaks of lines, or is left out because the changes
// are apart. In every other case it says that the file is the same, no more.

const (
	// maxClashCandidates is how many open pull requests are compared, the ones
	// updated last.
	maxClashCandidates = 40
	// maxClashPairs is how many pairs are asked about building on each other.
	maxClashPairs = 40
	maxClashFiles = 20

	clashLines = "lines"
	clashFile  = "file"
)

type WorkClashFile struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
	// Line is about where in the file, as it was before both. 0 when unknown.
	Line int `json:"line"`
}

type WorkClash struct {
	PullRequestIDs [2]string `json:"pull_request_ids"`
	// Kind is "lines" when they change the same lines somewhere, else "file".
	Kind  string          `json:"kind"`
	Files []WorkClashFile `json:"files"`
	// FileCount is how many files there are, also when Files names fewer.
	FileCount int `json:"file_count"`
}

type clashCandidate struct {
	db.ListWorkClashCandidatesRow
	changes *ghsnapshot.PRChanges
}

func (c clashCandidate) target() string {
	return strings.ToLower(c.RepoOwner+"/"+c.RepoName) + "\x00" + c.BaseRef
}

// ListWorkClashes (GET /api/work/clashes) compares the open pull requests the
// viewer can see. Unchecked counts those it could not compare, so that silence
// is not taken for "no overlap".
func (h *Handler) ListWorkClashes(w http.ResponseWriter, r *http.Request) {
	member, ok := h.workMember(w, r)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, uuidToString(member.WorkspaceID))
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), ghsnapshot.ChangesTimeout)
	defer cancel()
	candidates, err := h.clashCandidates(ctx, member.WorkspaceID, hidden)
	if err != nil {
		if writeQueryCancellation(w, r, err) {
			return
		}
		slog.WarnContext(r.Context(), "list overlapping pull requests failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to compare pull requests")
		return
	}

	unchecked := max(0, len(candidates)-maxClashCandidates)
	candidates = candidates[:len(candidates)-unchecked]
	group := errgroup.Group{}
	group.SetLimit(5)
	for i := range candidates {
		c := &candidates[i]
		if !c.Connected || c.HeadSha == "" {
			continue
		}
		group.Go(func() error {
			changes, err := h.PRRefresh.Changes(ctx, c.InstallationID, c.RepoOwner, c.RepoName, c.BaseRef, c.PrNumber, c.HeadSha)
			if err != nil {
				slog.DebugContext(ctx, "clashes: read changes failed", "pr_number", c.PrNumber, "error", err)
				return nil
			}
			c.changes = changes
			return nil
		})
	}
	_ = group.Wait()

	found := []WorkClash{}
	pairs := [][2]clashCandidate{}
	for i, a := range candidates {
		if a.changes == nil || a.changes.Truncated {
			unchecked++
		}
		for _, b := range candidates[i+1:] {
			if a.changes == nil || b.changes == nil || a.target() != b.target() {
				continue
			}
			if files := clashFiles(a.changes, b.changes); len(files) > 0 {
				found = append(found, WorkClash{
					PullRequestIDs: [2]string{uuidToString(a.ID), uuidToString(b.ID)},
					Kind:           files[0].Kind,
					FileCount:      len(files),
					Files:          files[:min(len(files), maxClashFiles)],
				})
				pairs = append(pairs, [2]clashCandidate{a, b})
			}
		}
	}

	// One that builds on the other has its changes too. That is no clash.
	stacked := make([]bool, len(pairs))
	for i, pair := range pairs[:min(len(pairs), maxClashPairs)] {
		group.Go(func() error {
			a, b := pair[0], pair[1]
			holds, err := h.PRRefresh.OneHoldsOther(ctx, a.InstallationID, a.RepoOwner, a.RepoName, a.HeadSha, b.HeadSha)
			stacked[i] = err == nil && holds
			return nil
		})
	}
	_ = group.Wait()
	clashes := []WorkClash{}
	for i, clash := range found {
		if !stacked[i] {
			clashes = append(clashes, clash)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"clashes": clashes, "unchecked": unchecked})
}

// clashCandidates lists the pull requests that have another one to be compared
// with, once each, updated last first.
func (h *Handler) clashCandidates(ctx context.Context, workspaceID pgtype.UUID, hidden projectaccess.Hidden) ([]clashCandidate, error) {
	ws, err := h.getWorkspace(ctx, workspaceID)
	if err != nil || !githubFeaturesEnabled(ws) {
		return nil, err
	}
	rows, err := h.Queries.ListWorkClashCandidates(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	shared, err := h.workShared(ctx, workspaceID, hidden)
	if err != nil {
		return nil, err
	}
	visible := map[string]bool{}
	for _, one := range shared {
		visible[one.PullRequest.ID] = true
	}
	all := []clashCandidate{}
	targets := map[string]int{}
	seen := map[pgtype.UUID]bool{}
	for _, row := range rows {
		canSee := row.IssueID.Valid && hidden.CanSeeProject(row.IssueProjectID)
		if row.IsShared {
			canSee = visible[uuidToString(row.ID)]
		}
		if !canSee || row.BaseRef == "" || seen[row.ID] {
			continue
		}
		seen[row.ID] = true
		candidate := clashCandidate{ListWorkClashCandidatesRow: row}
		targets[candidate.target()]++
		all = append(all, candidate)
	}
	return slices.DeleteFunc(all, func(c clashCandidate) bool { return targets[c.target()] < 2 }), nil
}

// clashFiles lists the files both change in the same place, or in a place that
// is not known. Those with the same lines come first.
func clashFiles(a, b *ghsnapshot.PRChanges) []WorkClashFile {
	theirs := map[string]ghsnapshot.ChangedFile{}
	for _, file := range b.Files {
		theirs[file.Path] = file
	}
	sameStart := a.MergeBase != "" && a.MergeBase == b.MergeBase
	files := []WorkClashFile{}
	for _, mine := range a.Files {
		other, ok := theirs[mine.Path]
		// A file that is only renamed merges with any change in it.
		renamed := func(file ghsnapshot.ChangedFile) bool { return file.LinesKnown && len(file.Edits) == 0 }
		if !ok || renamed(mine) || renamed(other) {
			continue
		}
		if !sameStart || !mine.LinesKnown || !other.LinesKnown {
			files = append(files, WorkClashFile{Path: mine.Path, Kind: clashFile})
			continue
		}
		if line := sameLine(mine.Edits, other.Edits); line > 0 {
			files = append(files, WorkClashFile{Path: mine.Path, Kind: clashLines, Line: line})
		}
	}
	slices.SortFunc(files, func(a, b WorkClashFile) int {
		// "lines" before "file".
		return cmp.Or(-cmp.Compare(a.Kind, b.Kind), cmp.Compare(a.Path, b.Path))
	})
	return files
}

// sameLine is the first line that both change, or 0.
func sameLine(mine, theirs []ghsnapshot.Edit) int {
	for _, a := range mine {
		for _, b := range theirs {
			if a.Touches(b) {
				return max(a.From, b.From) + 1
			}
		}
	}
	return 0
}
