package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	ghTagFirstPoll    = time.Minute
	ghTagPollInterval = 15 * time.Minute
	ghTagQueryTimeout = 20 * time.Second
	// ghTagsKept is how many of the newest version tags are reported.
	ghTagsKept = 10
	// ghTagMaxCommits is how many commits between two tags are looked through.
	// What a longer stretch holds is reported as unknown.
	ghTagMaxCommits = 500
	// ghTagMaxPullPages is how many pages of 100 merged pull requests are read.
	// Contents that would take more are reported as unknown.
	ghTagMaxPullPages = 10
)

// ghTagContentsVersion tells the server how the contents of tags are read. The
// server takes only the current way for known and asks again for the others.
// Keep it equal to workTagContentsVersion in internal/handler.
const ghTagContentsVersion = 2

// versionTagRe is what counts as a release: "v1.4", "0.1.4.2.2", "2.0-rc.1".
var versionTagRe = regexp.MustCompile(`^[vV]?\d+(\.\d+)+([-+.][0-9A-Za-z.+-]+)?$`)

const ghTagsQuery = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){refs(refPrefix:"refs/tags/",first:50,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){nodes{name target{oid ... on Commit{committedDate} ... on Tag{tagger{date} target{oid ... on Commit{committedDate}}}}}}}}`

const ghTagCompareQuery = `query($owner:String!,$name:String!,$from:String!,$to:String!,$after:String){repository(owner:$owner,name:$name){ref(qualifiedName:$from){compare(headRef:$to){status aheadBy commits(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{oid committedDate}}}}}}`

const ghMergedPullsQuery = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:100,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{number updatedAt mergeCommit{oid}}}}}`

// ghQueryFunc runs one GraphQL query and decodes its data into out.
type ghQueryFunc func(ctx context.Context, query string, vars map[string]string, out any) error

// runGitHubTagSyncLoop keeps the version tags of repositories without a GitHub
// App current on the server, read with the host's own `gh`. It only reads from
// GitHub.
func (d *Daemon) runGitHubTagSyncLoop(ctx context.Context) {
	timer := time.NewTimer(ghTagFirstPoll)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			d.pollGitHubTagsOnce(ctx)
			timer.Reset(ghTagPollInterval)
		}
	}
}

func (d *Daemon) pollGitHubTagsOnce(ctx context.Context) {
	if d.client == nil {
		return
	}
	shimDir := ""
	if root := strings.TrimSpace(d.cfg.WorkspacesRoot); root != "" {
		shimDir = filepath.Join(root, ghShimDirName)
	}
	realGH := findRealGHPath(shimDir)
	if realGH == "" {
		return
	}
	d.mu.Lock()
	wsIDs := make([]string, 0, len(d.workspaces))
	for id := range d.workspaces {
		wsIDs = append(wsIDs, id)
	}
	d.mu.Unlock()
	for _, wsID := range wsIDs {
		if ctx.Err() != nil {
			return
		}
		if d.workspaceGitHubEnabled(wsID) {
			d.syncGitHubTags(ctx, wsID, ghGraphQL(realGH))
		}
	}
}

func (d *Daemon) syncGitHubTags(ctx context.Context, wsID string, query ghQueryFunc) {
	listCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	repos, err := d.client.ListDaemonGitHubTags(listCtx, wsID)
	cancel()
	if err != nil {
		d.logger.Debug("github tags: list failed", "workspace_id", wsID, "error", err)
		return
	}
	for _, repo := range repos {
		names, changed, err := readGitHubTags(ctx, query, repo)
		if err != nil {
			d.logger.Debug("github tags: read failed", "workspace_id", wsID, "error", err)
			continue
		}
		gone := slices.ContainsFunc(repo.Tags, func(tag GitHubTag) bool { return !slices.Contains(names, tag.Name) })
		if len(changed) == 0 && !gone {
			continue
		}
		syncCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		if err := d.client.SyncDaemonGitHubTags(syncCtx, wsID, repo.RepoOwner, repo.RepoName, names, changed); err != nil {
			d.logger.Debug("github tags: sync failed", "workspace_id", wsID, "error", err)
		}
		cancel()
	}
}

