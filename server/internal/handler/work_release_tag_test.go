package handler

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// localPullRequest is a pull request without a GitHub App, linked by userID.
func (f *workFixture) localPullRequest(userID string, number int, mergedAt any) (prID, issueID string) {
	f.t.Helper()
	state := "open"
	if mergedAt != nil {
		state = "merged"
	}
	prID, issueID = f.pullRequest(number, state, mergedAt, testutil.Cols{"installation_id": 0})
	dbfx.Exec(f.t, `UPDATE issue_pull_request SET linked_by_type = 'member', linked_by_id = $1 WHERE pull_request_id = $2`, userID, prID)
	return prID, issueID
}

func (f *workFixture) syncTags(ownerID string, body map[string]any) *testutil.Response {
	f.t.Helper()
	path := "/api/daemon/workspaces/" + f.workspaceID + "/github/sync-tags"
	req := newLocalPRDaemonRequest("POST", path, body, f.workspaceID, "daemon-tags", ownerID)
	return testutil.Call(f.t, testHandler.SyncDaemonGitHubTags, withURLParam(req, "workspaceId", f.workspaceID))
}

func (f *workFixture) daemonTags(ownerID string) []daemonGitHubTagRepo {
	f.t.Helper()
	path := "/api/daemon/workspaces/" + f.workspaceID + "/github/local-tags"
	req := newLocalPRDaemonRequest("GET", path, nil, f.workspaceID, "daemon-tags", ownerID)
	return testutil.Decode[struct {
		Repositories []daemonGitHubTagRepo `json:"repositories"`
	}](f.t, testHandler.ListDaemonGitHubTags, withURLParam(req, "workspaceId", f.workspaceID), http.StatusOK).Repositories
}

func workTag(name, previous string, at time.Time, known bool, numbers ...int) map[string]any {
	return map[string]any{
		"name": name, "commit_sha": strings.Repeat("a", 39) + name[len(name)-1:], "previous": previous,
		"tagged_at": at.UTC().Format(time.RFC3339), "contents_known": known, "pull_request_numbers": numbers,
	}
}

func appTags(names []string, tags ...map[string]any) map[string]any {
	return map[string]any{"repo_owner": "acme", "repo_name": "app", "names": names, "tags": tags, "contents_version": workTagContentsVersion}
}

func TestWorkTagsAreReleases(t *testing.T) {
	f := newWorkFixture(t)
	ago := func(d time.Duration) time.Time { return time.Now().Add(-d) }
	f.localPullRequest(f.owner, 1, ago(50*time.Hour))
	f.localPullRequest(f.owner, 2, ago(20*time.Hour))
	// Merged before the newest tag, but the tag does not hold it.
	f.localPullRequest(f.owner, 3, ago(15*time.Hour))
	f.localPullRequest(f.owner, 4, ago(time.Hour))

	if repos := f.daemonTags(f.owner); len(repos) != 1 || repos[0].RepoName != "app" || len(repos[0].Tags) != 0 {
		t.Fatalf("repositories = %+v", repos)
	}
	f.syncTags(f.owner, appTags([]string{"v1.2", "v1.1"},
		workTag("v1.2", "v1.1", ago(10*time.Hour), true, 2, 77),
		workTag("v1.1", "", ago(40*time.Hour), false),
	)).Want(http.StatusOK)

	got := f.releases(f.owner)
	if len(got.Releases) != 2 || got.Releases[0].Name != "v1.2" || got.Releases[1].Name != "v1.1" {
		t.Fatalf("releases = %+v", got.Releases)
	}
	newest, first := got.Releases[0], got.Releases[1]
	if newest.Source != "tag" || !newest.ContentsKnown || newest.CommitSHA != strings.Repeat("a", 39)+"2" ||
		!slices.Equal(releaseNumbers(newest.workReleaseContents), []int32{2}) || !slices.Equal(newest.OtherNumbers, []int32{77}) {
		t.Fatalf("newest = %+v", newest)
	}
	// Nobody knows what was in the first one, and it says so.
	if first.ContentsKnown || len(first.Items) != 0 || len(first.OtherNumbers) != 0 {
		t.Fatalf("first = %+v", first)
	}
	if next := releaseNumbers(got.Next.workReleaseContents); !slices.Equal(next, []int32{4, 3}) {
		t.Fatalf("next = %v, want what is in no tag", next)
	}
	if got.Next.SuggestedName != "v1.3" {
		t.Fatalf("suggested name = %q", got.Next.SuggestedName)
	}

	// The daemon learns what is stored, and a tag deleted on GitHub goes.
	if tags := f.daemonTags(f.owner)[0].Tags; len(tags) != 2 || tags[0].Name != "v1.2" || !tags[0].ContentsKnown || tags[0].Previous != "v1.1" {
		t.Fatalf("stored tags = %+v", tags)
	}
	f.syncTags(f.owner, appTags([]string{"v1.1"})).Want(http.StatusOK)
	if left := f.releases(f.owner).Releases; len(left) != 1 || left[0].Name != "v1.1" {
		t.Fatalf("after a deletion = %+v", left)
	}
}

