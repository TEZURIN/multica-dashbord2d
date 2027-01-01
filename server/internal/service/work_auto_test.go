package service

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestNextWorkAutoStep(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	ago := func(minutes int) time.Time { return now.Add(-time.Duration(minutes) * time.Minute) }
	run := func(agent, status string, ended int) workAutoRun {
		return workAutoRun{Agent: agent, Status: status, CreatedAt: ago(ended + 5), EndedAt: ago(ended)}
	}
	pr := func(checks, verdict string) []workAutoPR {
		return []workAutoPR{{ID: "p", Open: true, Head: "abc", Checks: checks, Verdict: verdict}}
	}
	many := func(n int) []workAutoRun {
		runs := make([]workAutoRun, n)
		for i := range runs {
			runs[i] = run("dev", "completed", 20+10*i)
		}
		return runs
	}
	const head = ":p@abc"

	tests := map[string]struct {
		facts workAutoFacts
		want  workAutoStep
	}{
		"starts the developer": {workAutoFacts{}, workAutoStep{Step: "develop", Key: "develop:"}},
		"waits for a place":    {workAutoFacts{Step: "full"}, workAutoStep{Step: "queue"}},
		"waits for blockers":   {workAutoFacts{Blocked: true}, workAutoStep{Step: "blocked"}},
		"leaves the built-in start a pass after the last blocker": {
			workAutoFacts{Step: "blocked"}, workAutoStep{Step: "queue"}},
		"moves parts, not the big issue": {workAutoFacts{Parts: 3, OpenParts: 1, Active: true}, workAutoStep{Step: "parts"}},
		"gives a finished big issue to a person": {
			workAutoFacts{Parts: 3}, workAutoStep{Step: "person", Reason: "parts_done"}},
		"keeps the step while an agent runs": {workAutoFacts{Active: true, Step: "review"}, workAutoStep{Step: "review"}},
		"shows a run a person started":       {workAutoFacts{Active: true, Step: "ready"}, workAutoStep{Step: "develop"}},
		"waits for an answer":                {workAutoFacts{Question: true}, workAutoStep{Step: "person", Reason: "question"}},
		"leaves a colleague's issue alone":   {workAutoFacts{Held: true}, workAutoStep{Step: "person", Reason: "held"}},
		"does not ask twice before the run appears": {
			workAutoFacts{Step: "develop", ActedKey: "develop:", ActedAt: ago(1)}, workAutoStep{Step: "develop"}},
		"says when a run never appears": {
			workAutoFacts{Step: "develop", ActedKey: "develop:", ActedAt: ago(6)}, workAutoStep{Step: "person", Reason: "not_started"}},
		"stops after a failed run": {
			workAutoFacts{Runs: []workAutoRun{run("dev", "failed", 1)}}, workAutoStep{Step: "person", Reason: "failed"}},
		"stays stopped after a person stopped the run": {
			workAutoFacts{Runs: []workAutoRun{run("dev", "cancelled", 1)}}, workAutoStep{Step: "person", Reason: "stopped"}},
		"gives a new pull request time to arrive": {
			workAutoFacts{Step: "develop", Runs: many(1)[:1], Now: ago(15)}, workAutoStep{Step: "develop"}},
		"says when there is no pull request": {
			workAutoFacts{Runs: many(1)}, workAutoStep{Step: "person", Reason: "no_pull_request"}},
		"reviews an open pull request": {
			workAutoFacts{Runs: many(1), PullRequests: pr("passed", "")}, workAutoStep{Step: "review", Key: "review" + head}},
		"reviews without checks": {
			workAutoFacts{PullRequests: pr("none", "")}, workAutoStep{Step: "review", Key: "review" + head}},
		"lets checks finish first": {
			workAutoFacts{PullRequests: pr("running", "")}, workAutoStep{Step: "checks"}},
		"does not wait for checks forever": {
			workAutoFacts{Runs: many(6)[3:5], ActedAt: ago(200), PullRequests: pr("running", "")},
			workAutoStep{Step: "review", Key: "review" + head}},
		"sends findings back": {
			workAutoFacts{Runs: many(2), PullRequests: pr("passed", "fix")}, workAutoStep{Step: "fix", Key: "fix" + head}},
		"sends failed checks back even after a good review": {
			workAutoFacts{Runs: many(2), PullRequests: pr("failed", "merge")}, workAutoStep{Step: "fix", Key: "fix" + head}},
		"sends a conflict back": {
			workAutoFacts{PullRequests: []workAutoPR{{ID: "p", Open: true, Head: "abc", Checks: "passed", Verdict: "merge", Conflict: true}}},
			workAutoStep{Step: "fix", Key: "fix" + head}},
		"gives fixed commits time to arrive": {
			workAutoFacts{Now: ago(15), ActedKey: "fix" + head, Runs: many(1), PullRequests: pr("passed", "fix")}, workAutoStep{Step: "fix"}},
		"says when nothing was fixed": {
			workAutoFacts{ActedKey: "fix" + head, Runs: many(3), PullRequests: pr("passed", "fix")},
			workAutoStep{Step: "person", Reason: "not_fixed"}},
		"stops after two rounds": {
			workAutoFacts{FixRounds: 2, Runs: many(5), PullRequests: pr("passed", "fix")}, workAutoStep{Step: "person", Reason: "rounds"}},
		"stops at the run limit": {
			workAutoFacts{Runs: many(6), PullRequests: pr("passed", "")}, workAutoStep{Step: "person", Reason: "runs"}},
		"says when the review left no result": {
			workAutoFacts{Reviewer: "rev", ActedKey: "review" + head, ActedAt: ago(30), Runs: []workAutoRun{run("rev", "completed", 20)}, PullRequests: pr("passed", "")},
			workAutoStep{Step: "person", Reason: "no_result"}},
		"is not ready while the tests were not run": {
			workAutoFacts{ActedKey: "review" + head, ActedAt: ago(26), Runs: many(1), PullRequests: pr("passed", "unchecked")},
			workAutoStep{Step: "tests"}},
		"repeats that review later": {
			workAutoFacts{ActedKey: "review" + head, ActedAt: ago(31), Runs: []workAutoRun{run("rev", "completed", 20)}, PullRequests: pr("passed", "unchecked")},
			workAutoStep{Step: "review", Key: "review" + head}},
		"hands untested work to a person in the end": {
			workAutoFacts{Runs: many(6), PullRequests: pr("passed", "unchecked")}, workAutoStep{Step: "person", Reason: "unchecked"}},
		"is ready":                       {workAutoFacts{Runs: many(6), PullRequests: pr("passed", "merge")}, workAutoStep{Step: "ready"}},
		"is not ready before the checks": {workAutoFacts{PullRequests: pr("running", "merge")}, workAutoStep{Step: "checks"}},
		"says that there are no checks":  {workAutoFacts{PullRequests: pr("none", "merge")}, workAutoStep{Step: "ready", Reason: "no_checks"}},
		"leaves a draft to a person": {
			workAutoFacts{PullRequests: []workAutoPR{{ID: "p", Open: true, Draft: true}}}, workAutoStep{Step: "person", Reason: "draft"}},
		"leaves a shared pull request to a person": {
			workAutoFacts{PullRequests: []workAutoPR{{ID: "p", Open: true, Shared: true}}}, workAutoStep{Step: "person", Reason: "shared"}},
		"merges when a person allowed it": {
			workAutoFacts{Merges: true, PullRequests: pr("passed", "merge")}, workAutoStep{Step: "merge", Merge: "p", Head: "abc"}},
		"does not merge without checks": {
			workAutoFacts{Merges: true, PullRequests: pr("none", "merge")}, workAutoStep{Step: "ready", Reason: "no_checks"}},
		"merges without checks when that is allowed too": {
			workAutoFacts{Merges: true, MergesWithoutChecks: true, PullRequests: pr("none", "merge")}, workAutoStep{Step: "merge", Merge: "p", Head: "abc"}},
		"does not merge what was not tested": {
			workAutoFacts{Merges: true, MergesWithoutChecks: true, ActedAt: ago(26), Runs: many(1), PullRequests: pr("passed", "unchecked")},
			workAutoStep{Step: "tests"}},
		"leaves several pull requests to a person": {
			workAutoFacts{Merges: true, PullRequests: append(pr("passed", "merge"), pr("passed", "merge")...)},
			workAutoStep{Step: "ready", Reason: "several"}},
		"keeps what GitHub said for a while": {
			workAutoFacts{Merges: true, MergeTriedAt: ago(4), Step: "ready", Reason: "rules", PullRequests: pr("passed", "merge")},
			workAutoStep{Step: "ready", Reason: "rules"}},
		"then tries the merge again": {
			workAutoFacts{Merges: true, MergeTriedAt: ago(6), Step: "ready", Reason: "rules", PullRequests: pr("passed", "merge")},
			workAutoStep{Step: "merge", Merge: "p", Head: "abc"}},
		"ends when a person merged": {
			workAutoFacts{Runs: many(2), PullRequests: []workAutoPR{{ID: "p", Merged: true}}}, workAutoStep{Step: "done"}},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			if tt.facts.Now.IsZero() {
				tt.facts.Now = now
			}
			tt.facts.Room = tt.facts.Step != "full"
			if got := nextWorkAutoStep(tt.facts); got != tt.want {
				t.Fatalf("got %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestWorkVerdictCountsForItsCommitOnly(t *testing.T) {
	head := "0123456789abcdef0123456789abcdef01234567"
	for value, want := range map[string]string{
		"merge " + head:          "merge",
		"merge 0123456":          "merge",
		"unchecked " + head:      "unchecked",
		"fix 3 " + head:          "fix",
		"merge 0123457":          "",
		"merge":                  "",
		"can merge " + head:      "",
		"merge " + head + " now": "",
	} {
		if got := workVerdict(map[string]any{"review.p": value}, "p", head); got != want {
			t.Errorf("%q = %q, want %q", value, got, want)
		}
	}
	if got := workVerdict(map[string]any{"review.p": "merge 0123456"}, "p", ""); got != "" {
		t.Errorf("unknown head = %q", got)
	}
}

type workAutoFixture struct {
	principalFixture
	auto                *WorkAutoService
	ws, issue           pgtype.UUID
	developer, reviewer string
}

func newWorkAutoFixture(t *testing.T) workAutoFixture {
	t.Helper()
	f, s, issue, developer := conditionFixture(t)
	var owner string
	f.QueryRow(t, "SELECT owner_id::text FROM agent WHERE id=$1", developer).Scan(&owner)
	w := workAutoFixture{principalFixture: f, auto: &WorkAutoService{Tasks: s.Tasks}, ws: parseTestUUID(t, f.WorkspaceID),
		issue: issue, developer: developer, reviewer: f.privateAgentOwnedBy(t, owner, "review")}
	f.Exec(t, "UPDATE agent SET work_role='developer' WHERE id=$1", w.developer)
	f.Exec(t, "UPDATE agent SET work_role='reviewer' WHERE id=$1", w.reviewer)
	f.Cleanup(t, "DELETE FROM work_auto WHERE workspace_id=$1", w.ws)
	w.watch(t, issue)
	w.enable(t, issue)
	return w
}

// watch removes what the service makes on an issue before the issue goes.
func (w workAutoFixture) watch(t *testing.T, issue pgtype.UUID) {
	t.Helper()
	w.Cleanup(t, "DELETE FROM activity_log WHERE issue_id=$1", issue)
	w.Cleanup(t, "DELETE FROM issue_wakeup WHERE issue_id=$1", issue)
	w.Cleanup(t, "DELETE FROM issue_wakeup_receipt WHERE wakeup_id IN (SELECT id FROM issue_wakeup WHERE issue_id=$1)", issue)
	w.Cleanup(t, testutil.DeleteTasksWhere("issue_id=$1"), issue)
}

func (w workAutoFixture) enable(t *testing.T, issue pgtype.UUID) {
	t.Helper()
	if err := w.q.EnableWorkAuto(context.Background(), db.EnableWorkAutoParams{WorkspaceID: w.ws, IssueID: issue,
		EnabledBy: parseTestUUID(t, w.UserID), DeveloperID: parseTestUUID(t, w.developer), ReviewerID: parseTestUUID(t, w.reviewer)}); err != nil {
		t.Fatal(err)
	}
}

// pass is one look at the workspace, then the rules it made fire.
func (w workAutoFixture) pass(t *testing.T) {
	t.Helper()
	if err := w.auto.TickWorkspace(context.Background(), w.ws); err != nil {
		t.Fatal(err)
	}
	w.Exec(t, "UPDATE issue_wakeup SET next_fire_at=now()-interval '1 second' WHERE workspace_id=$1 AND enabled AND next_fire_at IS NOT NULL", w.ws)
	drainTick(t, w.auto.wakeups(), w.ws)
}

func (w workAutoFixture) step(t *testing.T, issue pgtype.UUID) string {
	t.Helper()
	var step string
	w.QueryRow(t, "SELECT step || CASE WHEN reason='' THEN '' ELSE ':' || reason END FROM work_auto WHERE issue_id=$1", issue).Scan(&step)
	return step
}

func (w workAutoFixture) expect(t *testing.T, step string, runs int) {
	t.Helper()
	if got := w.step(t, w.issue); got != step {
		t.Fatalf("step = %q, want %q", got, step)
	}
	if got := w.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1", w.issue); got != runs {
		t.Fatalf("runs = %d, want %d", got, runs)
	}
}

func (w workAutoFixture) finish(t *testing.T) {
	t.Helper()
	w.Exec(t, "UPDATE agent_task_queue SET status='completed',completed_at=now() WHERE issue_id=$1 AND status<>'completed'", w.issue)
}

func (w workAutoFixture) runningAgent(t *testing.T) string {
	t.Helper()
	var agent string
	w.QueryRow(t, "SELECT agent_id::text FROM agent_task_queue WHERE issue_id=$1 AND status<>'completed'", w.issue).Scan(&agent)
	return agent
}

func TestWorkAutoTakesAnIssueToTheMerge(t *testing.T) {
	w := newWorkAutoFixture(t)
	w.Exec(t, "UPDATE issue SET status='backlog' WHERE id=$1", w.issue)

	w.pass(t)
	w.expect(t, "develop", 1)
	if got := w.runningAgent(t); got != w.developer {
		t.Fatalf("first run is %s, want the developer", got)
	}
	var status, assignee string
	w.QueryRow(t, "SELECT status, assignee_id::text FROM issue WHERE id=$1", w.issue).Scan(&status, &assignee)
	if status != "todo" || assignee != w.developer {
		t.Fatalf("issue is %s for %s", status, assignee)
	}
	// A restart is just another pass, and it starts nothing twice.
	w.pass(t)
	w.expect(t, "develop", 1)

	pr := w.Insert(t, "github_pull_request", testutil.Cols{
		"workspace_id": w.WorkspaceID, "installation_id": 1, "repo_owner": "fixture", "repo_name": "auto", "pr_number": 7,
		"title": "PR", "state": "open", "html_url": "https://example.test/pr/7",
		"pr_created_at": "2026-01-01T00:00:00Z", "pr_updated_at": "2026-01-01T00:00:00Z",
		"head_sha": "aaaaaaa1", "snapshot_head_sha": "aaaaaaa1", "checks_rollup_state": "SUCCESS",
	})
	w.Cleanup(t, "DELETE FROM issue_pull_request WHERE pull_request_id=$1", pr)
	w.Exec(t, "INSERT INTO issue_pull_request(issue_id,pull_request_id) VALUES($1,$2)", w.issue, pr)
	verdict := func(value string) {
		w.Exec(t, "UPDATE issue SET metadata=metadata || jsonb_build_object('review.' || $2::text, $3::text) WHERE id=$1", w.issue, pr, value)
	}

	w.finish(t)
	w.pass(t)
	w.expect(t, "review", 2)
	if got := w.runningAgent(t); got != w.reviewer {
		t.Fatalf("second run is %s, want the reviewer", got)
	}
	var request string
	w.QueryRow(t, "SELECT instruction FROM issue_wakeup WHERE issue_id=$1", w.issue).Scan(&request)
	if !strings.Contains(request, "https://example.test/pr/7 (`review."+pr+"`)") || !strings.Contains(request, "do not merge") {
		t.Fatalf("review request: %s", request)
	}

	verdict("fix 2 aaaaaaa1")
	w.finish(t)
	w.pass(t)
	w.expect(t, "fix", 3)
	if got := w.runningAgent(t); got != w.developer {
		t.Fatalf("third run is %s, want the developer", got)
	}

	w.Exec(t, "UPDATE github_pull_request SET head_sha='bbbbbbb2',snapshot_head_sha='bbbbbbb2' WHERE id=$1", pr)
	w.finish(t)
	w.pass(t)
	w.expect(t, "review", 4)

	verdict("merge bbbbbbb2")
	w.finish(t)
	w.pass(t)
	w.expect(t, "ready", 4)
	if got := w.Count(t, "SELECT count(*) FROM issue_wakeup WHERE issue_id=$1 AND system_rule IS NULL", w.issue); got != 1 {
		t.Fatalf("wakeups = %d, want one that is used again", got)
	}

	// Closed by the merge: it is off, and reopening does not start anything.
	w.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", w.issue)
	w.pass(t)
	w.Exec(t, "UPDATE issue SET status='todo' WHERE id=$1", w.issue)
	w.Exec(t, "UPDATE github_pull_request SET state='closed' WHERE id=$1", pr)
	w.pass(t)
	w.expect(t, "", 4)
}

func TestWorkAutoPartsAndPlaces(t *testing.T) {
	w := newWorkAutoFixture(t)
	part := func(title string, over testutil.Cols) pgtype.UUID {
		cols := testutil.Cols{"parent_issue_id": w.issue}
		for k, v := range over {
			cols[k] = v
		}
		id := parseTestUUID(t, w.Issue(t, title, cols))
		w.watch(t, id)
		return id
	}
	first, second, third := part("First", nil), part("Second", nil), part("Third", nil)
	proposed := part("Proposed", testutil.Cols{"status": "backlog", "metadata": testutil.Raw(`'{"proposal": true}'::jsonb`)})
	out := part("Taken out", nil)
	w.Exec(t, "INSERT INTO work_auto(workspace_id,issue_id,root_issue_id,enabled,enabled_by,developer_id,reviewer_id) SELECT workspace_id,$2,$2,false,enabled_by,developer_id,reviewer_id FROM work_auto WHERE issue_id=$1", w.issue, out)

	w.pass(t)
	w.pass(t)
	steps := map[string]int{}
	for _, id := range []pgtype.UUID{first, second, third} {
		steps[w.step(t, id)]++
	}
	if steps["develop"] != WorkAutoTasksAtOnce || steps["queue"] != 1 {
		t.Fatalf("steps = %v, want %d at work and one waiting", steps, WorkAutoTasksAtOnce)
	}
	w.expect(t, "parts", 0)
	for name, id := range map[string]pgtype.UUID{"proposed": proposed, "taken out": out} {
		if n := w.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1", id); n != 0 {
			t.Errorf("%s part was started", name)
		}
	}

	// Stopping ends the runs and starts nothing new.
	if _, err := w.auto.TurnOff(context.Background(), w.ws, w.issue, true, TaskCancellationActor{Type: "member", ID: parseTestUUID(t, w.UserID)}); err != nil {
		t.Fatal(err)
	}
	w.pass(t)
	if n := w.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=ANY($1) AND status<>'cancelled'", []pgtype.UUID{first, second, third}); n != 0 {
		t.Fatalf("%d runs go on after the stop", n)
	}
	if n := w.Count(t, "SELECT count(*) FROM work_auto WHERE workspace_id=$1 AND enabled", w.ws); n != 0 {
		t.Fatalf("%d issues are still on", n)
	}
}

