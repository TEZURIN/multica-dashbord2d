/**
 * What a card of the Work tree says about its issue, in one phrase. Pure, and
 * built only from what the server reports: when a signal is missing the card
 * falls back to the issue's own status rather than a guess.
 */
import { issueStatusCategory } from "../issues/status-category";
import { isHeldRun } from "../run-verification/queries";
import type {
  AgentTask,
  GitHubPullRequest,
  InboxItem,
  Issue,
  IssuePullRequestSummary,
  IssueUnread,
  TimelineEntry,
} from "../types";

/** What keeps work from being ready although GitHub would merge it. */
export type WorkReviewStateKind =
  /** The review of the newest commits found something to fix. */
  | "fix_first"
  /** There are commits newer than the review. */
  | "review_outdated"
  /** Nobody and nothing ran the tests on these commits. */
  | "tests_unchecked";

export type WorkCardStateKind =
  | WorkReviewStateKind
  /** An agent asked something nobody has answered. */
  | "question"
  /** The last run failed, and nothing is running since. */
  | "run_failed"
  /** Checks failed on a linked pull request. */
  | "checks_failed"
  | "working"
  | "queued"
  /** A run waits for a person to verify it. */
  | "held"
  /** A person or the platform cancelled the last run. */
  | "stopped"
  | "blocked"
  | "ready_to_merge"
  | "ready_for_review"
  | "merged"
  | "done"
  /** An agent is assigned and the issue is still to do. */
  | "not_started"
  /** Under way, with no sign of how the last run went: finished run lists are read per issue. */
  | "in_progress"
  /** An agent is assigned, its last run finished, and the issue is still open. */
  | "agent_done"
  | "no_agent";

export type WorkCardTone = "line" | "ask" | "bad" | "ok" | "muted";

export const REVIEW_TONES: Record<WorkReviewStateKind, WorkCardTone> = {
  fix_first: "bad",
  review_outdated: "ask",
  tests_unchecked: "ask",
};

const TONES: Record<WorkCardStateKind, WorkCardTone> = {
  ...REVIEW_TONES,
  question: "ask",
  held: "ask",
  run_failed: "bad",
  checks_failed: "bad",
  working: "line",
  queued: "line",
  stopped: "muted",
  blocked: "ask",
  ready_to_merge: "ok",
  ready_for_review: "ok",
  merged: "ok",
  done: "ok",
  not_started: "muted",
  in_progress: "muted",
  agent_done: "muted",
  no_agent: "muted",
};

export interface WorkCardSignals {
  /** Active runs on the issue, from the workspace snapshot. */
  activeRuns: readonly AgentTask[];
  /** The issue's own run list, once it has been read; undefined before that. */
  runs?: readonly AgentTask[];
  /** The last outcome the workspace snapshot holds for the issue. */
  lastOutcome?: AgentTask;
  /** The issue's comments and activity, once read. */
  timeline?: readonly TimelineEntry[];
  /** The viewer's live notifications on the issue. */
  inbox?: readonly InboxItem[];
  /** The viewer's unread mark on the issue. */
  unread?: IssueUnread;
  pullRequests?: readonly IssuePullRequestSummary[];
  /** The same pull requests with checks and merge state, once read. */
  pullRequestDetails?: readonly GitHubPullRequest[];
}

export interface WorkCardState {
  kind: WorkCardStateKind;
  tone: WorkCardTone;
  /** The run the state is about: the one to stop, resume or retry. */
  run?: AgentTask;
}

const time = (value: string | null | undefined) => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
};

/** When a run last changed hands: finished, else started, else was created. */
const runTime = (run: AgentTask) => time(run.completed_at) || time(run.started_at) || time(run.created_at);

export function latestRun(runs: readonly AgentTask[]): AgentTask | undefined {
  return runs.reduce<AgentTask | undefined>(
    (latest, run) => (!latest || time(run.created_at) > time(latest.created_at) ? run : latest),
    undefined,
  );
}

function openQuestion(signals: WorkCardSignals): boolean {
  // The timeline is the record; the notification is all there is until it is read.
  if (signals.timeline) {
    return signals.timeline.some((entry) => !!entry.question && !entry.question_answered_at && !entry.question_dismissed && !entry.deleted_at);
  }
  return !!signals.inbox?.some((item) => item.type === "agent_question" && !item.archived && !item.settled_at);
}

/** The failed run nothing has superseded, from the best source available. */
function failure(signals: WorkCardSignals): { failed: boolean; run?: AgentTask } {
  if (signals.runs) {
    const run = latestRun(signals.runs);
    return { failed: run?.status === "failed", run };
  }
  const outcome = signals.lastOutcome;
  if (outcome?.status === "failed") return { failed: true, run: outcome };
  const outcomeAt = outcome ? runTime(outcome) : 0;
  const notified = signals.inbox?.some(
    (item) => item.type === "task_failed" && !item.archived && !item.settled_at && time(item.created_at) > outcomeAt,
  );
  const unread = signals.unread?.outcome === "failed" && time(signals.unread.created_at) >= outcomeAt;
  return { failed: !!notified || unread };
}

