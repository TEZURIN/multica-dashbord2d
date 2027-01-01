package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/integrations/ghsnapshot"
	"github.com/multica-ai/multica/server/internal/testutil"
)

// workFixture is a workspace of its own with one owner, connected to a fake
// GitHub that holds one repository.
type workFixture struct {
	t           *testing.T
	workspaceID string
	owner       string
	github      *fakeWorkGitHub
}

const workInstallation = 77120001

// fakeWorkGitHub answers for one repository, acme/app. Fields are what GitHub
// would say; merges counts the merges it was asked for.
type fakeWorkGitHub struct {
	mu          sync.Mutex
	pull        map[string]any
	checks      []map[string]any
	reviews     []map[string]any
	repo        map[string]any
	permissions map[string]map[string]any // login -> reply
	denyToken   string
	onMerge     func(f *fakeWorkGitHub, body map[string]any) (int, string)
	merges      []map[string]any
	// What shared pull requests need: more pull requests by number, branches
	// with the heads merged into them, and the heads that conflict.
	more      map[int]map[string]any
	branches  map[string][]string
	conflicts map[string]bool
	onOpen    func() (int, string)
	// compares answers comparisons, by "base...head".
	compares map[string]any
	compared int
}

func (f *fakeWorkGitHub) markMerged() {
	f.pull["state"], f.pull["merged"], f.pull["merged_at"] = "closed", true, "2026-12-20T11:00:00Z"
	f.pull["updated_at"] = "2026-12-20T11:00:00Z"
}

func (f *fakeWorkGitHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	reply := func(status int, body any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	const repo = "/repos/acme/app"
	path := r.URL.Path
	if f.serveShared(reply, r, strings.TrimPrefix(path, repo)) {
		return
	}
	switch {
	case strings.HasPrefix(path, "/app/installations/") && strings.HasSuffix(path, "/access_tokens"):
		if f.denyToken != "" {
			reply(http.StatusUnprocessableEntity, map[string]any{"message": f.denyToken})
			return
		}
		reply(http.StatusCreated, map[string]any{
			"token":        "test-token",
			"expires_at":   time.Now().Add(time.Hour).Format(time.RFC3339),
			"repositories": []map[string]any{{"name": "app", "owner": map[string]any{"login": "acme"}}},
		})
	case strings.HasPrefix(path, "/app/installations/"):
		reply(http.StatusOK, map[string]any{"permissions": map[string]string{"contents": "write", "pull_requests": "write"}})
	case path == repo:
		reply(http.StatusOK, f.repo)
	case path == repo+"/pulls/7" && r.Method == http.MethodGet:
		reply(http.StatusOK, f.pull)
	case path == repo+"/pulls/7/reviews":
		reply(http.StatusOK, f.reviews)
	case path == repo+"/pulls/7/merge" && r.Method == http.MethodPut:
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.merges = append(f.merges, body)
		if f.onMerge != nil {
			status, message := f.onMerge(f, body)
			reply(status, map[string]any{"message": message})
			return
		}
		if f.pull["merged"] == true {
			reply(http.StatusMethodNotAllowed, map[string]any{"message": "Pull Request is not mergeable"})
			return
		}
		f.markMerged()
		reply(http.StatusOK, map[string]any{"merged": true})
	case strings.HasPrefix(path, repo+"/compare/"):
		f.compared++
		if body, ok := f.compares[strings.TrimPrefix(path, repo+"/compare/")]; ok {
			reply(http.StatusOK, body)
			return
		}
		reply(http.StatusNotFound, map[string]any{"message": "Not Found"})
	case strings.HasSuffix(path, "/check-runs"):
		reply(http.StatusOK, map[string]any{"total_count": len(f.checks), "check_runs": f.checks})
	case strings.HasSuffix(path, "/status"):
		reply(http.StatusOK, map[string]any{"total_count": 0, "statuses": []any{}})
	case strings.HasPrefix(path, repo+"/collaborators/"):
		login := strings.TrimSuffix(strings.TrimPrefix(path, repo+"/collaborators/"), "/permission")
		if body, ok := f.permissions[login]; ok {
			reply(http.StatusOK, body)
			return
		}
		reply(http.StatusNotFound, map[string]any{"message": "Not Found"})
	default:
		reply(http.StatusNotFound, map[string]any{"message": "no route " + r.Method + " " + path})
	}
}

func (f *fakeWorkGitHub) mergeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.merges)
}

