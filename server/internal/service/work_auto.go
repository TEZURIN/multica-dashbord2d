package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// The limits that keep work without a person from running away.
const (
	// WorkAutoTasksAtOnce is how many issues of a workspace agents work on at
	// the same time.
	WorkAutoTasksAtOnce = 2
	// WorkAutoRunLimit counts every run on the issue since the switch, whoever
	// started it: the work, two rounds of fixes, and a review after each.
	WorkAutoRunLimit = 6
	// WorkAutoFixLimit is how often the findings go back to the developer.
	WorkAutoFixLimit = 2
)

const (
	// How long a rule may take to become a run before a person is asked.
	workAutoStartGrace = 5 * time.Minute
	// A pull request and its commits arrive a little after the run that pushed
	// them, so nothing is concluded from their absence before this.
	workAutoSyncGrace = 10 * time.Minute
	// How long a review waits for the checks of new commits to finish.
	workAutoChecksGrace = 30 * time.Minute
	// How long until a review that could not run the tests is asked for again.
	workAutoRetryUnchecked = 30 * time.Minute
	// How long until a merge GitHub did not take is tried again.
	workAutoRetryMerge = 5 * time.Minute
)

// What happens next with an issue. Clients show a step they do not know as
// work in progress.
const (
	WorkAutoDevelop = "develop"
	WorkAutoReview  = "review"
	WorkAutoFix     = "fix"
	// WorkAutoQueue waits for one of the WorkAutoTasksAtOnce places.
	WorkAutoQueue = "queue"
	// WorkAutoParts: its parts are what moves.
	WorkAutoParts = "parts"
	// WorkAutoBlocked waits for other issues, which finish when a person merges.
	WorkAutoBlocked = "blocked"
	WorkAutoChecks  = "checks"
	// WorkAutoTests waits to repeat a review that could not run the tests.
	WorkAutoTests = "tests"
	// WorkAutoReady waits for a person to merge.
	WorkAutoReady = "ready"
	// WorkAutoMerging: a person allowed it to merge by itself.
	WorkAutoMerging = "merge"
	WorkAutoDone    = "done"
	// WorkAutoPerson needs a person; the reason says why.
	WorkAutoPerson = "person"
)

type workAutoPR struct {
	ID     string
	Open   bool
	Merged bool
	Draft  bool
	// Shared: it is part of an open shared pull request, which a person made.
	Shared bool
	Head   string
	// Checks is "passed", "failed", "running", "none" or "unknown".
	Checks   string
	Conflict bool
	// Verdict is what the reviewer wrote down about Head: "merge", "unchecked",
	// "fix", or empty when nobody reviewed that commit.
	Verdict string
}

type workAutoRun struct {
	Agent     string
	Status    string
	CreatedAt time.Time
	EndedAt   time.Time
}

// workAutoFacts is everything the next step depends on.
type workAutoFacts struct {
	Now time.Time
	// What was written down before.
	Step      string
	Reason    string
	FixRounds int
	ActedKey  string
	ActedAt   time.Time
	Reviewer  string

	Parts     int
	OpenParts int
	// Held: a colleague or a squad has the issue.
	Held     bool
	Question bool
	Blocked  bool
	Active   bool
	// Runs since the switch, newest first.
	Runs         []workAutoRun
	PullRequests []workAutoPR
	// Room says whether another issue may be worked on now.
	Room bool
	// Merges and MergesWithoutChecks are what a person allowed.
	Merges              bool
	MergesWithoutChecks bool
	MergeTriedAt        time.Time
}

type workAutoStep struct {
	Step   string
	Reason string
	// Key names the run to start; nothing starts when it is empty.
	Key string
	// Merge names the pull request to merge, at the commit that was reviewed.
	Merge, Head string
}

