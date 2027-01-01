package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// fakeTagGitHub answers the two queries of the tag sync from literal JSON.
type fakeTagGitHub struct {
	t        *testing.T
	tags     string
	compares map[string][]string // "from...to" -> pages
	asked    []string
}

func (f *fakeTagGitHub) query(_ context.Context, query string, vars map[string]string, out any) error {
	if query == ghTagsQuery {
		return json.Unmarshal([]byte(`{"repository":{"refs":{"nodes":[`+f.tags+`]}}}`), out)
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
					{"oid":"c6","associatedPullRequests":{"nodes":[
						{"number":12,"state":"MERGED","mergeCommit":{"oid":"c9"},"repository":{"nameWithOwner":"Acme/app"}},
						{"number":99,"state":"OPEN","mergeCommit":null,"repository":{"nameWithOwner":"acme/app"}}]}}]}}`,
				`{"status":"AHEAD","aheadBy":3,"commits":{"pageInfo":{"hasNextPage":false},"nodes":[
					{"oid":"c8","associatedPullRequests":{"nodes":[
						{"number":11,"state":"MERGED","mergeCommit":{"oid":"c8"},"repository":{"nameWithOwner":"acme/app"}},
						{"number":7,"state":"MERGED","mergeCommit":{"oid":"elsewhere"},"repository":{"nameWithOwner":"acme/app"}},
						{"number":8,"state":"MERGED","mergeCommit":{"oid":"c8"},"repository":{"nameWithOwner":"fork/app"}}]}},
					{"oid":"c9","associatedPullRequests":{"nodes":[
						{"number":12,"state":"MERGED","mergeCommit":{"oid":"c9"},"repository":{"nameWithOwner":"acme/app"}}]}}]}}`,
			},
			"v0.1.4...v0.1.4.2.1": {`{"status":"DIVERGED","aheadBy":2,"commits":{"pageInfo":{"hasNextPage":false},"nodes":[]}}`},
		},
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