func workCheck(name, status, conclusion string) map[string]any {
	return map[string]any{
		"id": len(name)*1000 + int(name[0]), "name": name, "head_sha": "head-1",
		"status": status, "conclusion": conclusion,
	}
}

func newWorkFixture(t *testing.T) *workFixture {
	t.Helper()
	if testHandler == nil {
		t.Skip("handler test fixture not initialized (no DB?)")
	}
	stamp := time.Now().UnixNano()
	f := &workFixture{t: t}
	f.workspaceID = dbfx.Workspace(t, "Work", fmt.Sprintf("work-%d", stamp), testutil.Cols{"issue_prefix": "WRK"})
	f.owner = f.user("Work Owner", "owner")
	t.Cleanup(func() {
		bg := context.Background()
		for _, sql := range []string{
			`DELETE FROM work_run_command WHERE workspace_id = $1`,
			`DELETE FROM work_run_consent WHERE workspace_id = $1`,
			`DELETE FROM work_run WHERE workspace_id = $1`,
			`DELETE FROM shared_pull_request_source WHERE workspace_id = $1`,
			`DELETE FROM shared_pull_request WHERE workspace_id = $1`,
			`DELETE FROM work_release_item WHERE workspace_id = $1`,
			`DELETE FROM work_release WHERE workspace_id = $1`,
			`DELETE FROM work_repo_tag WHERE workspace_id = $1`,
			`DELETE FROM issue_pull_request WHERE pull_request_id IN (SELECT id FROM github_pull_request WHERE workspace_id = $1)`,
			`DELETE FROM github_pull_request WHERE workspace_id = $1`,
			`DELETE FROM github_installation WHERE workspace_id = $1`,
			`DELETE FROM activity_log WHERE workspace_id = $1`,
		} {
			testPool.Exec(bg, sql, f.workspaceID)
		}
	})
	return f
}

func (f *workFixture) user(name, role string, over ...testutil.Cols) string {
	f.t.Helper()
	id := dbfx.User(f.t, name, fmt.Sprintf("work-%d@example.test", time.Now().UnixNano()), over...)
	dbfx.Member(f.t, f.workspaceID, id, role)
	return id
}

func (f *workFixture) request(userID, method, path string, body any) *http.Request {
	req := newRequestAs(userID, method, path, body)
	req.Header.Set("X-Workspace-ID", f.workspaceID)
	return req
}

// pullRequest stores a pull request linked to an issue and returns both ids.
func (f *workFixture) pullRequest(number int, state string, mergedAt any, over ...testutil.Cols) (prID, issueID string) {
	f.t.Helper()
	issueID = dbfx.Issue(f.t, fmt.Sprintf("Task %d", number), testutil.Cols{
		"workspace_id": f.workspaceID, "creator_id": f.owner, "status": "in_review",
	})
	cols := testutil.Cols{
		"workspace_id": f.workspaceID, "installation_id": workInstallation,
		"repo_owner": "acme", "repo_name": "app", "pr_number": number,
		"title": fmt.Sprintf("Change %d", number), "state": state, "head_sha": "head-1", "branch": fmt.Sprintf("b%d", number),
		"html_url":      fmt.Sprintf("https://github.com/acme/app/pull/%d", number),
		"pr_created_at": "2026-12-20T10:00:00Z", "pr_updated_at": "2026-12-20T10:00:00Z",
	}
	if mergedAt != nil {
		cols["merged_at"] = mergedAt
	}
	for _, o := range over {
		for k, v := range o {
			cols[k] = v
		}
	}
	prID = dbfx.Insert(f.t, "github_pull_request", cols)
	dbfx.Exec(f.t, `INSERT INTO issue_pull_request (issue_id, pull_request_id) VALUES ($1, $2)`, issueID, prID)
	return prID, issueID
}