// ghGraphQL queries GitHub as whoever is signed in to gh on this computer.
func ghGraphQL(realGH string) ghQueryFunc {
	return func(ctx context.Context, query string, vars map[string]string, out any) error {
		cmdCtx, cancel := context.WithTimeout(ctx, ghTagQueryTimeout)
		defer cancel()
		args := []string{"api", "graphql", "--hostname", "github.com", "-f", "query=" + query}
		for name, value := range vars {
			args = append(args, "-f", name+"="+value)
		}
		raw, err := exec.CommandContext(cmdCtx, realGH, args...).Output()
		if err != nil {
			return err
		}
		return json.Unmarshal(raw, &struct {
			Data any `json:"data"`
		}{Data: out})
	}
}

// readGitHubTags returns the names of the newest version tags of a repository,
// and in full those the server does not have like that yet.
func readGitHubTags(ctx context.Context, query ghQueryFunc, repo GitHubTagRepo) (names []string, changed []GitHubTag, err error) {
	var found struct {
		Repository *struct {
			Refs struct {
				Nodes []struct {
					Name   string `json:"name"`
					Target struct {
						OID           string `json:"oid"`
						CommittedDate string `json:"committedDate"`
						Tagger        *struct {
							Date string `json:"date"`
						} `json:"tagger"`
						Target *struct {
							OID           string `json:"oid"`
							CommittedDate string `json:"committedDate"`
						} `json:"target"`
					} `json:"target"`
				} `json:"nodes"`
			} `json:"refs"`
		} `json:"repository"`
	}
	vars := map[string]string{"owner": repo.RepoOwner, "name": repo.RepoName}
	if err := query(ctx, ghTagsQuery, vars, &found); err != nil {
		return nil, nil, err
	}
	if found.Repository == nil {
		return nil, nil, errors.New("repository not found")
	}
	var tags []GitHubTag
	for _, node := range found.Repository.Refs.Nodes {
		tag := GitHubTag{Name: node.Name, CommitSHA: node.Target.OID, TaggedAt: node.Target.CommittedDate}
		if inner := node.Target.Target; inner != nil {
			tag.CommitSHA, tag.TaggedAt = inner.OID, inner.CommittedDate
			if node.Target.Tagger != nil && node.Target.Tagger.Date != "" {
				tag.TaggedAt = node.Target.Tagger.Date
			}
		}
		// Without a date it does not point at a commit.
		if versionTagRe.MatchString(tag.Name) && tag.TaggedAt != "" {
			tags = append(tags, tag)
		}
	}
	merged := &mergedPulls{query: query, repo: vars}
	// The one after the last is only there to compare with.
	for i := range min(len(tags), ghTagsKept) {
		tag := tags[i]
		names = append(names, tag.Name)
		if i+1 < len(tags) {
			tag.Previous = tags[i+1].Name
		}
		known := slices.IndexFunc(repo.Tags, func(old GitHubTag) bool { return old.Name == tag.Name })
		same := known >= 0 && repo.Tags[known].CommitSHA == tag.CommitSHA && repo.Tags[known].Previous == tag.Previous
		if same && (repo.Tags[known].ContentsKnown || tag.Previous == "") {
			continue
		}
		if tag.Previous != "" {
			numbers, known, err := mergedBetweenTags(ctx, query, vars, merged, tag.Previous, tag.Name)
			if err != nil {
				return nil, nil, err
			}
			tag.PullRequestNumbers, tag.ContentsKnown = numbers, known
		}
		if same && !tag.ContentsKnown {
			continue
		}
		changed = append(changed, tag)
	}
	return names, changed, nil
}

// mergedPulls reads the merged pull requests of a repository, the last updated
// first, and only as far back as they are needed. The pull requests GitHub
// associates with a commit will not do: for what went into a release branch
// they name only the one that merged that branch.
type mergedPulls struct {
	query ghQueryFunc
	repo  map[string]string
	pages int
	after string
	// back is how far the pages read so far reach; done is when there are no more.
	back time.Time
	done bool
	// numbers by the merge commit, which pull requests can share.
	numbers map[string][]int32
}

