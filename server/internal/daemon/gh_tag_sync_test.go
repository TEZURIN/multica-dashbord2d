package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// fakeTagGitHub answers the three queries of the tag sync from literal JSON.
type fakeTagGitHub struct {
	t        *testing.T
	tags     string
	compares map[string][]string // "from...to" -> pages
	asked    []string
	merged   []string // pages of merged pull requests
}

func (f *fakeTagGitHub) query(_ context.Context, query string, vars map[string]string, out any) error {
	if query == ghTagsQuery {
		return json.Unmarshal([]byte(`{"repository":{"refs":{"nodes":[`+f.tags+`]}}}`), out)
	}
	if query == ghMergedPullsQuery {
		if len(f.merged) == 0 {
			return errors.New("unexpected page of pull requests")
		}
		page := f.merged[0]
		f.merged = f.merged[1:]
		return json.Unmarshal([]byte(`{"repository":{"pullRequests":`+page+`}}`), out)
	}
	key := strings.TrimPrefix(vars["from"], "refs/tags/") + "..." + strings.TrimPrefix(vars["to"], "refs/tags/")
	f.asked = append(f.asked, key)
	pages := f.compares[key]
	if len(pages) == 0 {
		return errors.New("unexpected comparison " + key)
	}
	f.compares[key] = pages[1:]
	return json.Unmarshal([]byte(`{"repository":{"ref":{"compare":`+pages[0]+`}}}`), out)
}

func lightTag(name, oid, date string) string {
	return `{"name":"` + name + `","target":{"oid":"` + oid + `","committedDate":"` + date + `"}}`
}

// between is a comparison that holds these commits, each made on a day of
// December: "c6@21".
func between(commits ...string) string {
	nodes := make([]string, len(commits))
	for i, commit := range commits {
		oid, day, _ := strings.Cut(commit, "@")
		nodes[i] = `{"oid":"` + oid + `","committedDate":"2026-12-` + day + `T10:00:00Z"}`
	}
	return `{"status":"AHEAD","aheadBy":` + strconv.Itoa(len(commits)) + `,"commits":{"pageInfo":{"hasNextPage":false},"nodes":[` + strings.Join(nodes, ",") + `]}}`
}

// mergedPage is a page of pull requests merged the same way: "12:c9@21".
func mergedPage(next string, pulls ...string) string {
	nodes := make([]string, len(pulls))
	for i, pull := range pulls {
		number, rest, _ := strings.Cut(pull, ":")
		oid, day, _ := strings.Cut(rest, "@")
		nodes[i] = `{"number":` + number + `,"updatedAt":"2026-12-` + day + `T10:00:05Z","mergeCommit":{"oid":"` + oid + `"}}`
	}
	return `{"pageInfo":{"hasNextPage":` + strconv.FormatBool(next != "") + `,"endCursor":"` + next + `"},"nodes":[` + strings.Join(nodes, ",") + `]}`
}

// Two pull requests went into a release branch, and a third brought that branch
// into main. GitHub associates all its commits with the third only, and calls
// the others merged as of then.
func TestReadGitHubTagsFindsWhatCameThroughAReleaseBranch(t *testing.T) {
	gh := &fakeTagGitHub{
		t:    t,
		tags: lightTag("v1.2", "release", "2026-12-21T10:00:00Z") + "," + lightTag("v1.1", "before", "2026-12-20T10:00:00Z") + "," + lightTag("v1.0", "first", "2026-12-10T10:00:00Z"),
		compares: map[string][]string{
			"v1.1...v1.2": {between("work@19", "merge-42@20", "merge-43@20", "bump@21", "release@21")},
			"v1.0...v1.1": {between("before@18")},
		},
		merged: []string{
			mergedPage("p2", "50:later@22", "43:merge-43@21", "42:merge-42@21", "45:release@21", "40:elsewhere@18"),
			// Read only because the next tag goes further back.
			mergedPage("p3", "41:before@18", "7:old@11"),
		},
	}
	_, changed, err := readGitHubTags(t.Context(), gh.query, GitHubTagRepo{RepoOwner: "acme", RepoName: "app"})
	if err != nil {
		t.Fatal(err)
	}
	if got := changed[0]; !got.ContentsKnown || !reflect.DeepEqual(got.PullRequestNumbers, []int32{42, 43, 45}) {
		t.Errorf("v1.2 = %+v, want 42, 43 and 45", got)
	}
	if got := changed[1]; !got.ContentsKnown || !reflect.DeepEqual(got.PullRequestNumbers, []int32{41}) {
		t.Errorf("v1.1 = %+v, want 41", got)
	}
	if len(gh.merged) != 0 {
		t.Errorf("%d pages were not needed", len(gh.merged))
	}
}

func TestReadGitHubTagsSaysWhenPullRequestsAreTooFarBack(t *testing.T) {
	gh := &fakeTagGitHub{
		t:        t,
		tags:     lightTag("v1.1", "c2", "2026-12-20T10:00:00Z") + "," + lightTag("v1.0", "c1", "2026-12-10T10:00:00Z"),
		compares: map[string][]string{"v1.0...v1.1": {between("c2@12")}},
	}
	for page := range ghTagMaxPullPages {
		gh.merged = append(gh.merged, mergedPage("p"+strconv.Itoa(page+2), "9:c2@20"))
	}
	_, changed, err := readGitHubTags(t.Context(), gh.query, GitHubTagRepo{RepoOwner: "acme", RepoName: "app"})
	if err != nil || len(changed) != 2 || changed[0].ContentsKnown || changed[0].PullRequestNumbers != nil {
		t.Fatalf("changed = %+v, err = %v; want unknown contents", changed, err)
	}
}