// connect puts a fake GitHub behind the handler. The pull request it knows,
// #7, is green, reviewed by nobody and mergeable.
func (f *workFixture) connect() *fakeWorkGitHub {
	f.t.Helper()
	pemBytes, _ := generateTestRSAKeyPEM(f.t)
	f.t.Setenv("GITHUB_APP_ID", "424242")
	f.t.Setenv("GITHUB_APP_PRIVATE_KEY", string(pemBytes))
	f.github = &fakeWorkGitHub{
		pull: map[string]any{
			"number": 7, "title": "Change 7", "state": "open", "draft": false, "merged": false,
			"html_url": "https://github.com/acme/app/pull/7", "mergeable": true, "mergeable_state": "clean",
			"created_at": "2026-12-20T10:00:00Z", "updated_at": "2026-12-20T10:30:00Z",
			"head": map[string]any{"ref": "b7", "sha": "head-1", "label": "acme:b7"},
			"base": map[string]any{"ref": "main"},
			"user": map[string]any{"login": "builder"},
		},
		checks:      []map[string]any{workCheck("test", "completed", "success")},
		reviews:     []map[string]any{},
		repo:        map[string]any{"allow_merge_commit": true, "allow_squash_merge": true, "allow_rebase_merge": false},
		permissions: map[string]map[string]any{},
	}
	srv := httptest.NewServer(f.github)
	f.t.Cleanup(srv.Close)
	prevBase, prevRefresh := githubAPIBase, testHandler.PRRefresh
	client, err := ghsnapshot.NewClientFromEnv()
	if err != nil {
		f.t.Fatalf("snapshot client: %v", err)
	}
	client.SetAPIBase(srv.URL)
	githubAPIBase = srv.URL
	testHandler.PRRefresh = ghsnapshot.NewManager(client, testHandler.Queries, testPool, nil)
	f.t.Cleanup(func() { githubAPIBase, testHandler.PRRefresh = prevBase, prevRefresh })
	dbfx.Insert(f.t, "github_installation", testutil.Cols{
		"workspace_id": f.workspaceID, "installation_id": workInstallation,
		"account_login": "acme", "account_type": "Organization",
	})
	return f.github
}

func (f *workFixture) preview(userID, prID string) WorkMergePreview {
	f.t.Helper()
	req := withURLParam(f.request(userID, "GET", "/api/work/pull-requests/"+prID+"/merge", nil), "prId", prID)
	return testutil.Decode[WorkMergePreview](f.t, testHandler.GetWorkMerge, req, http.StatusOK)
}

func (f *workFixture) merge(userID, prID string, body map[string]any) *testutil.Response {
	f.t.Helper()
	req := withURLParam(f.request(userID, "POST", "/api/work/pull-requests/"+prID+"/merge", body), "prId", prID)
	return testutil.Call(f.t, testHandler.MergeWorkPullRequest, req)
}

func confirmedMerge() map[string]any {
	return map[string]any{"head_sha": "head-1", "base": "main", "method": "squash"}
}

func blockerCodes(p WorkMergePreview) []string {
	out := []string{}
	for _, b := range p.Blockers {
		out = append(out, b.Code)
	}
	return out
}

func TestWorkMergeMergesWhatWasConfirmedOnce(t *testing.T) {
	f := newWorkFixture(t)
	prID, issueID := f.pullRequest(7, "open", nil)
	gh := f.connect()

	preview := f.preview(f.owner, prID)
	if len(preview.Blockers) != 0 || preview.PullRequest.Base != "main" || preview.PullRequest.HeadSHA != "head-1" {
		t.Fatalf("preview = %+v", preview)
	}
	if !slices.Equal(preview.Methods, []string{"merge", "squash"}) || preview.ChecksTotal != 1 {
		t.Fatalf("methods = %v, checks = %d", preview.Methods, preview.ChecksTotal)
	}
	if len(preview.Issues) != 1 || preview.Issues[0].ID != issueID {
		t.Fatalf("issues = %+v", preview.Issues)
	}
	if gh.mergeCount() != 0 {
		t.Fatal("a preview must not merge")
	}

	// A double click: both answer the same, GitHub is asked once.
	for range 2 {
		var after WorkMergePreview
		f.merge(f.owner, prID, confirmedMerge()).Want(http.StatusOK).JSON(&after)
		if after.PullRequest.State != "merged" {
			t.Fatalf("state = %s, want merged", after.PullRequest.State)
		}
	}
	if gh.mergeCount() != 1 || gh.merges[0]["sha"] != "head-1" || gh.merges[0]["merge_method"] != "squash" {
		t.Fatalf("merges = %v", gh.merges)
	}
	if got := issueStatusForTest(t, issueID); got != "done" {
		t.Fatalf("issue status = %s, want done", got)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM activity_log WHERE issue_id = $1 AND action = 'pr_merged' AND actor_id = $2`, issueID, f.owner); n != 1 {
		t.Fatalf("pr_merged activities = %d, want 1", n)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM github_pull_request WHERE id = $1 AND state = 'merged' AND base_ref = 'main'`, prID); n != 1 {
		t.Fatal("the merged state and base branch were not stored")
	}
}