// nextWorkAutoStep is the whole policy of work without a person. It merges only
// what a person allowed it to, and anything it does not expect goes to a person.
func nextWorkAutoStep(f workAutoFacts) workAutoStep {
	person := func(reason string) workAutoStep { return workAutoStep{Step: WorkAutoPerson, Reason: reason} }
	wait := func(step string) workAutoStep { return workAutoStep{Step: step} }

	switch {
	case f.Parts > 0 && f.OpenParts == 0:
		return person("parts_done")
	case f.Parts > 0:
		return wait(WorkAutoParts)
	case f.Active:
		if f.Step == WorkAutoReview || f.Step == WorkAutoFix {
			return wait(f.Step)
		}
		return wait(WorkAutoDevelop)
	case f.Question:
		return person("question")
	case f.Held:
		return person("held")
	}

	started := !f.ActedAt.IsZero()
	var last workAutoRun
	if len(f.Runs) > 0 {
		last = f.Runs[0]
	}
	if started && last.CreatedAt.Before(f.ActedAt) {
		// Asked for, and not a run yet.
		if f.Now.Sub(f.ActedAt) < workAutoStartGrace {
			return wait(f.Step)
		}
		return person("not_started")
	}
	switch last.Status {
	case "failed":
		return person("failed")
	case "cancelled":
		return person("stopped")
	}

	start := func(step, key string) workAutoStep {
		switch {
		case len(f.Runs) >= WorkAutoRunLimit:
			return person("runs")
		case !f.Room:
			return wait(WorkAutoQueue)
		}
		return workAutoStep{Step: step, Key: step + ":" + key}
	}
	settling := len(f.Runs) > 0 && f.Now.Sub(last.EndedAt) < workAutoSyncGrace

	var open []workAutoPR
	merged := false
	for _, pr := range f.PullRequests {
		if pr.Open {
			open = append(open, pr)
		}
		merged = merged || pr.Merged
	}
	if len(open) == 0 {
		switch {
		case merged:
			return wait(WorkAutoDone)
		case f.Blocked:
			return wait(WorkAutoBlocked)
		case f.Step == WorkAutoBlocked:
			// The last blocker just finished, which starts an assigned agent by
			// itself. Look again on the next pass rather than start a second one.
			return wait(WorkAutoQueue)
		case len(f.Runs) == 0:
			return start(WorkAutoDevelop, "")
		case settling:
			return wait(f.Step)
		}
		return person("no_pull_request")
	}

	heads := make([]string, 0, len(open))
	var fix, failed, running, noChecks, unreviewed, unchecked bool
	for _, pr := range open {
		switch {
		case pr.Shared:
			return person("shared")
		case pr.Draft:
			return person("draft")
		}
		heads = append(heads, pr.ID+"@"+pr.Head)
		fix = fix || pr.Verdict == "fix"
		unreviewed = unreviewed || pr.Verdict == ""
		unchecked = unchecked || pr.Verdict == "unchecked"
		failed = failed || pr.Checks == "failed" || pr.Conflict
		running = running || pr.Checks == "running"
		noChecks = noChecks || pr.Checks == "none" || pr.Checks == "unknown"
	}
	slices.Sort(heads)
	key := strings.Join(heads, " ")

	switch {
	case failed || fix:
		if f.ActedKey == WorkAutoFix+":"+key {
			if settling {
				return wait(WorkAutoFix)
			}
			return person("not_fixed")
		}
		if f.FixRounds >= WorkAutoFixLimit {
			return person("rounds")
		}
		return start(WorkAutoFix, key)
	case unreviewed:
		asked := f.ActedKey == WorkAutoReview+":"+key
		if asked && last.Agent == f.Reviewer {
			return person("no_result")
		}
		if running && (!started || f.Now.Sub(last.EndedAt) < workAutoChecksGrace) {
			return wait(WorkAutoChecks)
		}
		return start(WorkAutoReview, key)
	case unchecked:
		if len(f.Runs) >= WorkAutoRunLimit {
			return person("unchecked")
		}
		if started && f.Now.Sub(f.ActedAt) < workAutoRetryUnchecked {
			return wait(WorkAutoTests)
		}
		return start(WorkAutoReview, key)
	case running:
		return wait(WorkAutoChecks)
	}
	ready := workAutoStep{Step: WorkAutoReady}
	if noChecks {
		ready.Reason = "no_checks"
	}
	switch {
	case !f.Merges, noChecks && !f.MergesWithoutChecks:
		return ready
	case len(open) > 1:
		return workAutoStep{Step: WorkAutoReady, Reason: "several"}
	case !f.MergeTriedAt.IsZero() && f.Now.Sub(f.MergeTriedAt) < workAutoRetryMerge && (f.Step == WorkAutoReady || f.Step == WorkAutoMerging):
		return workAutoStep{Step: f.Step, Reason: f.Reason}
	}
	return workAutoStep{Step: WorkAutoMerging, Merge: open[0].ID, Head: open[0].Head}
}