func TestReadGitHubTagsFindsWhatWasMergedBetweenThem(t *testing.T) {
	gh := &fakeTagGitHub{
		t: t,
		tags: strings.Join([]string{
			lightTag("nightly", "x", "2026-12-22T10:00:00Z"),
			`{"name":"v0.1.4.2.2","target":{"oid":"tag-object","tagger":{"date":"2026-12-21T12:00:00Z"},"target":{"oid":"c9","committedDate":"2026-12-21T10:00:00Z"}}}`,
			lightTag("v0.1.4.2.1", "c5", "2026-12-20T10:00:00Z"),
			lightTag("v0.1.4", "c1", "2026-12-10T10:00:00Z"),
		}, ","),
		compares: map[string][]string{
			"v0.1.4.2.1...v0.1.4.2.2": {
				`{"status":"AHEAD","aheadBy":3,"commits":{"pageInfo":{"hasNextPage":true,"endCursor":"p2"},"nodes":[
					{"oid":"c6","committedDate":"2026-12-21T09:00:00Z"}]}}`,
				between("c8@21", "c9@21"),
			},
			"v0.1.4...v0.1.4.2.1": {`{"status":"DIVERGED","aheadBy":2,"commits":{"pageInfo":{"hasNextPage":false},"nodes":[]}}`},
		},
		merged: []string{mergedPage("", "12:c9@21", "11:c8@21", "7:elsewhere@21")},
	}
	names, changed, err := readGitHubTags(t.Context(), gh.query, GitHubTagRepo{RepoOwner: "acme", RepoName: "app"})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"v0.1.4.2.2", "v0.1.4.2.1", "v0.1.4"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("names = %v, want %v", names, want)
	}
	want := []GitHubTag{
		{Name: "v0.1.4.2.2", CommitSHA: "c9", TaggedAt: "2026-12-21T12:00:00Z", Previous: "v0.1.4.2.1", ContentsKnown: true, PullRequestNumbers: []int32{11, 12}},
		// The two went different ways: unknown, not empty.
		{Name: "v0.1.4.2.1", CommitSHA: "c5", TaggedAt: "2026-12-20T10:00:00Z", Previous: "v0.1.4"},
		{Name: "v0.1.4", CommitSHA: "c1", TaggedAt: "2026-12-10T10:00:00Z"},
	}
	if !reflect.DeepEqual(changed, want) {
		t.Fatalf("changed = %+v, want %+v", changed, want)
	}
}

func TestReadGitHubTagsAsksOnlyAboutWhatChanged(t *testing.T) {
	gh := &fakeTagGitHub{
		t:    t,
		tags: lightTag("v1.2", "c3", "2026-12-21T10:00:00Z") + "," + lightTag("v1.1", "c2", "2026-12-20T10:00:00Z") + "," + lightTag("v1.0", "c1", "2026-12-10T10:00:00Z"),
		compares: map[string][]string{
			"v1.1...v1.2": {`{"status":"AHEAD","aheadBy":501,"commits":{"pageInfo":{"hasNextPage":true,"endCursor":"p2"},"nodes":[]}}`},
		},
	}
	names, changed, err := readGitHubTags(t.Context(), gh.query, GitHubTagRepo{RepoOwner: "acme", RepoName: "app", Tags: []GitHubTag{
		{Name: "v1.2", CommitSHA: "c3", Previous: "v1.1"},
		{Name: "v1.1", CommitSHA: "c2", Previous: "v1.0", ContentsKnown: true},
		{Name: "v1.0", CommitSHA: "c1"},
	}})
	if err != nil || len(names) != 3 {
		t.Fatalf("names = %v, err = %v", names, err)
	}
	// Still too far apart to look through, as the server already knows.
	if len(changed) != 0 || !reflect.DeepEqual(gh.asked, []string{"v1.1...v1.2"}) {
		t.Fatalf("changed = %+v, asked = %v", changed, gh.asked)
	}
}

func TestReadGitHubTagsReportsNothingWhenGitHubFails(t *testing.T) {
	gh := &fakeTagGitHub{t: t, tags: lightTag("v1.1", "c2", "2026-12-20T10:00:00Z") + "," + lightTag("v1.0", "c1", "2026-12-10T10:00:00Z")}
	names, changed, err := readGitHubTags(t.Context(), gh.query, GitHubTagRepo{RepoOwner: "acme", RepoName: "app"})
	if err == nil || names != nil || changed != nil {
		t.Fatalf("names = %v, changed = %v, err = %v; want only an error", names, changed, err)
	}
}

func TestVersionTags(t *testing.T) {
	for name, want := range map[string]bool{
		"v0.1.4.2.2": true, "1.0": true, "V2.0-rc.1": true, "v0.19.2-tree.3": true,
		"nightly": false, "v1": false, "cli-v1.2": false, "1.2 final": false, "": false,
	} {
		if got := versionTagRe.MatchString(name); got != want {
			t.Errorf("versionTagRe(%q) = %v, want %v", name, got, want)
		}
	}
}