func TestWorkMergeRefusesWhatIsNotReady(t *testing.T) {
	cases := []struct {
		name    string
		arrange func(gh *fakeWorkGitHub)
		want    string
		details []string
	}{
		{"failed check", func(gh *fakeWorkGitHub) {
			gh.checks = []map[string]any{workCheck("test", "completed", "success"), workCheck("lint", "completed", "failure")}
		}, "checks_failed", []string{"lint"}},
		{"running check", func(gh *fakeWorkGitHub) {
			gh.checks = []map[string]any{workCheck("test", "in_progress", "")}
		}, "checks_running", []string{"test"}},
		{"conflict", func(gh *fakeWorkGitHub) {
			gh.pull["mergeable"], gh.pull["mergeable_state"] = false, "dirty"
		}, "conflict", nil},
		{"changes requested", func(gh *fakeWorkGitHub) {
			gh.reviews = []map[string]any{
				{"state": "CHANGES_REQUESTED", "user": map[string]any{"login": "ada"}},
				{"state": "CHANGES_REQUESTED", "user": map[string]any{"login": "ben"}},
				{"state": "APPROVED", "user": map[string]any{"login": "ben"}},
				{"state": "COMMENTED", "user": map[string]any{"login": "ada"}},
			}
		}, "changes_requested", []string{"ada"}},
		{"draft", func(gh *fakeWorkGitHub) { gh.pull["draft"] = true }, "draft", nil},
		{"closed", func(gh *fakeWorkGitHub) { gh.pull["state"] = "closed" }, "closed", nil},
		{"behind", func(gh *fakeWorkGitHub) { gh.pull["mergeable_state"] = "behind" }, "behind", nil},
		{"branch rules", func(gh *fakeWorkGitHub) { gh.pull["mergeable_state"] = "blocked" }, "rules", nil},
		{"not computed yet", func(gh *fakeWorkGitHub) { gh.pull["mergeable"] = nil }, "unknown", nil},
		{"app may not write", func(gh *fakeWorkGitHub) {
			gh.denyToken = "The permissions requested are not granted to this installation."
		}, "app_permission", nil},
		{"app does not cover the repository", func(gh *fakeWorkGitHub) { gh.denyToken = "Not found" }, "app_missing", nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newWorkFixture(t)
			prID, issueID := f.pullRequest(7, "open", nil)
			gh := f.connect()
			tc.arrange(gh)
			preview := f.preview(f.owner, prID)
			if !slices.Equal(blockerCodes(preview), []string{tc.want}) {
				t.Fatalf("blockers = %+v, want %s", preview.Blockers, tc.want)
			}
			if tc.details != nil && !slices.Equal(preview.Blockers[0].Details, tc.details) {
				t.Fatalf("details = %v, want %v", preview.Blockers[0].Details, tc.details)
			}
			var refusal workMergeRefusal
			f.merge(f.owner, prID, confirmedMerge()).Want(http.StatusConflict).JSON(&refusal)
			if refusal.Code != "blocked" || gh.mergeCount() != 0 {
				t.Fatalf("code = %s, merges = %d", refusal.Code, gh.mergeCount())
			}
			if got := issueStatusForTest(t, issueID); got != "in_review" {
				t.Fatalf("issue status = %s, want in_review", got)
			}
		})
	}
}