var workVerdictRe = regexp.MustCompile(`(?i)^(merge|unchecked|fix (\d{1,3})) ([0-9a-f]{7,64})$`)

// WorkReviewKeyPrefix is where a reviewer records its result on a pull request, in
// the metadata of the issue. Clients read the same key.
const WorkReviewKeyPrefix = "review."

// workVerdict reads the recorded result, which counts only for the commit it
// names.
func workVerdict(metadata map[string]any, prID, head string) string {
	value, _ := metadata[WorkReviewKeyPrefix+prID].(string)
	m := workVerdictRe.FindStringSubmatch(strings.TrimSpace(value))
	if m == nil || head == "" || !strings.HasPrefix(strings.ToLower(head), strings.ToLower(m[3])) {
		return ""
	}
	kind, _, _ := strings.Cut(strings.ToLower(m[1]), " ")
	return kind
}

// WorkAutoRules goes to every run on an issue that goes on without a person.
const WorkAutoRules = `## Nobody is at the keyboard

A person switched this issue to go on without them. Keep working instead of asking:

- Decide small choices yourself. When you would offer options, take the one you would recommend.
- Write every such decision on the issue in one comment of this run: what you chose, and why.
- Stop and ask only when going on would spend money, need credentials you were not given, delete data, or reach outside this issue, or when you cannot go on at all.
- Never merge, approve, release, tag or publish. A person does that.`

// WorkAutoService takes the issues a person switched to go on by themselves
// from one step to the next. It keeps nothing in memory.
type WorkAutoService struct {
	Tasks *TaskService
	// Merge merges the way a person does from the Work page, and answers with
	// the code of what stood in the way, or "". Only the pass needs it.
	Merge func(context.Context, WorkAutoMergeRequest) (string, error)
}

type WorkAutoMergeRequest struct {
	WorkspaceID, IssueID pgtype.UUID
	PullRequestID        string
	// Head is the commit that was reviewed. Nothing else may be merged.
	Head string
	// UserID allowed the merging, and has to be someone who may merge there.
	UserID pgtype.UUID
}

func (s *WorkAutoService) wakeups() *IssueWakeupService { return &IssueWakeupService{Tasks: s.Tasks} }

