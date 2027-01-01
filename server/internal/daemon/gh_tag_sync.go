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
)

// versionTagRe is what counts as a release: "v1.4", "0.1.4.2.2", "2.0-rc.1".
var versionTagRe = regexp.MustCompile(`^[vV]?\d+(\.\d+)+([-+.][0-9A-Za-z.+-]+)?$`)

const ghTagsQuery = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){refs(refPrefix:"refs/tags/",first:50,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){nodes{name target{oid ... on Commit{committedDate} ... on Tag{tagger{date} target{oid ... on Commit{committedDate}}}}}}}}`

const ghTagCompareQuery = `query($owner:String!,$name:String!,$from:String!,$to:String!,$after:String){repository(owner:$owner,name:$name){ref(qualifiedName:$from){compare(headRef:$to){status aheadBy commits(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{oid associatedPullRequests(first:5){nodes{number state mergeCommit{oid} repository{nameWithOwner}}}}}}}}}`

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
			numbers, known, err := mergedBetweenTags(ctx, query, vars, tag.Previous, tag.Name)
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

// mergedBetweenTags lists the pull requests whose merge is among the commits
// one tag has on top of another. known is false when the tags are not in line,
// or are too far apart to look through.
func mergedBetweenTags(ctx context.Context, query ghQueryFunc, repo map[string]string, from, to string) (numbers []int32, known bool, err error) {
	type pull struct {
		Number      int32  `json:"number"`
		State       string `json:"state"`
		MergeCommit *struct {
			OID string `json:"oid"`
		} `json:"mergeCommit"`
		Repository struct {
			NameWithOwner string `json:"nameWithOwner"`
		} `json:"repository"`
	}
	commits := map[string]bool{}
	var pulls []pull
	vars := map[string]string{"owner": repo["owner"], "name": repo["name"], "from": "refs/tags/" + from, "to": "refs/tags/" + to}
	for {
		var page struct {
			Repository *struct {
				Ref *struct {
					Compare *struct {
						Status  string `json:"status"`
						AheadBy int    `json:"aheadBy"`
						Commits struct {
							PageInfo struct {
								HasNextPage bool   `json:"hasNextPage"`
								EndCursor   string `json:"endCursor"`
							} `json:"pageInfo"`
							Nodes []struct {
								OID                    string `json:"oid"`
								AssociatedPullRequests struct {
									Nodes []pull `json:"nodes"`
								} `json:"associatedPullRequests"`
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
			commits[commit.OID] = true
			pulls = append(pulls, commit.AssociatedPullRequests.Nodes...)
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
	name := repo["owner"] + "/" + repo["name"]
	for _, pr := range pulls {
		// A commit is also associated with pull requests it only passed through,
		// and with those of a fork.
		if pr.State == "MERGED" && pr.MergeCommit != nil && commits[pr.MergeCommit.OID] && strings.EqualFold(pr.Repository.NameWithOwner, name) {
			numbers = append(numbers, pr.Number)
		}
	}
	slices.Sort(numbers)
	return slices.Compact(numbers), true, nil
}