func TestWorkMergeNoticesWhatChangedSinceThePreview(t *testing.T) {
	for name, body := range map[string]map[string]any{
		"new commits": {"head_sha": "head-0", "base": "main"},
		"other base":  {"head_sha": "head-1", "base": "develop"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWorkFixture(t)
			prID, _ := f.pullRequest(7, "open", nil)
			gh := f.connect()
			var refusal workMergeRefusal
			f.merge(f.owner, prID, body).Want(http.StatusConflict).JSON(&refusal)
			if refusal.Code != "changed" || refusal.Preview.PullRequest.HeadSHA != "head-1" || refusal.Preview.PullRequest.Base != "main" {
				t.Fatalf("refusal = %+v", refusal)
			}
			if gh.mergeCount() != 0 {
				t.Fatal("nothing may be merged")
			}
		})
	}
}

func TestWorkMergeReadsTheOutcomeWhenGitHubDoesNotConfirm(t *testing.T) {
	cases := []struct {
		name     string
		onMerge  func(f *fakeWorkGitHub, body map[string]any) (int, string)
		status   int
		code     string
		complete bool
	}{
		{"merged but the answer was lost", func(f *fakeWorkGitHub, _ map[string]any) (int, string) {
			f.markMerged()
			return http.StatusBadGateway, ""
		}, http.StatusOK, "", true},
		{"not merged", func(*fakeWorkGitHub, map[string]any) (int, string) {
			return http.StatusBadGateway, ""
		}, http.StatusBadGateway, "github_unavailable", false},
		{"refused by a rule", func(*fakeWorkGitHub, map[string]any) (int, string) {
			return http.StatusMethodNotAllowed, "At least 1 approving review is required"
		}, http.StatusConflict, "refused", false},
		{"pushed meanwhile", func(f *fakeWorkGitHub, _ map[string]any) (int, string) {
			f.pull["head"] = map[string]any{"ref": "b7", "sha": "head-2", "label": "acme:b7"}
			return http.StatusConflict, "Head branch was modified"
		}, http.StatusConflict, "changed", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newWorkFixture(t)
			prID, issueID := f.pullRequest(7, "open", nil)
			f.connect().onMerge = tc.onMerge
			var reply struct {
				Code string `json:"code"`
			}
			f.merge(f.owner, prID, confirmedMerge()).Want(tc.status).JSON(&reply)
			if reply.Code != tc.code {
				t.Fatalf("code = %q, want %q", reply.Code, tc.code)
			}
			if got := issueStatusForTest(t, issueID) == "done"; got != tc.complete {
				t.Fatalf("issue done = %v, want %v", got, tc.complete)
			}
		})
	}
}

func TestWorkMergeAsksWhoMayMerge(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.pullRequest(7, "open", nil)
	gh := f.connect()
	gh.permissions["reader"] = map[string]any{"permission": "read", "user": map[string]any{"id": 501}}
	gh.permissions["writer"] = map[string]any{"permission": "write", "user": map[string]any{"id": 502}}

	account := func(id int, login string) testutil.Cols {
		return testutil.Cols{"github_user_id": id, "github_login": login}
	}
	for _, tc := range []struct{ name, user, want string }{
		{"admin", f.user("Admin", "admin"), ""},
		{"member without GitHub", f.user("Plain", "member"), "connect_github"},
		{"member who may only read", f.user("Reader", "member", account(501, "reader")), "no_repo_access"},
		{"member whose login now belongs to someone else", f.user("Renamed", "member", account(999, "writer")), "no_repo_access"},
		{"member who is no collaborator", f.user("Stranger", "member", account(503, "stranger")), "no_repo_access"},
		{"member who may write", f.user("Writer", "member", account(502, "writer")), ""},
	} {
		codes := blockerCodes(f.preview(tc.user, prID))
		if tc.want == "" && len(codes) != 0 || tc.want != "" && !slices.Equal(codes, []string{tc.want}) {
			t.Errorf("%s: blockers = %v, want %q", tc.name, codes, tc.want)
		}
		if tc.want != "" {
			f.merge(tc.user, prID, confirmedMerge()).Want(http.StatusConflict)
		}
	}
	f.merge(f.user("Guest", "guest"), prID, confirmedMerge()).Want(http.StatusForbidden)

	// Not an agent, whatever its owner may do.
	agent := withURLParam(f.request(f.owner, "POST", "/api/work/pull-requests/"+prID+"/merge", confirmedMerge()), "prId", prID)
	agent.Header.Set("X-Actor-Source", "task_token")
	testutil.Call(t, RequireHumanActor(http.HandlerFunc(testHandler.MergeWorkPullRequest)).ServeHTTP, agent).Want(http.StatusForbidden)
	if gh.mergeCount() != 0 {
		t.Fatalf("merges = %d, want 0", gh.mergeCount())
	}
}