// Tick takes every step that is due. The scheduler runs one pass at a time
// across all servers, and ClaimWorkAutoRun holds even if it did not.
func (s *WorkAutoService) Tick(ctx context.Context) error {
	workspaces, err := s.Tasks.Queries.ListWorkAutoWorkspaces(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, ws := range workspaces {
		if err := s.TickWorkspace(ctx, ws); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// TickWorkspace is one pass over one workspace.
func (s *WorkAutoService) TickWorkspace(ctx context.Context, ws pgtype.UUID) error {
	q := s.Tasks.Queries
	joined, err := q.AddWorkAutoFromProjects(ctx, ws)
	if err != nil {
		return err
	}
	added, err := q.AddWorkAutoParts(ctx, ws)
	if err != nil {
		return err
	}
	rows, err := q.ListEnabledWorkAuto(ctx, ws)
	if err != nil {
		return err
	}
	type item struct {
		row   db.WorkAuto
		issue db.Issue
		facts workAutoFacts
	}
	var items []item
	var errs []error
	busy := 0
	for _, row := range rows {
		issue, facts, err := s.read(ctx, row)
		if errors.Is(err, errWorkAutoClosed) {
			// Reopened later, it waits for a person to switch it on again.
			if _, err = s.TurnOff(ctx, ws, row.IssueID, false, TaskCancellationActor{}); err != nil {
				errs = append(errs, err)
			}
			continue
		}
		if err != nil {
			if !errors.Is(err, pgx.ErrNoRows) {
				errs = append(errs, err)
				// It may well be running: do not give its place away.
				busy++
			}
			continue
		}
		// A run asked for a moment ago holds its place too.
		if facts.Active || (!facts.ActedAt.IsZero() && facts.Now.Sub(facts.ActedAt) < workAutoStartGrace &&
			(len(facts.Runs) == 0 || facts.Runs[0].CreatedAt.Before(facts.ActedAt))) {
			busy++
		}
		items = append(items, item{row, issue, facts})
	}
	changed := joined+added > 0
	merged := false
	for _, it := range items {
		it.facts.Room = busy < WorkAutoTasksAtOnce
		step := nextWorkAutoStep(it.facts)
		if step.Key != "" {
			started, err := s.start(ctx, it.row, it.issue, step)
			if err != nil {
				errs = append(errs, err)
			}
			if started {
				busy++
				changed = true
			}
			continue
		}
		if step.Merge != "" {
			// One in a pass: a merge can change what the others have to fit.
			if !merged {
				merged, changed = true, true
				errs = append(errs, s.merge(ctx, it.row, step))
			}
			continue
		}
		n, err := q.SetWorkAutoStep(ctx, db.SetWorkAutoStepParams{
			WorkspaceID: it.row.WorkspaceID, IssueID: it.row.IssueID, EnabledAt: it.row.EnabledAt,
			Step: step.Step, Reason: step.Reason,
		})
		if err != nil {
			errs = append(errs, err)
		}
		changed = changed || n > 0
	}
	if changed {
		s.PublishChanged(ws)
	}
	return errors.Join(errs...)
}

// PublishChanged tells clients to read the list again. It says nothing else,
// so it reveals nothing about projects some of them may not see.
func (s *WorkAutoService) PublishChanged(ws pgtype.UUID) {
	if s.Tasks.Bus == nil {
		return
	}
	s.Tasks.Bus.Publish(events.Event{
		Type: protocol.EventWorkAutoChanged, WorkspaceID: util.UUIDToString(ws), ActorType: "system",
		Payload: map[string]any{},
	})
}

var errWorkAutoClosed = errors.New("issue is closed")

func (s *WorkAutoService) read(ctx context.Context, row db.WorkAuto) (db.Issue, workAutoFacts, error) {
	q := s.Tasks.Queries
	issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: row.IssueID, WorkspaceID: row.WorkspaceID})
	if err != nil {
		return issue, workAutoFacts{}, err
	}
	active, err := wakeupIssueActive(ctx, q, issue)
	if err != nil {
		return issue, workAutoFacts{}, err
	}
	if !active {
		return issue, workAutoFacts{}, errWorkAutoClosed
	}
	found, err := q.GetWorkAutoFacts(ctx, issue.ID)
	if err != nil {
		return issue, workAutoFacts{}, err
	}
	f := workAutoFacts{
		Now: found.Now.Time, Step: row.Step, Reason: row.Reason, FixRounds: int(row.FixRounds), ActedKey: row.ActedKey, ActedAt: row.ActedAt.Time,
		Reviewer: util.UUIDToString(row.ReviewerID),
		Parts:    int(found.Parts), OpenParts: int(found.OpenParts),
		Question: found.Question, Blocked: found.Blocked,
		Merges: row.Merges, MergesWithoutChecks: row.MergesWithoutChecks, MergeTriedAt: row.MergeTriedAt.Time,
		Held: issue.AssigneeID.Valid && issue.AssigneeType.String != "agent" && issue.AssigneeID != row.EnabledBy,
	}
	tasks, err := q.ListWorkAutoTasks(ctx, db.ListWorkAutoTasksParams{IssueID: issue.ID, Since: row.EnabledAt})
	if err != nil {
		return issue, f, err
	}
	for _, t := range tasks {
		if !slices.Contains([]string{"completed", "failed", "cancelled"}, t.Status) {
			f.Active = true
		}
		if t.Counted {
			f.Runs = append(f.Runs, workAutoRun{Agent: util.UUIDToString(t.AgentID), Status: t.Status, CreatedAt: t.CreatedAt.Time, EndedAt: t.CompletedAt.Time})
		}
	}
	f.PullRequests, err = s.pullRequests(ctx, issue)
	return issue, f, err
}

func (s *WorkAutoService) pullRequests(ctx context.Context, issue db.Issue) ([]workAutoPR, error) {
	q := s.Tasks.Queries
	metadata := map[string]any{}
	_ = json.Unmarshal(issue.Metadata, &metadata)
	var out []workAutoPR
	add := func(id pgtype.UUID, state, head, checks string, conflict bool) *workAutoPR {
		pr := workAutoPR{
			ID: util.UUIDToString(id), Open: state == "open" || state == "draft", Merged: state == "merged", Draft: state == "draft",
			Head: head, Checks: checks, Conflict: conflict,
		}
		pr.Verdict = workVerdict(metadata, pr.ID, head)
		out = append(out, pr)
		return &out[len(out)-1]
	}
	rows, err := q.ListPullRequestsByIssue(ctx, issue.ID)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		rollup := strings.ToUpper(row.ChecksRollupState.String)
		// What was read for older commits says nothing about these.
		current := row.SnapshotHeadSha != "" && row.SnapshotHeadSha == row.HeadSha
		checks := "passed"
		switch {
		case !current:
			checks = "unknown"
		case row.ChecksFailed > 0 || rollup == "FAILURE" || rollup == "ERROR":
			checks = "failed"
		case row.ChecksRunning > 0 || rollup == "PENDING" || rollup == "EXPECTED":
			checks = "running"
		case row.ChecksTotal == 0 && rollup == "":
			checks = "none"
		}
		pr := add(row.ID, row.State, row.HeadSha, checks, current && strings.EqualFold(row.ApiMergeable.String, "CONFLICTING"))
		if !pr.Open {
			continue
		}
		_, err := q.GetOpenSharedPullRequestOf(ctx, db.GetOpenSharedPullRequestOfParams{WorkspaceID: issue.WorkspaceID, PullRequestID: row.ID})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		pr.Shared = err == nil
	}
	vcs, err := q.ListVCSPullRequestsByIssue(ctx, issue.ID)
	if err != nil {
		return nil, err
	}
	for _, row := range vcs {
		checks := "passed"
		switch {
		case row.ChecksFailed > 0:
			checks = "failed"
		case row.ChecksPending > 0:
			checks = "running"
		case row.ChecksTotal == 0:
			checks = "none"
		}
		add(row.ID, row.State, row.HeadSha, checks, false)
	}
	return out, nil
}