// A computer that was not updated yet misses what came in through a release
// branch. What it says is unknown until an updated one has read it.
func TestWorkTagContentsFromAnOlderDaemonAreUnknown(t *testing.T) {
	f := newWorkFixture(t)
	f.localPullRequest(f.owner, 1, time.Now().Add(-3*time.Hour))
	report := appTags([]string{"v1.0"}, workTag("v1.0", "v0.9", time.Now().Add(-time.Hour), true, 1))
	delete(report, "contents_version")
	f.syncTags(f.owner, report).Want(http.StatusOK)
	if got := f.releases(f.owner).Releases; len(got) != 1 || got[0].ContentsKnown || len(got[0].Items) != 0 {
		t.Fatalf("releases = %+v", got)
	}
	if tags := f.daemonTags(f.owner)[0].Tags; len(tags) != 1 || tags[0].ContentsKnown {
		t.Fatalf("an updated daemon would not read it again: %+v", tags)
	}
}

func TestWorkTagAddsTheCommitToARecordedRelease(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.localPullRequest(f.owner, 1, time.Now().Add(-3*time.Hour))
	f.release(f.owner, "1.0", prID).Want(http.StatusCreated)
	f.syncTags(f.owner, appTags([]string{"v1.0"}, workTag("v1.0", "v0.9", time.Now().Add(-time.Hour), true, 1))).Want(http.StatusOK)

	releases := f.releases(f.owner).Releases
	if len(releases) != 1 || releases[0].Name != "1.0" || releases[0].Source != "recorded" || releases[0].CommitSHA == "" || releases[0].ReleasedByName != "Work Owner" {
		t.Fatalf("releases = %+v", releases)
	}
}

func TestReleasedIssuesSayWhatTheyArePartOf(t *testing.T) {
	f := newWorkFixture(t)
	_, partID := f.localPullRequest(f.owner, 1, time.Now().Add(-3*time.Hour))
	parentID := dbfx.Issue(t, "Big task", testutil.Cols{"workspace_id": f.workspaceID, "creator_id": f.owner})
	dbfx.Exec(t, `UPDATE issue SET parent_issue_id = $1, stage = 2 WHERE id = $2`, parentID, partID)
	f.syncTags(f.owner, appTags([]string{"v1.0"}, workTag("v1.0", "v0.9", time.Now().Add(-time.Hour), true, 1))).Want(http.StatusOK)

	issue := f.releases(f.owner).Releases[0].Items[0].Issues[0]
	if issue.ID != partID || issue.Stage == nil || *issue.Stage != 2 || issue.Parent == nil || issue.Parent.ID != parentID || issue.Parent.Title != "Big task" {
		t.Fatalf("issue = %+v", issue)
	}
}

