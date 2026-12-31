package ghsnapshot

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// What a pull request changes, for finding open ones that touch the same place.

// Edit is a change in the old version of a file, as gaps between its lines:
// gap 0 is before line 1. Removing lines 4 to 6 is {3, 6}, adding after line 4
// is {4, 4}.
type Edit struct{ From, To int }

// Touches reports whether git would see two edits as one place. Without an
// unchanged line between them it cannot merge both.
func (e Edit) Touches(other Edit) bool {
	return e.From <= other.To && other.From <= e.To
}

type ChangedFile struct {
	// Path is the old one of a renamed file.
	Path  string
	Edits []Edit
	// LinesKnown is false for a binary file or a change too large to be shown.
	LinesKnown bool
}

type PRChanges struct {
	// MergeBase is the commit the edits count lines in, or "" when the App may
	// not read it.
	MergeBase string
	Files     []ChangedFile
	// Truncated: GitHub lists no more than maxChangedFiles.
	Truncated bool
}

const (
	maxChangedFiles   = 300
	changesPageSize   = 100
	maxChangesEntries = 2000
	failedReadPause   = 5 * time.Minute

	// ChangesTimeout bounds one look at GitHub for all open pull requests.
	ChangesTimeout = 20 * time.Second
)

type changedFileJSON struct {
	Filename         string `json:"filename"`
	PreviousFilename string `json:"previous_filename"`
	Status           string `json:"status"`
	Additions        int    `json:"additions"`
	Deletions        int    `json:"deletions"`
	Patch            string `json:"patch"`
}

// Changes reads what a pull request changes at one head. That never becomes
// outdated, so it is kept in memory; another instance or a restart asks again.
func (m *Manager) Changes(ctx context.Context, installationID int64, owner, repo, base string, number int32, head string) (*PRChanges, error) {
	key := strings.Join([]string{"changes", strconv.FormatInt(installationID, 10), owner, repo, base, strconv.Itoa(int(number)), head}, "\x00")
	value, err := m.remembered(ctx, installationID, key, func() (any, error) {
		return fetchChanges(ctx, m.client, installationID, owner, repo, base, number, head)
	})
	if err != nil {
		return nil, err
	}
	return value.(*PRChanges), nil
}

// OneHoldsOther reports whether one of two commits already contains the other,
// as in pull requests that build on each other.
func (m *Manager) OneHoldsOther(ctx context.Context, installationID int64, owner, repo, a, b string) (bool, error) {
	key := strings.Join([]string{"holds", strconv.FormatInt(installationID, 10), owner, repo, a, b}, "\x00")
	value, err := m.remembered(ctx, installationID, key, func() (any, error) {
		// The second page has no files, which are not needed here.
		data, err := m.client.restGet(ctx, installationID, comparePath(owner, repo, a, b)+"?per_page=1&page=2")
		if err != nil {
			return nil, err
		}
		var reply struct {
			Status string `json:"status"`
		}
		if json.Unmarshal(data, &reply) != nil || reply.Status == "" {
			return nil, errors.New("ghsnapshot: malformed comparison")
		}
		return reply.Status != "diverged", nil
	})
	if err != nil {
		return false, err
	}
	return value.(bool), nil
}

func (m *Manager) remembered(ctx context.Context, installationID int64, key string, fetch func() (any, error)) (any, error) {
	if !m.Enabled() {
		return nil, errors.New("ghsnapshot: client not configured")
	}
	m.mu.Lock()
	value, ok := m.changes[key]
	m.mu.Unlock()
	if failure, failed := value.(failedRead); failed {
		if m.now().Before(failure.until) {
			return nil, failure.err
		}
	} else if ok {
		return value, nil
	}
	if pause := m.rateLimitPause(installationID); pause > 0 {
		return nil, &RateLimitError{RetryAfter: pause}
	}
	value, err := fetch()
	if err != nil {
		var limited *RateLimitError
		if errors.As(err, &limited) {
			m.extendRateLimit(installationID, limited.RetryAfter)
		} else if ctx.Err() == nil {
			// The tree asks after every change, so do not repeat it each time.
			m.remember(key, failedRead{err: err, until: m.now().Add(failedReadPause)})
		}
		return nil, err
	}
	m.remember(key, value)
	return value, nil
}

