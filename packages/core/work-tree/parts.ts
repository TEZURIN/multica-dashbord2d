import type { Issue } from "../types";
import type { WorkCardState, WorkCardStateKind } from "./card-state";

/**
 * What each part of a task comes after, among the parts themselves: its
 * blockers, and everything in the stage before its own.
 */
export function partOrder(parts: readonly Pick<Issue, "id" | "stage" | "blocked_by">[]): Map<string, string[]> {
  const ids = new Set(parts.map((part) => part.id));
  const stages = [...new Set(parts.flatMap(({ stage }) => stage ?? []))].sort((a, b) => a - b);
  return new Map(
    parts.map(({ id, stage, blocked_by: blockers = [] }) => {
      const before = stage === null || stage === undefined ? undefined : stages[stages.indexOf(stage) - 1];
      const after = [
        ...blockers.map((blocker) => blocker.id).filter((other) => other !== id && ids.has(other)),
        ...(before === undefined ? [] : parts.filter((part) => part.stage === before).map((part) => part.id)),
      ];
      return [id, [...new Set(after)]];
    }),
  );
}

/** What a big card says about its parts: first whatever stands still until a person acts. */
const URGENCY: readonly WorkCardStateKind[] = [
  "question",
  "held",
  "run_failed",
  "checks_failed",
  "fix_first",
  "blocked",
  "review_outdated",
  "tests_unchecked",
  "ready_to_merge",
  "ready_for_review",
  "working",
  "queued",
  "stopped",
  "agent_done",
  "in_progress",
  "not_started",
  "no_agent",
  "merged",
  "done",
];

/** The state that needs attention first. Parts that wait for the viewer go before all others. */
export function mostUrgent<T extends { state: Pick<WorkCardState, "kind">; waits: boolean }>(parts: readonly T[]): T | undefined {
  const rank = ({ state, waits }: T) => URGENCY.indexOf(state.kind) + (waits ? 0 : URGENCY.length);
  return parts.reduce<T | undefined>((first, part) => (!first || rank(part) < rank(first) ? part : first), undefined);
}