// start writes the run down, prepares the issue, and hands the run to a
// one-time wakeup: that is durable, checks what the person may run, and goes
// through the same door as every other run.
func (s *WorkAutoService) start(ctx context.Context, row db.WorkAuto, issue db.Issue, step workAutoStep) (bool, error) {
	q := s.Tasks.Queries
	fixes := int32(0)
	if step.Step == WorkAutoFix {
		fixes = 1
	}
	n, err := q.ClaimWorkAutoRun(ctx, db.ClaimWorkAutoRunParams{
		WorkspaceID: row.WorkspaceID, IssueID: row.IssueID, EnabledAt: row.EnabledAt, SeenActedAt: row.ActedAt,
		Step: step.Step, ActedKey: step.Key, Fixes: fixes,
	})
	if err != nil || n == 0 {
		return false, err
	}
	agent, instruction := row.ReviewerID, ""
	if step.Step == WorkAutoReview {
		instruction, err = s.reviewRequest(ctx, issue)
	} else {
		agent, err = s.developer(ctx, row, issue)
		instruction = workAutoDevelopRequest
		if step.Step == WorkAutoFix {
			instruction = workAutoFixRequest
		}
	}
	if err != nil {
		return true, err
	}
	in := WakeupInput{AgentID: util.UUIDToString(agent), Instruction: instruction, Kind: "at", AfterSeconds: 1}
	svc := s.wakeups()
	wakeup, err := svc.Save(ctx, issue.ID, row.EnabledBy, pgtype.UUID{}, row.WakeupID, in)
	if row.WakeupID.Valid && (errors.Is(err, pgx.ErrNoRows) || errors.Is(err, ErrWakeupForbidden) && !errors.Is(err, ErrWakeupAgentNotInvocable)) {
		// Somebody deleted the rule, or it is no longer this person's.
		wakeup, err = svc.Create(ctx, issue.ID, row.EnabledBy, pgtype.UUID{}, in)
	}
	if errors.Is(err, ErrWakeupForbidden) {
		_, err = q.SetWorkAutoStep(ctx, db.SetWorkAutoStepParams{
			WorkspaceID: row.WorkspaceID, IssueID: row.IssueID, EnabledAt: row.EnabledAt, Step: WorkAutoPerson, Reason: "no_agent",
		})
		return true, err
	}
	if err != nil {
		return true, err
	}
	n, err = q.SetWorkAutoWakeup(ctx, db.SetWorkAutoWakeupParams{
		WorkspaceID: row.WorkspaceID, IssueID: row.IssueID, EnabledAt: row.EnabledAt, WakeupID: wakeup.ID,
	})
	if err == nil && n == 0 {
		// Switched off in between: take the run back before it starts.
		_, err = svc.Disable(ctx, issue.ID, wakeup.ID, row.EnabledBy)
	}
	slog.InfoContext(ctx, "work auto: run asked for", "issue_id", util.UUIDToString(issue.ID), "step", step.Step)
	return true, err
}