func TestWorkAutoOffLetsTheRunFinish(t *testing.T) {
	w := newWorkAutoFixture(t)
	w.pass(t)
	w.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE issue_id=$1", w.issue)
	if _, err := w.auto.TurnOff(context.Background(), w.ws, w.issue, false, TaskCancellationActor{}); err != nil {
		t.Fatal(err)
	}
	w.pass(t)
	if n := w.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1 AND status='running'", w.issue); n != 1 {
		t.Fatal("the running one was ended")
	}
	w.expect(t, "", 1)
}

func TestWorkAutoAsksAPersonWhenTheAgentMayNotRun(t *testing.T) {
	w := newWorkAutoFixture(t)
	// The agent became somebody else's private one after the switch.
	w.Exec(t, "UPDATE agent SET owner_id=$2 WHERE id=$1", w.developer, w.member(t, "other"))
	w.pass(t)
	w.expect(t, "person:no_agent", 0)
}

func TestWorkAutoProjectTakesOnlyWhatAPersonStarts(t *testing.T) {
	w := newWorkAutoFixture(t)
	ctx := context.Background()
	if _, err := w.auto.TurnOff(ctx, w.ws, w.issue, false, TaskCancellationActor{}); err != nil {
		t.Fatal(err)
	}
	project := w.Project(t, "goes on by itself")
	projectID := parseTestUUID(t, project)
	w.Cleanup(t, "DELETE FROM work_auto_project WHERE workspace_id=$1", w.ws)
	on := func() {
		t.Helper()
		if err := w.auto.TurnOnProject(ctx, db.EnableWorkAutoProjectParams{WorkspaceID: w.ws, ProjectID: projectID,
			EnabledBy: parseTestUUID(t, w.UserID), DeveloperID: parseTestUUID(t, w.developer), ReviewerID: parseTestUUID(t, w.reviewer)}); err != nil {
			t.Fatal(err)
		}
	}
	issue := func(title string) pgtype.UUID {
		id := parseTestUUID(t, w.Issue(t, title, testutil.Cols{"project_id": project}))
		w.watch(t, id)
		return id
	}
	run := func(issue pgtype.UUID, agent, source string, over testutil.Cols) {
		t.Helper()
		cols := testutil.Cols{"issue_id": issue, "status": "completed", "completed_at": testutil.Raw("now()"), "originator_source": source}
		for k, v := range over {
			cols[k] = v
		}
		w.Task(t, agent, cols)
	}
	joined := func(issue pgtype.UUID) bool {
		t.Helper()
		return w.Count(t, "SELECT count(*) FROM work_auto WHERE issue_id=$1 AND enabled", issue) == 1
	}

	before := issue("Started before")
	run(before, w.developer, "direct_human", testutil.Cols{"created_at": testutil.Raw("now()-interval '1 hour'")})
	on()
	started, made, idle, reviewed, out := issue("Started by a person"), issue("Started by an agent"), issue("Not started"), issue("Only reviewed"), issue("Kept out")
	if err := w.q.KeepOutOfWorkAutoProject(ctx, db.KeepOutOfWorkAutoProjectParams{WorkspaceID: w.ws, IssueID: out}); err != nil {
		t.Fatal(err)
	}
	run(started, w.developer, "direct_human", nil)
	run(made, w.developer, "delegation", nil)
	run(reviewed, w.reviewer, "direct_human", nil)
	run(out, w.developer, "direct_human", nil)
	w.pass(t)
	if !joined(started) {
		t.Fatal("what a person started did not join")
	}
	for name, id := range map[string]pgtype.UUID{"started before": before, "started by an agent": made, "not started": idle, "only reviewed": reviewed, "kept out": out} {
		if joined(id) {
			t.Errorf("an issue that was %s joined", name)
		}
	}
	rows, err := w.q.ListWorkAutoProjects(ctx, w.ws)
	if err != nil || len(rows) != 1 || len(rows[0].OutIssueIds) != 1 || rows[0].OutIssueIds[0] != out {
		t.Fatalf("projects = %+v, %v", rows, err)
	}

	// Off takes along what the project brought in, and not what a person switched.
	w.enable(t, out)
	if err := w.auto.TurnOffProject(ctx, w.ws, projectID, false, TaskCancellationActor{}); err != nil {
		t.Fatal(err)
	}
	w.pass(t)
	if joined(started) || !joined(out) {
		t.Fatalf("after the project went off: started %v, switched by a person %v", joined(started), joined(out))
	}
	// On again, an old start does not count, and a new one does.
	on()
	w.pass(t)
	if joined(started) {
		t.Fatal("an old start brought the issue back")
	}
	run(started, w.developer, "direct_human", nil)
	w.pass(t)
	if !joined(started) {
		t.Fatal("a new start did not bring the issue back")
	}
}