type failedRead struct {
	err   error
	until time.Time
}

func (m *Manager) remember(key string, value any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.changes) >= maxChangesEntries {
		clear(m.changes)
	}
	m.changes[key] = value
}

func comparePath(owner, repo, base, head string) string {
	return "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/compare/" + url.PathEscape(base) + "..." + url.PathEscape(head)
}

func fetchChanges(ctx context.Context, c *Client, installationID int64, owner, repo, base string, number int32, head string) (*PRChanges, error) {
	data, err := c.restGet(ctx, installationID, comparePath(owner, repo, base, head)+"?per_page=1")
	if err == nil {
		var reply struct {
			MergeBase struct {
				SHA string `json:"sha"`
			} `json:"merge_base_commit"`
			Files []changedFileJSON `json:"files"`
		}
		if json.Unmarshal(data, &reply) != nil || reply.MergeBase.SHA == "" || reply.Files == nil {
			return nil, errors.New("ghsnapshot: malformed comparison")
		}
		return changesOf(reply.MergeBase.SHA, reply.Files), nil
	}
	var limited *RateLimitError
	if errors.As(err, &limited) || ctx.Err() != nil {
		return nil, err
	}
	// Comparing needs Contents access, which an App that only reads pull
	// requests does not have. Their list of files is enough to name the file.
	files := []changedFileJSON{}
	for page := 1; len(files) < maxChangedFiles; page++ {
		path := fmt.Sprintf("/repos/%s/%s/pulls/%d/files?per_page=%d&page=%d", url.PathEscape(owner), url.PathEscape(repo), number, changesPageSize, page)
		data, err := c.restGet(ctx, installationID, path)
		if err != nil {
			return nil, err
		}
		var list []changedFileJSON
		if json.Unmarshal(data, &list) != nil || list == nil {
			return nil, errors.New("ghsnapshot: malformed list of files")
		}
		files = append(files, list...)
		if len(list) < changesPageSize {
			break
		}
	}
	return changesOf("", files), nil
}

func changesOf(mergeBase string, files []changedFileJSON) *PRChanges {
	out := &PRChanges{MergeBase: mergeBase, Truncated: len(files) >= maxChangedFiles}
	for _, file := range files {
		changed := ChangedFile{Path: file.Filename}
		if file.PreviousFilename != "" {
			changed.Path = file.PreviousFilename
		}
		if file.Patch != "" {
			changed.Edits, changed.LinesKnown = parsePatch(file.Patch, file.Additions, file.Deletions)
		} else {
			// Only renamed. Any other change without a patch cannot be shown.
			changed.LinesKnown = file.Status == "renamed" && file.Additions+file.Deletions == 0
		}
		out.Files = append(out.Files, changed)
	}
	return out
}

// parsePatch reads the edits of a unified diff. It reports false when the
// patch is not whole.
func parsePatch(patch string, additions, deletions int) ([]Edit, bool) {
	var edits []Edit
	open, inHunk := false, false
	next := 0 // the old line that comes next
	for line := range strings.SplitSeq(patch, "\n") {
		if strings.HasPrefix(line, "@@ ") {
			var start, count int
			if _, err := fmt.Sscanf(line, "@@ -%d,%d ", &start, &count); err != nil {
				count = 1
				if _, err := fmt.Sscanf(line, "@@ -%d ", &start); err != nil {
					return nil, false
				}
			}
			if count == 0 {
				start++ // "-4,0" adds after line 4
			}
			next, open, inHunk = start, false, true
			continue
		}
		if !inHunk || line == "" {
			continue
		}
		switch line[0] {
		case '-', '+':
			if !open {
				edits = append(edits, Edit{From: next - 1, To: next - 1})
				open = true
			}
			if line[0] == '-' {
				edits[len(edits)-1].To = next
				next++
				deletions--
			} else {
				additions--
			}
		case '\\': // "No newline at end of file"
		default:
			open = false
			next++
		}
	}
	return edits, additions == 0 && deletions == 0
}