// merge tries once and writes down how it went. Trying again is safe: it names
// the commit, and a pull request that is merged already answers the same.
func (s *WorkAutoService) merge(ctx context.Context, row db.WorkAuto, step workAutoStep) error {
	q := s.Tasks.Queries
	n, err := q.ClaimWorkAutoMerge(ctx, db.ClaimWorkAutoMergeParams{
		WorkspaceID: row.WorkspaceID, IssueID: row.IssueID, EnabledAt: row.EnabledAt, SeenTriedAt: row.MergeTriedAt, Step: step.Step,
	})
	if err != nil || n == 0 {
		return err
	}
	code := "app_missing"
	if s.Merge != nil {
		code, err = s.Merge(ctx, WorkAutoMergeRequest{
			WorkspaceID: row.WorkspaceID, IssueID: row.IssueID, PullRequestID: step.Merge, Head: step.Head, UserID: row.MergesBy,
		})
		if err != nil {
			slog.WarnContext(ctx, "work auto: merge failed", "issue_id", util.UUIDToString(row.IssueID), "error", err)
			code = "github_unavailable"
		}
	}
	next := db.SetWorkAutoStepParams{WorkspaceID: row.WorkspaceID, IssueID: row.IssueID, EnabledAt: row.EnabledAt, Step: WorkAutoReady, Reason: code}
	switch code {
	case "":
		next.Step = WorkAutoDone
	case "checks_running", "unknown", "changed", "github_unavailable":
		// These pass without anybody doing anything.
		next.Step = WorkAutoMerging
	}
	_, err = q.SetWorkAutoStep(ctx, next)
	return err
}