func TestWorkAutoMergesOnlyWhatAPersonAllowed(t *testing.T) {
	w := newWorkAutoFixture(t)
	ctx := context.Background()
	pr := w.Insert(t, "github_pull_request", testutil.Cols{
		"workspace_id": w.WorkspaceID, "installation_id": 1, "repo_owner": "fixture", "repo_name": "auto-merge", "pr_number": 8,
		"title": "PR", "state": "open", "html_url": "https://example.test/pr/8",
		"pr_created_at": "2026-01-01T00:00:00Z", "pr_updated_at": "2026-01-01T00:00:00Z",
		"head_sha": "aaaaaaa1", "snapshot_head_sha": "aaaaaaa1", "checks_rollup_state": "SUCCESS",
	})
	w.Cleanup(t, "DELETE FROM issue_pull_request WHERE pull_request_id=$1", pr)
	w.Exec(t, "INSERT INTO issue_pull_request(issue_id,pull_request_id) VALUES($1,$2)", w.issue, pr)
	w.Exec(t, "UPDATE issue SET metadata=metadata || jsonb_build_object('review.' || $2::text, 'merge aaaaaaa1') WHERE id=$1", w.issue, pr)
	var asked []WorkAutoMergeRequest
	answer := "rules"
	w.auto.Merge = func(_ context.Context, req WorkAutoMergeRequest) (string, error) {
		asked = append(asked, req)
		return answer, nil
	}

	w.pass(t)
	w.expect(t, "ready", 0)
	if len(asked) != 0 {
		t.Fatal("merged without being allowed to")
	}
	// Another manager than the one who switched it on: the rights are theirs.
	manager := parseTestUUID(t, "0195f3a0-0000-7000-8000-00000000a070")
	if n, err := w.q.SetWorkAutoMerges(ctx, db.SetWorkAutoMergesParams{WorkspaceID: w.ws, IssueID: w.issue, Merges: true, MergesBy: manager}); err != nil || n != 1 {
		t.Fatalf("allow = %d, %v", n, err)
	}
	w.pass(t)
	w.expect(t, "ready:rules", 0)
	w.pass(t)
	if len(asked) != 1 || asked[0].PullRequestID != pr || asked[0].Head != "aaaaaaa1" || asked[0].UserID != manager {
		t.Fatalf("asked %+v, want once for the reviewed commit", asked)
	}
	answer = ""
	w.Exec(t, "UPDATE work_auto SET merge_tried_at=now()-interval '6 minutes' WHERE issue_id=$1", w.issue)
	w.pass(t)
	w.expect(t, "done", 0)

	// A part added now may merge too, and switching on again starts without it.
	part := parseTestUUID(t, w.Issue(t, "Part", testutil.Cols{"parent_issue_id": w.issue}))
	w.watch(t, part)
	w.pass(t)
	if w.Count(t, "SELECT count(*) FROM work_auto WHERE issue_id=$1 AND merges AND merges_by=$2", part, manager) != 1 {
		t.Error("the part does not follow")
	}
	w.enable(t, w.issue)
	if w.Count(t, "SELECT count(*) FROM work_auto WHERE issue_id=$1 AND merges", w.issue) != 0 {
		t.Error("still allowed after switching on anew")
	}
}