// reach reads until every pull request merged since then is known. It reports
// false when that is too far back.
func (m *mergedPulls) reach(ctx context.Context, since time.Time) (bool, error) {
	// A merged pull request was last updated when it was merged or later.
	for !m.done && (m.pages == 0 || !m.back.Before(since)) {
		if m.pages == ghTagMaxPullPages {
			return false, nil
		}
		var page struct {
			Repository *struct {
				PullRequests struct {
					PageInfo ghPageInfo `json:"pageInfo"`
					Nodes    []struct {
						Number      int32     `json:"number"`
						UpdatedAt   time.Time `json:"updatedAt"`
						MergeCommit *struct {
							OID string `json:"oid"`
						} `json:"mergeCommit"`
					} `json:"nodes"`
				} `json:"pullRequests"`
			} `json:"repository"`
		}
		vars := map[string]string{"owner": m.repo["owner"], "name": m.repo["name"]}
		if m.after != "" {
			vars["after"] = m.after
		}
		if err := m.query(ctx, ghMergedPullsQuery, vars, &page); err != nil {
			return false, err
		}
		if page.Repository == nil {
			return false, errors.New("repository not found")
		}
		if m.numbers == nil {
			m.numbers = map[string][]int32{}
		}
		for _, pr := range page.Repository.PullRequests.Nodes {
			m.back = pr.UpdatedAt
			if pr.MergeCommit != nil {
				m.numbers[pr.MergeCommit.OID] = append(m.numbers[pr.MergeCommit.OID], pr.Number)
			}
		}
		info := page.Repository.PullRequests.PageInfo
		if info.HasNextPage && (info.EndCursor == "" || info.EndCursor == m.after) {
			return false, errors.New("pull requests do not page on")
		}
		m.pages, m.after, m.done = m.pages+1, info.EndCursor, !info.HasNextPage
	}
	return true, nil
}

type ghPageInfo struct {
	HasNextPage bool   `json:"hasNextPage"`
	EndCursor   string `json:"endCursor"`
}

// mergedBetweenTags lists the pull requests whose merge is among the commits
// one tag has on top of another. known is false when the tags are not in line,
// or are too far apart to look through.
func mergedBetweenTags(ctx context.Context, query ghQueryFunc, repo map[string]string, merged *mergedPulls, from, to string) (numbers []int32, known bool, err error) {
	var commits []string
	var oldest time.Time
	vars := map[string]string{"owner": repo["owner"], "name": repo["name"], "from": "refs/tags/" + from, "to": "refs/tags/" + to}
	for {
		var page struct {
			Repository *struct {
				Ref *struct {
					Compare *struct {
						Status  string `json:"status"`
						AheadBy int    `json:"aheadBy"`
						Commits struct {
							PageInfo ghPageInfo `json:"pageInfo"`
							Nodes    []struct {
								OID           string    `json:"oid"`
								CommittedDate time.Time `json:"committedDate"`
							} `json:"nodes"`
						} `json:"commits"`
					} `json:"compare"`
				} `json:"ref"`
			} `json:"repository"`
		}
		if err := query(ctx, ghTagCompareQuery, vars, &page); err != nil {
			return nil, false, err
		}
		if page.Repository == nil || page.Repository.Ref == nil || page.Repository.Ref.Compare == nil {
			return nil, false, nil
		}
		compare := page.Repository.Ref.Compare
		if compare.Status == "IDENTICAL" {
			return nil, true, nil
		}
		if compare.Status != "AHEAD" || compare.AheadBy > ghTagMaxCommits {
			return nil, false, nil
		}
		for _, commit := range compare.Commits.Nodes {
			commits = append(commits, commit.OID)
			if oldest.IsZero() || commit.CommittedDate.Before(oldest) {
				oldest = commit.CommittedDate
			}
		}
		info := compare.Commits.PageInfo
		if !info.HasNextPage {
			break
		}
		if info.EndCursor == "" || info.EndCursor == vars["after"] {
			return nil, false, nil
		}
		vars["after"] = info.EndCursor
	}
	// None was merged before its merge commit was made. The hour is for a commit
	// made on a computer whose clock is ahead.
	if ok, err := merged.reach(ctx, oldest.Add(-time.Hour)); err != nil || !ok {
		return nil, false, err
	}
	for _, commit := range commits {
		numbers = append(numbers, merged.numbers[commit]...)
	}
	slices.Sort(numbers)
	return slices.Compact(numbers), true, nil
}
