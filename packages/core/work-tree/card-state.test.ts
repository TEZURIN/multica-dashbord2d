// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AgentTask, GitHubPullRequest, InboxItem, Issue, IssuePullRequestSummary, TimelineEntry } from "../types";
import {
  addedLines,
  changedLines,
  isMergedWork,
  lastMessage,
  lineWidth,
  waitsForViewer,
  workCardState,
  type WorkCardSignals,
} from "./card-state";

const issue = (patch: Partial<Issue> = {}) =>
  ({
    id: "i",
    status: "in_progress",
    assignee_type: "agent",
    assignee_id: "agent-1",
    creator_type: "member",
    creator_id: "me",
    ...patch,
  }) as Issue;
const run = (status: AgentTask["status"], minute: number, patch: Partial<AgentTask> = {}) =>
  ({ id: `run-${minute}`, status, created_at: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`, ...patch }) as AgentTask;
const notice = (type: string, minute = 0) =>
  ({ type, archived: false, created_at: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z` }) as InboxItem;
const pr = (patch: Partial<GitHubPullRequest>) => ({ state: "open", ...patch }) as GitHubPullRequest;
const entry = (patch: Partial<TimelineEntry>) =>
  ({ type: "comment", created_at: "2026-01-01T00:00:00Z", content: "hi", ...patch }) as TimelineEntry;

const kind = (signals: Partial<WorkCardSignals>, patch?: Partial<Issue>) =>
  workCardState(issue(patch), { activeRuns: [], ...signals }).kind;

describe("workCardState", () => {
  it("names what the agent is doing", () => {
    const running = run("running", 1);
    expect(workCardState(issue(), { activeRuns: [run("queued", 2), running] })).toMatchObject({ kind: "working", run: running });
    expect(kind({ activeRuns: [run("queued", 1)] })).toBe("queued");
    expect(kind({ activeRuns: [run("deferred", 1, { needs_verification_from: "me" })] })).toBe("held");
    expect(kind({})).toBe("in_progress");
    expect(kind({}, { status: "todo" })).toBe("not_started");
    expect(kind({ lastOutcome: run("completed", 1) })).toBe("agent_done");
    expect(kind({}, { assignee_type: null, assignee_id: null })).toBe("no_agent");
  });

  it("asks for an answer until the timeline shows one", () => {
    expect(kind({ inbox: [notice("agent_question")] })).toBe("question");
    const question = { text: "Which?" } as unknown as TimelineEntry["question"];
    expect(kind({ timeline: [entry({ question })] })).toBe("question");
    expect(
      kind({
        inbox: [notice("agent_question")],
        timeline: [entry({ question, question_answered_at: "2026-01-01T00:01:00Z" })],
      }),
    ).toBe("in_progress");
  });

  it("shows a failure until a newer run replaces it", () => {
    expect(kind({ lastOutcome: run("failed", 1) })).toBe("run_failed");
    expect(kind({ lastOutcome: run("failed", 1), activeRuns: [run("running", 2)] })).toBe("working");
    expect(kind({ runs: [run("completed", 2), run("failed", 1)] })).toBe("agent_done");
    expect(kind({ inbox: [notice("task_failed", 5)] })).toBe("run_failed");
    expect(
      kind({ inbox: [notice("task_failed", 5)], lastOutcome: run("completed", 9) }),
    ).toBe("agent_done");
  });

  it("says stopped only when the last run was cancelled", () => {
    const cancelled = run("cancelled", 3);
    expect(workCardState(issue(), { activeRuns: [], runs: [run("completed", 1), cancelled] })).toEqual({
      kind: "stopped",
      tone: "muted",
      run: cancelled,
    });
  });

  it("reads pull request checks, and calls nothing ready that it cannot see", () => {
    expect(kind({ pullRequestDetails: [pr({ checks_rollup: "failure" })] })).toBe("checks_failed");
    expect(kind({ pullRequestDetails: [pr({ merge_state_status: "clean" })] })).toBe("ready_to_merge");
    expect(kind({ pullRequestDetails: [pr({ merge_state_status: "clean", snapshot_available: false })] })).toBe("in_progress");
    expect(kind({}, { status: "in_review" })).toBe("ready_for_review");
  });

  it("separates merged work from work that was only closed as done", () => {
    const pullRequests = [{ state: "merged" }, { state: "closed" }] as IssuePullRequestSummary[];
    expect(kind({ pullRequests }, { status: "done" })).toBe("merged");
    expect(kind({}, { status: "done" })).toBe("done");
    expect(kind({ pullRequests }, { status: "in_review" })).toBe("merged");
    expect(kind({ pullRequests, activeRuns: [run("running", 1)] })).toBe("working");
    expect(isMergedWork([{ state: "merged" }, { state: "open" }])).toBe(false);
    expect(isMergedWork([{ state: "closed" }])).toBe(false);
  });
});

describe("waitsForViewer", () => {
  const viewer = { userId: "me", ownAgentIds: new Set(["mine"]), notified: false };
  const failed = workCardState(issue(), { activeRuns: [], lastOutcome: run("failed", 1) });

  it("covers the viewer's own work and what they were notified about", () => {
    expect(waitsForViewer(issue(), failed, viewer)).toBe(true);
    const theirs = issue({ creator_id: "other" });
    expect(waitsForViewer(theirs, failed, viewer)).toBe(false);
    expect(waitsForViewer(theirs, failed, { ...viewer, notified: true })).toBe(true);
    expect(waitsForViewer(issue({ creator_id: "other", assignee_id: "mine" }), failed, viewer)).toBe(true);
  });

  it("never lists work that goes on by itself", () => {
    expect(waitsForViewer(issue(), workCardState(issue(), { activeRuns: [run("running", 1)] }), viewer)).toBe(false);
  });

  it("asks only the named person to verify a run", () => {
    const held = workCardState(issue(), { activeRuns: [run("deferred", 1, { needs_verification_from: "other" })] });
    expect(waitsForViewer(issue(), held, viewer)).toBe(false);
  });
});

it("draws a thicker line for a larger diff and a thin one without any", () => {
  expect(changedLines([pr({})])).toBeNull();
  expect(changedLines([pr({ additions: 3, deletions: 1 })])).toBe(4);
  expect(addedLines([pr({ additions: 3, deletions: 1 }), pr({ additions: 9, state: "closed" })])).toBe(3);
  expect(addedLines([pr({})])).toBeNull();
  expect(lineWidth(null)).toBeLessThan(lineWidth(400));
  expect(lineWidth(1e9)).toBeLessThanOrEqual(10.4);
});

it("finds the newest comment, past activity and deleted comments", () => {
  const newest = entry({ id: "b", created_at: "2026-01-01T00:02:00Z" });
  expect(
    lastMessage([
      entry({ id: "a" }),
      newest,
      entry({ id: "c", type: "activity", created_at: "2026-01-01T00:03:00Z" }),
      entry({ id: "d", deleted_at: "2026-01-01T00:05:00Z", created_at: "2026-01-01T00:04:00Z" }),
    ]),
  ).toBe(newest);
});
