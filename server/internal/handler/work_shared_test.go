package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

// serveShared answers the calls that combining, updating and splitting make.
// The caller holds the lock.
func (f *fakeWorkGitHub) serveShared(reply func(int, any), r *http.Request, path string) bool {
	if f.more == nil {
		return false
	}
	var body map[string]any
	if r.Method != http.MethodGet {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	text := func(key string) string { value, _ := body[key].(string); return value }
	number := func(rest string) (map[string]any, bool) {
		n, _ := strconv.Atoi(strings.TrimPrefix(rest, "/pulls/"))
		pull, ok := f.more[n]
		return pull, ok
	}
	switch {
	case path == "/git/ref/heads/main":
		reply(http.StatusOK, map[string]any{"object": map[string]any{"sha": "main-tip"}})
	case path == "/git/refs" && r.Method == http.MethodPost:
		f.branches[strings.TrimPrefix(text("ref"), "refs/heads/")] = []string{}
		reply(http.StatusCreated, map[string]any{})
	case strings.HasPrefix(path, "/git/refs/heads/") && r.Method == http.MethodDelete:
		delete(f.branches, strings.TrimPrefix(path, "/git/refs/heads/"))
		reply(http.StatusNoContent, nil)
	case path == "/merges":
		branch, head := text("base"), text("head")
		if f.conflicts[head] {
			reply(http.StatusConflict, map[string]any{"message": "Merge conflict"})
			return true
		}
		f.branches[branch] = append(f.branches[branch], head)
		for _, pull := range f.more {
			if own := pull["head"].(map[string]any); own["ref"] == branch {
				own["sha"] = fmt.Sprintf("%s-%d", branch, len(f.branches[branch]))
			}
		}
		reply(http.StatusCreated, map[string]any{"sha": "merge"})
	case path == "/pulls" && r.Method == http.MethodPost:
		status, message := http.StatusCreated, ""
		if f.onOpen != nil {
			status, message = f.onOpen()
		}
		if status >= 400 && status < 500 {
			reply(status, map[string]any{"message": message})
			return true
		}
		n := 100 + len(f.more)
		pull := fakePull(n, text("head"), fmt.Sprintf("%s-%d", text("head"), len(f.branches[text("head")])))
		pull["title"], pull["body"] = text("title"), text("body")
		f.more[n] = pull
		reply(status, pull)
	case path == "/pulls":
		found := []map[string]any{}
		for _, pull := range f.more {
			if pull["state"] == "open" && r.URL.Query().Get("head") == "acme:"+pull["head"].(map[string]any)["ref"].(string) {
				found = append(found, pull)
			}
		}
		reply(http.StatusOK, found)
	case strings.HasPrefix(path, "/pulls/") && strings.HasSuffix(path, "/reviews"):
		pull, ok := number(strings.TrimSuffix(path, "/reviews"))
		if !ok {
			return false
		}
		reviews, _ := pull["reviews"].([]map[string]any)
		reply(http.StatusOK, append([]map[string]any{}, reviews...))
	case strings.HasPrefix(path, "/pulls/") && strings.HasSuffix(path, "/merge"):
		pull, ok := number(strings.TrimSuffix(path, "/merge"))
		if !ok {
			return false
		}
		f.merges = append(f.merges, body)
		pull["state"], pull["merged"], pull["merged_at"] = "closed", true, "2026-12-20T11:00:00Z"
		reply(http.StatusOK, map[string]any{"merged": true})
	case strings.HasPrefix(path, "/pulls/"):
		pull, ok := number(path)
		if !ok {
			return false
		}
		if r.Method == http.MethodPatch {
			pull["state"], pull["updated_at"] = text("state"), "2026-12-20T12:00:00Z"
		}
		reply(http.StatusOK, pull)
	default:
		return false
	}
	return true
}

func fakePull(number int, branch, sha string) map[string]any {
	return map[string]any{
		"number": number, "title": fmt.Sprintf("Change %d", number), "state": "open", "draft": false, "merged": false,
		"html_url": fmt.Sprintf("https://github.com/acme/app/pull/%d", number), "mergeable": true, "mergeable_state": "clean",
		"created_at": "2026-12-20T10:00:00Z", "updated_at": "2026-12-20T10:30:00Z",
		"head": map[string]any{"ref": branch, "sha": sha, "label": "acme:" + branch, "repo": map[string]any{"full_name": "acme/app"}},
		"base": map[string]any{"ref": "main"},
		"user": map[string]any{"login": "builder"},
	}
}

// sharedFixture has three open pull requests, #11 to #13, each on its own issue.
func sharedFixture(t *testing.T) (*workFixture, []string) {
	f := newWorkFixture(t)
	github := f.connect()
	github.checks = []map[string]any{}
	github.more, github.branches, github.conflicts = map[int]map[string]any{}, map[string][]string{}, map[string]bool{}
	ids := []string{}
	for n := 11; n <= 13; n++ {
		sha := fmt.Sprintf("sha-%d", n)
		github.more[n] = fakePull(n, fmt.Sprintf("b%d", n), sha)
		id, _ := f.pullRequest(n, "open", nil, testutil.Cols{"head_sha": sha, "base_ref": "main"})
		ids = append(ids, id)
	}
	return f, ids
}

func (f *workFixture) combine(userID string, prIDs ...string) *testutil.Response {
	f.t.Helper()
	return testutil.Call(f.t, testHandler.CreateWorkShared, f.request(userID, "POST", "/api/work/shared", map[string]any{"pull_request_ids": prIDs}))
}

func (f *workFixture) shared(userID string) []WorkShared {
	f.t.Helper()
	return testutil.Decode[struct {
		Shared []WorkShared `json:"shared"`
	}](f.t, testHandler.ListWorkShared, f.request(userID, "GET", "/api/work/shared", nil), http.StatusOK).Shared
}

func (f *workFixture) onShared(userID, action, id string) *testutil.Response {
	f.t.Helper()
	handle := testHandler.SplitWorkShared
	if action == "update" {
		handle = testHandler.UpdateWorkShared
	}
	return testutil.Call(f.t, handle, withURLParam(f.request(userID, "POST", "/api/work/shared/"+id+"/"+action, nil), "sharedId", id))
}

func wantRefusal(t *testing.T, res *testutil.Response, code string, details ...string) {
	t.Helper()
	var got workSharedRefusal
	_ = json.Unmarshal(res.Body.Bytes(), &got)
	if res.Code != http.StatusConflict || got.Code != code || !slices.Equal(got.Details, append([]string{}, details...)) {
		t.Fatalf("status %d, refusal %+v; want 409 %s %v", res.Code, got, code, details)
	}
}

func TestWorkSharedCombinesSplitsAndCombinesAgain(t *testing.T) {
	f, prs := sharedFixture(t)
	if res := f.combine(f.owner, prs[1], prs[0], prs[1]); res.Code != http.StatusCreated {
		t.Fatalf("combine: %d %s", res.Code, res.Body)
	}
	list := f.shared(f.owner)
	if len(list) != 1 || list[0].PullRequest.State != "open" || list[0].Base != "main" || len(list[0].Sources) != 2 {
		t.Fatalf("shared after combining: %+v", list)
	}
	first := list[0]
	if got := first.Sources[0]; got.Number != 11 || got.Outdated || len(got.IssueIDs) != 1 {
		t.Fatalf("first source: %+v", got)
	}
	branch := *first.PullRequest.Branch
	if got := f.github.branches[branch]; !slices.Equal(got, []string{"sha-11", "sha-12"}) {
		t.Fatalf("branch holds %v", got)
	}

	// A shared pull request can go into another one, and only once.
	if res := f.combine(f.owner, first.PullRequest.ID, prs[2]); res.Code != http.StatusCreated {
		t.Fatalf("combine deeper: %d %s", res.Code, res.Body)
	}
	wantRefusal(t, f.combine(f.owner, prs[0], prs[2]), "in_shared", "#11", "#13")
	outer := f.shared(f.owner)[1]
	if outer.ID == first.ID {
		outer = f.shared(f.owner)[0]
	}
	if p := f.preview(f.owner, outer.PullRequest.ID); len(p.Issues) != 3 || len(p.Blockers) != 0 || !slices.Equal(p.Methods, []string{"merge"}) {
		t.Fatalf("outer preview: %+v", p)
	}
	if codes := blockerCodes(f.preview(f.owner, prs[0])); !slices.Contains(codes, mergeBlockedInShared) {
		t.Fatalf("a source can be merged past its shared pull request: %v", codes)
	}

	// Taken apart from the outside in. Branches and sources stay.
	wantRefusal(t, f.onShared(f.owner, "split", first.ID), "in_shared", fmt.Sprintf("#%d", outer.PullRequest.Number))
	for _, id := range []string{outer.ID, first.ID} {
		if res := f.onShared(f.owner, "split", id); res.Code != http.StatusNoContent {
			t.Fatalf("split: %d %s", res.Code, res.Body)
		}
	}
	if list := f.shared(f.owner); len(list) != 0 {
		t.Fatalf("shared after splitting: %+v", list)
	}
	if _, kept := f.github.branches[branch]; !kept {
		t.Fatal("splitting removed the branch")
	}
	for n := 11; n <= 13; n++ {
		if pull := f.github.more[n]; pull["state"] != "open" || pull["head"].(map[string]any)["sha"] != fmt.Sprintf("sha-%d", n) {
			t.Fatalf("splitting touched #%d: %v", n, pull)
		}
	}
	if res := f.onShared(f.owner, "split", first.ID); res.Code != http.StatusNotFound {
		t.Fatalf("second split: %d", res.Code)
	}
	if res := f.combine(f.owner, prs...); res.Code != http.StatusCreated {
		t.Fatalf("combine again: %d %s", res.Code, res.Body)
	}
}

func TestWorkSharedLeavesNothingBehindWhenItFails(t *testing.T) {
	f, prs := sharedFixture(t)
	clean := func(step string) {
		t.Helper()
		if len(f.github.branches) != 0 || len(f.github.more) != 3 || len(f.shared(f.owner)) != 0 {
			t.Fatalf("%s left something: branches %v, pulls %d", step, f.github.branches, len(f.github.more))
		}
	}
	f.github.conflicts["sha-12"] = true
	wantRefusal(t, f.combine(f.owner, prs[0], prs[1]), "conflict", "#12")
	clean("a conflict")
	f.github.conflicts = map[string]bool{}

	f.github.onOpen = func() (int, string) { return http.StatusUnprocessableEntity, "No commits between main and it" }
	wantRefusal(t, f.combine(f.owner, prs[0], prs[1]), "refused")
	clean("a refusal")

	// GitHub opened it, but its answer was lost.
	f.github.onOpen = func() (int, string) { return http.StatusBadGateway, "" }
	if res := f.combine(f.owner, prs[0], prs[1]); res.Code != http.StatusCreated {
		t.Fatalf("lost answer: %d %s", res.Code, res.Body)
	}
	if list := f.shared(f.owner); len(list) != 1 || len(list[0].Sources) != 2 {
		t.Fatalf("shared after a lost answer: %+v", list)
	}
}

func TestWorkSharedRefusesWhatCannotBeCombined(t *testing.T) {
	f, prs := sharedFixture(t)
	if res := f.combine(f.owner, prs[0], prs[0]); res.Code != http.StatusBadRequest {
		t.Fatalf("one pull request: %d", res.Code)
	}
	f.github.more[12]["draft"] = true
	wantRefusal(t, f.combine(f.owner, prs[0], prs[1]), "not_open", "#12")
	f.github.more[12]["draft"] = false
	f.github.more[12]["base"] = map[string]any{"ref": "stable"}
	wantRefusal(t, f.combine(f.owner, prs[0], prs[1]), "different_base")
	f.github.more[13]["head"].(map[string]any)["repo"] = map[string]any{"full_name": "stranger/app"}
	wantRefusal(t, f.combine(f.owner, prs[0], prs[2]), "fork", "#13")
	other, _ := f.pullRequest(14, "open", nil, testutil.Cols{"repo_name": "site"})
	wantRefusal(t, f.combine(f.owner, prs[0], other), "different_repository")
}

func TestWorkSharedConcurrentClicksCombineOnce(t *testing.T) {
	f, prs := sharedFixture(t)
	codes := make([]int, 4)
	var wg sync.WaitGroup
	for i := range codes {
		wg.Go(func() { codes[i] = f.combine(f.owner, prs[0], prs[1]).Code })
	}
	wg.Wait()
	slices.Sort(codes)
	if !slices.Equal(codes, []int{201, 409, 409, 409}) || len(f.shared(f.owner)) != 1 || len(f.github.branches) != 1 {
		t.Fatalf("codes %v, shared %d, branches %d", codes, len(f.shared(f.owner)), len(f.github.branches))
	}
}

func TestWorkSharedMergeWaitsForItsSources(t *testing.T) {
	f, prs := sharedFixture(t)
	f.combine(f.owner, prs[0], prs[1])
	shared := f.shared(f.owner)[0]
	id := shared.PullRequest.ID

	f.github.more[11]["head"].(map[string]any)["sha"] = "sha-11b"
	f.github.more[12]["reviews"] = []map[string]any{{"state": "CHANGES_REQUESTED", "user": map[string]any{"login": "rev"}}}
	if codes := blockerCodes(f.preview(f.owner, id)); !slices.Contains(codes, mergeBlockedOutdated) || !slices.Contains(codes, mergeBlockedChangesRequested) {
		t.Fatalf("blockers: %v", codes)
	}
	delete(f.github.more[12], "reviews")

	f.github.conflicts["sha-11b"] = true
	wantRefusal(t, f.onShared(f.owner, "update", shared.ID), "conflict", "#11")
	delete(f.github.conflicts, "sha-11b")
	if res := f.onShared(f.owner, "update", shared.ID); res.Code != http.StatusNoContent {
		t.Fatalf("update: %d %s", res.Code, res.Body)
	}
	if got := f.github.branches[*shared.PullRequest.Branch]; !slices.Contains(got, "sha-11b") {
		t.Fatalf("branch holds %v", got)
	}

	f.github.more[12]["state"] = "closed"
	if codes := blockerCodes(f.preview(f.owner, id)); !slices.Equal(codes, []string{mergeBlockedSourcesNotReady}) {
		t.Fatalf("blockers with a closed source: %v", codes)
	}
	f.github.more[12]["state"] = "open"

	f.github.repo["allow_merge_commit"] = false
	if codes := blockerCodes(f.preview(f.owner, id)); !slices.Equal(codes, []string{mergeBlockedMergeCommit}) {
		t.Fatalf("blockers without merge commits: %v", codes)
	}
	f.github.repo["allow_merge_commit"] = true

	p := f.preview(f.owner, id)
	res := f.merge(f.owner, id, map[string]any{"head_sha": p.PullRequest.HeadSHA, "base": "main", "method": "squash"})
	if res.Code != http.StatusOK || f.github.merges[0]["merge_method"] != "merge" {
		t.Fatalf("merge: %d %s, asked %v", res.Code, res.Body, f.github.merges)
	}
	wantRefusal(t, f.onShared(f.owner, "split", shared.ID), "merged", fmt.Sprintf("#%d", shared.PullRequest.Number))
}

func TestWorkSharedStaysInsideWorkspaceAndProject(t *testing.T) {
	f, prs := sharedFixture(t)
	other := newWorkFixture(t)
	if res := other.combine(other.owner, prs[0], prs[1]); res.Code != http.StatusNotFound {
		t.Fatalf("combine from another workspace: %d", res.Code)
	}
	member := f.user("Work Member", "member")
	wantRefusal(t, f.combine(member, prs[0], prs[1]), mergeBlockedNoGitHub)
	f.combine(f.owner, prs[0], prs[1])
	shared := f.shared(f.owner)[0]
	if len(other.shared(other.owner)) != 0 {
		t.Fatal("another workspace sees it")
	}
	for _, action := range []string{"split", "update"} {
		if res := other.onShared(other.owner, action, shared.ID); res.Code != http.StatusNotFound {
			t.Fatalf("%s from another workspace: %d", action, res.Code)
		}
	}
	guest := f.user("Work Guest", "guest")
	if res := testutil.Call(t, testHandler.ListWorkShared, f.request(guest, "GET", "/api/work/shared", nil)); res.Code != http.StatusForbidden {
		t.Fatalf("guest: %d", res.Code)
	}
}