const checksFailed = (pr: GitHubPullRequest) =>
  pr.snapshot_available !== false && (pr.checks_rollup === "failure" || pr.checks_rollup === "error");

const isOpenPullRequest = (pr: Pick<GitHubPullRequest, "state"> | IssuePullRequestSummary) =>
  pr.state !== "merged" && pr.state !== "closed";

/** Every linked pull request that was not abandoned has been merged. */
export function isMergedWork(pullRequests: readonly { state: string }[] | undefined): boolean {
  if (!pullRequests) return false;
  return pullRequests.some((pr) => pr.state === "merged") &&
    pullRequests.every((pr) => pr.state === "merged" || pr.state === "closed");
}

export function workCardState(issue: Issue, signals: WorkCardSignals): WorkCardState {
  const of = (kind: WorkCardStateKind, run?: AgentTask): WorkCardState => ({
    kind,
    tone: TONES[kind],
    ...(run ? { run } : {}),
  });
  const category = issueStatusCategory(issue);
  if (category === "done" || category === "closed") {
    return of(isMergedWork(signals.pullRequests) ? "merged" : "done");
  }

  const running = signals.activeRuns.find((run) => run.status === "running");
  if (running) return of("working", running);
  if (openQuestion(signals)) return of("question");
  const held = signals.activeRuns.find(isHeldRun);
  if (held) return of("held", held);
  if (signals.activeRuns.length > 0) return of("queued", signals.activeRuns[0]);

  const failed = failure(signals);
  if (failed.failed) return of("run_failed", failed.run);
  const openPullRequests = signals.pullRequestDetails?.filter(isOpenPullRequest) ?? [];
  if (openPullRequests.some(checksFailed)) return of("checks_failed");
  // Merged work is done as far as the tree goes, even if nobody closed the issue.
  if (isMergedWork(signals.pullRequests)) return of("merged");
  if (issue.status === "blocked") return of("blocked");
  if (openPullRequests.length > 0 && openPullRequests.every((pr) => pr.merge_state_status === "clean" && pr.snapshot_available !== false)) {
    return of("ready_to_merge");
  }
  if (issue.status === "in_review") return of("ready_for_review");

  const last = signals.runs ? latestRun(signals.runs) : signals.lastOutcome;
  if (last?.status === "cancelled") return of("stopped", last);
  if (last?.status === "completed") return of("agent_done", last);
  if (issue.assignee_type === "agent" || issue.assignee_type === "squad") {
    return of(category === "started" ? "in_progress" : "not_started");
  }
  return of("no_agent");
}

/** States that stand still until a person does something. */
const NEEDS_A_PERSON: ReadonlySet<WorkCardStateKind> = new Set([
  "question",
  "held",
  "run_failed",
  "checks_failed",
  "fix_first",
  "review_outdated",
  "tests_unchecked",
  "ready_to_merge",
  "ready_for_review",
]);

/**
 * Whether the card waits for this viewer: it needs a person, and the issue is
 * theirs (they created, requested or hold it, or their agent works on it), or
 * the server notified them about it.
 */
export function waitsForViewer(
  issue: Issue,
  state: WorkCardState,
  viewer: { userId: string | undefined; ownAgentIds: ReadonlySet<string>; notified: boolean },
): boolean {
  if (!viewer.userId || !NEEDS_A_PERSON.has(state.kind)) return false;
  // Only the person the run names can verify it.
  if (state.kind === "held") return state.run?.needs_verification_from === viewer.userId;
  return (
    viewer.notified ||
    issue.creator_id === viewer.userId ||
    issue.requester_id === viewer.userId ||
    issue.assignee_id === viewer.userId ||
    (issue.assignee_type === "agent" && !!issue.assignee_id && viewer.ownAgentIds.has(issue.assignee_id))
  );
}

/** Added plus removed lines over every pull request, or null when none reports them. */
export function changedLines(pullRequests: readonly GitHubPullRequest[] | undefined): number | null {
  const total = (pullRequests ?? []).reduce((sum, pr) => sum + (pr.additions ?? 0) + (pr.deletions ?? 0), 0);
  return total > 0 ? total : null;
}

/** Added lines over every pull request that was not abandoned, or null when none reports them. */
export function addedLines(pullRequests: readonly GitHubPullRequest[] | undefined): number | null {
  const total = (pullRequests ?? []).reduce((sum, pr) => sum + (pr.state === "closed" ? 0 : (pr.additions ?? 0)), 0);
  return total > 0 ? total : null;
}

/** Line thickness: thin without a diff, then slowly thicker with its size. */
export function lineWidth(changed: number | null): number {
  return changed === null ? 3 : 2.4 + Math.min(8, Math.sqrt(changed) / 3.2);
}

/** The newest comment a person would read as the last message. */
export function lastMessage(timeline: readonly TimelineEntry[] | undefined): TimelineEntry | undefined {
  return timeline?.reduce<TimelineEntry | undefined>((latest, entry) => {
    if (entry.type !== "comment" || entry.deleted_at || !entry.content?.trim()) return latest;
    return !latest || time(entry.created_at) >= time(latest.created_at) ? entry : latest;
  }, undefined);
}