// developer is the agent that has the issue already, unless that one reviews,
// and otherwise the one the person picked, who gets it now.
func (s *WorkAutoService) developer(ctx context.Context, row db.WorkAuto, issue db.Issue) (pgtype.UUID, error) {
	q := s.Tasks.Queries
	agent := row.DeveloperID
	if issue.AssigneeType.String == "agent" && issue.AssigneeID.Valid {
		held, err := q.GetAgentInWorkspace(ctx, db.GetAgentInWorkspaceParams{ID: issue.AssigneeID, WorkspaceID: issue.WorkspaceID})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return agent, err
		}
		if err == nil && held.WorkRole != "reviewer" && !held.ArchivedAt.Valid {
			agent = held.ID
		}
	}
	updated, before := issue, issue.Status
	var err error
	if issue.AssigneeType.String != "agent" || issue.AssigneeID != agent {
		if updated, err = q.UpdateIssueAssigneeToAgent(ctx, db.UpdateIssueAssigneeToAgentParams{ID: issue.ID, WorkspaceID: issue.WorkspaceID, AgentID: agent}); err != nil {
			return agent, err
		}
	}
	if issuestatus.IsParked(ctx, q, issue.WorkspaceID, issue.Status) {
		if updated, err = q.UpdateIssueStatus(ctx, db.UpdateIssueStatusParams{ID: issue.ID, WorkspaceID: issue.WorkspaceID, Status: issuestatus.Todo}); err != nil {
			return agent, err
		}
	}
	if updated.Revision != issue.Revision || updated.Status != before {
		s.Tasks.broadcastIssueUpdated(ctx, updated, before)
	}
	return agent, nil
}

const workAutoDevelopRequest = `Do the work of this issue from start to end, and open a pull request for it that is not a draft.

Keep the change to what the issue asks for, and add the tests it needs. Mention the issue identifier in the title or the branch of the pull request, so that it is linked. An agent reviews it next.`

const workAutoFixRequest = `The pull request of this issue is not ready to merge: a review found something to fix, a check fails, or it conflicts with its base.

Read the last review in the comments of this issue and the failing checks, and fix all of it on the same branch. Push new commits to the same pull request; do not open another one. If you disagree with a finding, say why in a comment instead of changing the code. The new commits are reviewed again next.`

// reviewRequest says the same as the button that asks for a review by hand
// (roles.request in the locales of packages/views).
func (s *WorkAutoService) reviewRequest(ctx context.Context, issue db.Issue) (string, error) {
	var list strings.Builder
	github, err := s.Tasks.Queries.ListPullRequestsByIssue(ctx, issue.ID)
	if err != nil {
		return "", err
	}
	vcs, err := s.Tasks.Queries.ListVCSPullRequestsByIssue(ctx, issue.ID)
	if err != nil {
		return "", err
	}
	add := func(id pgtype.UUID, state, url string) {
		if state == "open" {
			fmt.Fprintf(&list, "- %s (`%s%s`)\n", url, WorkReviewKeyPrefix, util.UUIDToString(id))
		}
	}
	for _, pr := range github {
		add(pr.ID, pr.State, pr.HtmlUrl)
	}
	for _, pr := range vcs {
		add(pr.ID, pr.State, pr.HtmlUrl)
	}
	issueRef := util.UUIDToString(issue.ID)
	set := "`multica issue metadata set " + issueRef + " --key <key> --value "
	return "Review these pull requests. In brackets is the key for the result of each:\n\n" + list.String() + `
- Review exactly the commit that is the newest when you begin. Look for bugs, missing tests, and anything this issue asked for that is not there.
- Write on this issue what you found: first what has to be fixed before a merge, with file and line, then what is optional.
- Then record the result of each: ` + set + "\"merge <full commit>\"` if it can be merged, or " + set + "\"fix <how many things to fix> <full commit>\"` if something has to be fixed first. If you found nothing to fix but could not run the tests, record " + set + `"unchecked <full commit>"` + "` instead of the first." + `
- Only review. Do not change code, do not approve, do not merge, and leave the status and the assignee of this issue as they are.`, nil
}