func TestWorkMergeStaysInsideWorkspaceAndProject(t *testing.T) {
	f := newWorkFixture(t)
	prID, issueID := f.pullRequest(7, "open", nil)
	gh := f.connect()

	other := newWorkFixture(t)
	other.merge(other.owner, prID, confirmedMerge()).Want(http.StatusNotFound)
	// Naming the other workspace does not help someone who is not in it.
	f.merge(other.owner, prID, confirmedMerge()).Want(http.StatusNotFound)

	private := dbfx.Project(t, "Private", testutil.Cols{"workspace_id": f.workspaceID, "visibility": "private"})
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, private, issueID)
	f.merge(f.user("Outside the project", "member"), prID, confirmedMerge()).Want(http.StatusNotFound)
	if gh.mergeCount() != 0 {
		t.Fatalf("merges = %d, want 0", gh.mergeCount())
	}
}

func TestWorkMergeWithoutGitHubSaysSo(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.pullRequest(7, "open", nil)
	prev := testHandler.PRRefresh
	testHandler.PRRefresh = nil
	t.Cleanup(func() { testHandler.PRRefresh = prev })
	if codes := blockerCodes(f.preview(f.owner, prID)); !slices.Equal(codes, []string{"app_missing"}) {
		t.Fatalf("blockers = %v, want app_missing", codes)
	}
}

func (f *workFixture) releases(userID string) WorkReleasesResponse {
	f.t.Helper()
	return testutil.Decode[WorkReleasesResponse](f.t, testHandler.ListWorkReleases, f.request(userID, "GET", "/api/work/releases", nil), http.StatusOK)
}

func (f *workFixture) release(userID, name string, prIDs ...string) *testutil.Response {
	f.t.Helper()
	return testutil.Call(f.t, testHandler.CreateWorkRelease, f.request(userID, "POST", "/api/work/releases", map[string]any{
		"name": name, "pull_request_ids": prIDs,
	}))
}

func releaseNumbers(c workReleaseContents) []int32 {
	out := []int32{}
	for _, item := range c.Items {
		out = append(out, item.Number)
	}
	return out
}

func TestWorkReleaseCollectsAndReleasesMergedWork(t *testing.T) {
	f := newWorkFixture(t)
	ago := func(d time.Duration) time.Time { return time.Now().Add(-d) }
	first, _ := f.pullRequest(1, "merged", ago(3*time.Hour))
	second, issueID := f.pullRequest(2, "merged", ago(2*time.Hour))
	f.pullRequest(3, "open", nil, testutil.Cols{"branch": "stack"})
	f.pullRequest(4, "merged", ago(time.Hour), testutil.Cols{"base_ref": "stack"})
	f.pullRequest(5, "merged", ago(30*24*time.Hour))

	before := f.releases(f.owner)
	if len(before.Releases) != 0 || !before.CanRelease || before.Next.SuggestedName != "1.0" {
		t.Fatalf("before = %+v", before)
	}
	// Not the open one, not the one merged into it, not the old one.
	if got := releaseNumbers(before.Next.workReleaseContents); !slices.Equal(got, []int32{2, 1}) {
		t.Fatalf("next = %v, want [2 1]", got)
	}

	// Released is what the person saw; work merged since waits.
	f.release(f.owner, " 1.0 ", first).Want(http.StatusCreated)
	after := f.releases(f.owner)
	if len(after.Releases) != 1 || after.Releases[0].Name != "1.0" || after.Releases[0].ReleasedByName != "Work Owner" {
		t.Fatalf("releases = %+v", after.Releases)
	}
	if got := releaseNumbers(after.Releases[0].workReleaseContents); !slices.Equal(got, []int32{1}) {
		t.Fatalf("released = %v, want [1]", got)
	}
	if got := releaseNumbers(after.Next.workReleaseContents); !slices.Equal(got, []int32{2}) || after.Next.SuggestedName != "1.1" {
		t.Fatalf("next = %v %q, want [2] 1.1", got, after.Next.SuggestedName)
	}

	var refusal struct {
		Code string `json:"code"`
	}
	f.release(f.owner, "1.0", second).Want(http.StatusConflict).JSON(&refusal)
	if refusal.Code != "name_taken" {
		t.Fatalf("code = %q, want name_taken", refusal.Code)
	}
	f.release(f.owner, "1.1", first, second).Want(http.StatusConflict).JSON(&refusal)
	if refusal.Code != "changed" {
		t.Fatalf("code = %q, want changed", refusal.Code)
	}
	if n := len(f.releases(f.owner).Releases); n != 1 {
		t.Fatalf("a refused release was kept: %d releases", n)
	}
	f.release(f.owner, "1.1").Want(http.StatusBadRequest)
	f.release(f.owner, " ", second).Want(http.StatusBadRequest)

	// A released pull request stays in its release after its issue is gone.
	f.release(f.owner, "1.1", second).Want(http.StatusCreated)
	dbfx.Exec(t, `DELETE FROM issue_pull_request WHERE issue_id = $1`, issueID)
	if got := f.releases(f.owner).Releases[0]; got.Name != "1.1" || len(got.Items) != 1 || len(got.Items[0].Issues) != 0 {
		t.Fatalf("release without its issue = %+v", got)
	}
}

