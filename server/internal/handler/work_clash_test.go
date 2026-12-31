package handler

import (
	"net/http"
	"slices"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

type clashList struct {
	Clashes   []WorkClash `json:"clashes"`
	Unchecked int         `json:"unchecked"`
}

func (f *workFixture) clashes(userID string) clashList {
	f.t.Helper()
	return testutil.Decode[clashList](f.t, testHandler.ListWorkClashes, f.request(userID, "GET", "/api/work/clashes", nil), http.StatusOK)
}

func changedFile(path, patch string, added, cut int) map[string]any {
	return map[string]any{"filename": path, "status": "modified", "additions": added, "deletions": cut, "patch": patch}
}

func comparison(mergeBase string, files ...map[string]any) map[string]any {
	return map[string]any{"status": "ahead", "merge_base_commit": map[string]any{"sha": mergeBase}, "files": files}
}

const (
	changesLine3  = "@@ -3,1 +3,1 @@\n-old\n+new"
	changesLine4  = "@@ -4,1 +4,1 @@\n-old\n+new"
	changesLine90 = "@@ -90,1 +90,1 @@\n-old\n+new"
)

// clashFixture has #11 to #13 open into main. #11 and #12 change neighbouring
// lines of a.go and places of b.go that are apart. #13 started elsewhere.
func clashFixture(t *testing.T) (*workFixture, []string) {
	f, ids := sharedFixture(t)
	f.github.compares = map[string]any{
		"main...sha-11":   comparison("base-1", changedFile("a.go", changesLine3, 1, 1), changedFile("b.go", changesLine3, 1, 1)),
		"main...sha-12":   comparison("base-1", changedFile("a.go", changesLine4, 1, 1), changedFile("b.go", changesLine90, 1, 1)),
		"main...sha-13":   comparison("base-2", changedFile("b.go", changesLine90, 1, 1)),
		"sha-13...sha-12": map[string]any{"status": "diverged"},
		"sha-12...sha-13": map[string]any{"status": "diverged"},
	}
	return f, ids
}

func (l clashList) between(a, b string) *WorkClash {
	for _, clash := range l.Clashes {
		if clash.PullRequestIDs == [2]string{a, b} || clash.PullRequestIDs == [2]string{b, a} {
			return &clash
		}
	}
	return nil
}

func TestWorkClashesNameLinesOnlyWhenTheyAreKnown(t *testing.T) {
	f, prs := clashFixture(t)
	got := f.clashes(f.owner)
	if got.Unchecked != 0 || len(got.Clashes) != 3 {
		t.Fatalf("clashes: %+v", got)
	}
	// b.go is changed by both, but apart, so it is not named.
	if c := got.between(prs[0], prs[1]); c == nil || c.Kind != clashLines || c.FileCount != 1 ||
		!slices.Equal(c.Files, []WorkClashFile{{Path: "a.go", Kind: clashLines, Line: 4}}) {
		t.Fatalf("#11 and #12: %+v", c)
	}
	// Line numbers of different starts do not compare: only the file is known.
	if c := got.between(prs[1], prs[2]); c == nil || c.Kind != clashFile || !slices.Equal(c.Files, []WorkClashFile{{Path: "b.go", Kind: clashFile}}) {
		t.Fatalf("#12 and #13: %+v", c)
	}

	asked := f.github.compared
	f.clashes(f.owner)
	if f.github.compared != asked {
		t.Fatalf("asked GitHub again: %d calls, then %d", asked, f.github.compared)
	}
}

func TestWorkClashesLeaveOutWhatBelongsTogether(t *testing.T) {
	f, prs := clashFixture(t)
	// #12 builds on #11, so it has the changes of #11 too.
	for _, pair := range []string{"sha-11...sha-12", "sha-12...sha-11"} {
		f.github.compares[pair] = map[string]any{"status": "ahead"}
	}
	got := f.clashes(f.owner)
	if got.between(prs[0], prs[1]) != nil || got.between(prs[1], prs[2]) == nil {
		t.Fatalf("clashes: %+v", got.Clashes)
	}

	// Combined ones go into the base as one, which is compared instead of them.
	if res := f.combine(f.owner, prs[0], prs[1]); res.Code != http.StatusCreated {
		t.Fatalf("combine: %d %s", res.Code, res.Body)
	}
	shared := f.shared(f.owner)[0]
	head := *shared.PullRequest.Branch + "-2"
	f.github.compares["main..."+head] = comparison("base-2", changedFile("b.go", changesLine90, 1, 1))
	got = f.clashes(f.owner)
	if len(got.Clashes) != 1 || got.between(shared.PullRequest.ID, prs[2]) == nil || got.Clashes[0].Kind != clashLines {
		t.Fatalf("clashes with the shared one: %+v", got)
	}
}

func TestWorkClashesSayWhatWasNotChecked(t *testing.T) {
	f, prs := clashFixture(t)
	delete(f.github.compares, "main...sha-13")
	// Other targets are never compared.
	f.pullRequest(14, "open", nil, testutil.Cols{"base_ref": "stable", "head_sha": "sha-14"})
	got := f.clashes(f.owner)
	if got.Unchecked != 1 || len(got.Clashes) != 1 || got.between(prs[0], prs[1]) == nil {
		t.Fatalf("clashes: %+v", got)
	}
	// Without a connected GitHub App nothing is read, and that is said too.
	dbfx.Exec(t, `DELETE FROM github_installation WHERE workspace_id = $1`, f.workspaceID)
	if got := f.clashes(f.owner); got.Unchecked != 3 || len(got.Clashes) != 0 {
		t.Fatalf("not connected: %+v", got)
	}
	dbfx.Exec(t, `UPDATE workspace SET settings = '{"github_enabled": false}' WHERE id = $1`, f.workspaceID)
	if got := f.clashes(f.owner); got.Unchecked != 0 || len(got.Clashes) != 0 {
		t.Fatalf("GitHub is off: %+v", got)
	}
}

func TestWorkClashesStayInsideWorkspaceAndProject(t *testing.T) {
	f, prs := clashFixture(t)
	other := newWorkFixture(t)
	if got := other.clashes(other.owner); len(got.Clashes) != 0 || got.Unchecked != 0 {
		t.Fatalf("another workspace sees %+v", got)
	}
	private := dbfx.Project(t, "Private", testutil.Cols{"workspace_id": f.workspaceID, "visibility": "private"})
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id IN (SELECT issue_id FROM issue_pull_request WHERE pull_request_id = $2)`, private, prs[0])
	got := f.clashes(f.user("Outside the project", "member"))
	if len(got.Clashes) != 1 || got.between(prs[1], prs[2]) == nil {
		t.Fatalf("outside the project: %+v", got)
	}
	guest := f.user("Work Guest", "guest")
	if res := testutil.Call(t, testHandler.ListWorkClashes, f.request(guest, "GET", "/api/work/clashes", nil)); res.Code != http.StatusForbidden {
		t.Fatalf("guest: %d", res.Code)
	}
}