// TurnOff lets runs that began finish and takes back those that did not. With
// stop it ends the running ones too. It returns whether anything was on.
func (s *WorkAutoService) TurnOff(ctx context.Context, ws, issueID pgtype.UUID, stop bool, actor TaskCancellationActor) (bool, error) {
	q := s.Tasks.Queries
	rows, err := q.DisableWorkAuto(ctx, db.DisableWorkAutoParams{WorkspaceID: ws, IssueID: issueID})
	if err != nil {
		return false, err
	}
	var errs []error
	for _, row := range rows {
		if row.WakeupID.Valid {
			// The person who switched it on owns the rule, whoever turns it off.
			if _, err := s.wakeups().Disable(ctx, row.IssueID, row.WakeupID, row.EnabledBy); err != nil &&
				!errors.Is(err, pgx.ErrNoRows) && !errors.Is(err, ErrWakeupForbidden) {
				errs = append(errs, err)
			}
		}
		if !stop {
			continue
		}
		tasks, err := q.ListWorkAutoTasks(ctx, db.ListWorkAutoTasksParams{IssueID: row.IssueID, Since: row.EnabledAt})
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, t := range tasks {
			if slices.Contains([]string{"completed", "failed", "cancelled"}, t.Status) {
				continue
			}
			if _, err := s.Tasks.CancelTaskByUser(ctx, t.ID, actor); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				errs = append(errs, err)
			}
		}
	}
	if len(rows) > 0 {
		s.PublishChanged(ws)
	}
	return len(rows) > 0, errors.Join(errs...)
}

// TurnOnProject lets the issues of a project that a person starts from now on
// go on without them.
func (s *WorkAutoService) TurnOnProject(ctx context.Context, arg db.EnableWorkAutoProjectParams) error {
	err := s.Tasks.runInTx(ctx, func(q *db.Queries) error {
		if err := q.EnableWorkAutoProject(ctx, arg); err != nil {
			return err
		}
		return q.ForgetWorkAutoOfProject(ctx, db.ForgetWorkAutoOfProjectParams{WorkspaceID: arg.WorkspaceID, ProjectID: arg.ProjectID})
	})
	if err == nil {
		s.PublishChanged(arg.WorkspaceID)
	}
	return err
}

// TurnOffProject turns off a project and the issues its switch brought in, as
// TurnOff does. Issues a person switched themselves go on.
func (s *WorkAutoService) TurnOffProject(ctx context.Context, ws, projectID pgtype.UUID, stop bool, actor TaskCancellationActor) error {
	q := s.Tasks.Queries
	if _, err := q.DisableWorkAutoProject(ctx, db.DisableWorkAutoProjectParams{WorkspaceID: ws, ProjectID: projectID}); err != nil {
		return err
	}
	issues, err := q.ListWorkAutoOfProject(ctx, db.ListWorkAutoOfProjectParams{WorkspaceID: ws, ProjectID: projectID})
	errs := []error{err}
	for _, issue := range issues {
		_, err := s.TurnOff(ctx, ws, issue, stop, actor)
		errs = append(errs, err)
	}
	s.PublishChanged(ws)
	return errors.Join(errs...)
}

// SetProjectMerges lets a project, and the issues its switch brought in, merge
// by themselves too. Zero rows means that the project is off.
func (s *WorkAutoService) SetProjectMerges(ctx context.Context, arg db.SetWorkAutoProjectMergesParams) (int64, error) {
	var n int64
	err := s.Tasks.runInTx(ctx, func(q *db.Queries) error {
		var err error
		if n, err = q.SetWorkAutoProjectMerges(ctx, arg); err != nil || n == 0 {
			return err
		}
		issues, err := q.ListWorkAutoOfProject(ctx, db.ListWorkAutoOfProjectParams{WorkspaceID: arg.WorkspaceID, ProjectID: arg.ProjectID})
		if err != nil {
			return err
		}
		for _, issue := range issues {
			if _, err := q.SetWorkAutoMerges(ctx, db.SetWorkAutoMergesParams{
				WorkspaceID: arg.WorkspaceID, IssueID: issue, Merges: arg.Merges, MergesWithoutChecks: arg.MergesWithoutChecks, MergesBy: arg.MergesBy,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	return n, err
}