// Two people release the same work at once: one release holds it.
func TestWorkReleaseConcurrentClicksReleaseOnce(t *testing.T) {
	f := newWorkFixture(t)
	prID, _ := f.pullRequest(1, "merged", time.Now().Add(-time.Hour))
	codes := make([]int, 4)
	var wg sync.WaitGroup
	for i := range codes {
		wg.Go(func() {
			rec := httptest.NewRecorder()
			testHandler.CreateWorkRelease(rec, f.request(f.owner, "POST", "/api/work/releases", map[string]any{
				"name": fmt.Sprintf("1.%d", i), "pull_request_ids": []string{prID},
			}))
			codes[i] = rec.Code
		})
	}
	wg.Wait()
	slices.Sort(codes)
	if !slices.Equal(codes, []int{201, 409, 409, 409}) {
		t.Fatalf("codes = %v, want one 201", codes)
	}
	if n := len(f.releases(f.owner).Releases); n != 1 {
		t.Fatalf("releases = %d, want 1", n)
	}
}

func TestWorkReleasePermissions(t *testing.T) {
	f := newWorkFixture(t)
	prID, issueID := f.pullRequest(1, "merged", time.Now().Add(-time.Hour))
	member := f.user("Member", "member")
	if f.releases(member).CanRelease {
		t.Fatal("a member must not be offered the release")
	}
	f.release(member, "1.0", prID).Want(http.StatusForbidden)
	testutil.Call(t, testHandler.ListWorkReleases, f.request(f.user("Guest", "guest"), "GET", "/api/work/releases", nil)).Want(http.StatusForbidden)

	other := newWorkFixture(t)
	other.release(other.owner, "1.0", prID).Want(http.StatusConflict)
	testutil.Call(t, testHandler.ListWorkReleases, f.request(other.owner, "GET", "/api/work/releases", nil)).Want(http.StatusNotFound)
	if got := other.releases(other.owner); len(got.Next.Items) != 0 || got.Next.HiddenCount != 0 {
		t.Fatalf("another workspace sees %+v", got.Next)
	}

	// Work of a private project is counted for someone outside it, not shown.
	private := dbfx.Project(t, "Private", testutil.Cols{"workspace_id": f.workspaceID, "visibility": "private"})
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, private, issueID)
	if next := f.releases(member).Next; len(next.Items) != 0 || next.HiddenCount != 1 {
		t.Fatalf("next for an outsider = %+v", next)
	}
}

func TestNextWorkReleaseName(t *testing.T) {
	for name, want := range map[string]string{
		"1.0": "1.1", "1.9": "1.10", "v2": "v3", "2026-12 (4)": "2026-12 (5)", "Spring": "", "9999999999999999999999": "",
	} {
		if got := nextWorkReleaseName(name); got != want {
			t.Errorf("nextWorkReleaseName(%q) = %q, want %q", name, got, want)
		}
	}
}