func TestOpenReleaseOnOwnComputer(t *testing.T) {
	f := newWorkFixture(t)
	f.localPullRequest(f.owner, 1, time.Now().Add(-3*time.Hour))
	colleague := f.user("Colleague", "member")
	runtimeID := f.computer(f.owner, "pc", "online", protocol.DaemonCapabilityBranchRunV1)
	f.syncTags(f.owner, appTags([]string{"v1.0"}, workTag("v1.0", "", time.Now().Add(-time.Hour), false))).Want(http.StatusOK)
	releaseID := f.releases(f.owner).Releases[0].ID
	open := func(userID, id string) *testutil.Response {
		return testutil.Call(t, testHandler.OpenWorkRun,
			f.request(userID, "POST", "/api/work/runs", map[string]string{"release_id": id, "computer_id": "pc"}))
	}

	open(f.owner, runtimeID).Want(http.StatusNotFound)
	open(colleague, releaseID).Want(http.StatusNotFound)
	open(f.owner, releaseID).Want(http.StatusAccepted)
	open(f.owner, releaseID).Want(http.StatusAccepted)
	runs := f.runs(f.owner).Runs
	if len(runs) != 1 {
		t.Fatalf("opening twice left %+v", runs)
	}
	if run := runs[0]; run.ReleaseID != releaseID || run.PullRequestID != "" || run.Branch != "v1.0" || run.Outdated {
		t.Fatalf("run = %+v", run)
	}
	if got := f.runs(colleague).Runs; len(got) != 0 {
		t.Fatalf("a colleague sees %+v", got)
	}
	prepare := f.claim(f.owner, runtimeID)["prepare"]
	if prepare.Commit != strings.Repeat("a", 39)+"0" || prepare.RepoURL != "https://github.com/acme/app" {
		t.Fatalf("prepare = %+v", prepare)
	}
	// It is the owner's to stop like any other result.
	req := withURLParam(f.request(f.owner, "POST", "/", nil), "workRunId", runs[0].ID)
	testutil.Call(t, testHandler.StopWorkRun, req).Want(http.StatusOK)
}

func TestWorkTagsAreGuarded(t *testing.T) {
	f := newWorkFixture(t)
	_, issueID := f.localPullRequest(f.owner, 1, time.Now().Add(-3*time.Hour))
	member := f.user("Member", "member")
	report := appTags([]string{"v1.0"}, workTag("v1.0", "", time.Now().Add(-time.Hour), false))

	// Only the computer of someone who linked work of the repository.
	f.syncTags(member, report).Want(http.StatusForbidden)
	if repos := f.daemonTags(member); len(repos) != 0 {
		t.Fatalf("repositories of someone else = %+v", repos)
	}
	f.syncTags(f.user("Guest", "guest"), report).Want(http.StatusNotFound)
	for _, broken := range []map[string]any{
		{"name": "v1.0", "commit_sha": "HEAD", "tagged_at": "2026-12-20T10:00:00Z"},
		{"name": "v1.0", "commit_sha": strings.Repeat("a", 40), "tagged_at": "yesterday"},
		{"name": "v9", "commit_sha": strings.Repeat("a", 40), "tagged_at": "2026-12-20T10:00:00Z"},
	} {
		f.syncTags(f.owner, appTags([]string{"v1.0"}, broken)).Want(http.StatusBadRequest)
	}
	f.syncTags(f.owner, report).Want(http.StatusOK)
	if n := len(f.releases(member).Releases); n != 1 {
		t.Fatalf("releases for a member = %d, want 1", n)
	}

	// Who sees none of its work does not learn of the repository.
	private := dbfx.Project(t, "Private", testutil.Cols{"workspace_id": f.workspaceID, "visibility": "private"})
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, private, issueID)
	if got := f.releases(member).Releases; len(got) != 0 {
		t.Fatalf("releases for an outsider = %+v", got)
	}
}
