import type { AgentWorkRole, GitHubPullRequest, Issue } from "../types";
import { REVIEW_TONES, type WorkCardTone, type WorkReviewStateKind } from "./card-state";

/** Where a reviewer records what it found on a pull request: in the issue's metadata. */
export const reviewKey = (pullRequestId: string) => `review.${pullRequestId}`;

export type WorkReview =
  | { kind: "none" }
  /** There are commits nobody reviewed. */
  | { kind: "outdated" }
  | { kind: "merge" }
  /** Nothing to fix was found, but the tests could not be run. */
  | { kind: "unchecked" }
  /** So many things have to be fixed first. */
  | { kind: "fix"; findings: number };

/** An agent has the role a person gave it. A role this version does not know is none. */
export const hasWorkRole = (agent: { work_role?: string }, role: AgentWorkRole) => agent.work_role === role;

/** "merge <commit>", "unchecked <commit>" or "fix <number> <commit>", as the reviewer was asked to write it. */
function verdict(value: unknown): { findings: number; checked: boolean; commit: string } | null {
  const found = typeof value === "string" ? /^(merge|unchecked|fix (\d{1,3})) ([0-9a-f]{7,64})$/i.exec(value.trim()) : null;
  return (
    found && {
      findings: found[2] === undefined ? 0 : Math.max(1, Number(found[2])),
      checked: found[1]!.toLowerCase() !== "unchecked",
      commit: found[3]!.toLowerCase(),
    }
  );
}

/**
 * What the reviews of these pull requests say together. A review counts only
 * for the very commit it names. Null while the newest commits are not read.
 */
export function workReview(
  metadata: Issue["metadata"] | undefined,
  pullRequestIds: readonly string[],
  details: readonly Pick<GitHubPullRequest, "id" | "head_sha">[] | undefined,
): WorkReview | null {
  const verdicts = pullRequestIds.map((id) => ({ id, found: verdict(metadata?.[reviewKey(id)]) }));
  if (verdicts.every(({ found }) => !found)) return { kind: "none" };
  if (!details) return null;
  const heads = new Map(details.map((pr) => [pr.id, pr.head_sha?.toLowerCase()]));
  const current = verdicts.flatMap(({ id, found }) => (found && heads.get(id)?.startsWith(found.commit) ? [found] : []));
  const findings = current.reduce((sum, found) => sum + found.findings, 0);
  if (findings > 0) return { kind: "fix", findings };
  if (current.length < pullRequestIds.length) return { kind: "outdated" };
  return { kind: current.every((found) => found.checked) ? "merge" : "unchecked" };
}

/**
 * The state of a card that is ready as far as GitHub goes, corrected by its
 * review: work with findings, with newer commits, or that nothing tested is not
 * ready. Any other state says more than a review and stays.
 */
export function reviewedState<S extends { kind: string; tone: WorkCardTone }>(
  state: S,
  review: WorkReview | null,
  details: readonly Pick<GitHubPullRequest, "state" | "checks_total" | "checks_rollup">[] | undefined,
): S | { kind: WorkReviewStateKind; tone: WorkCardTone } {
  if (state.kind !== "ready_to_merge" && state.kind !== "ready_for_review") return state;
  const as = (kind: WorkReviewStateKind) => ({ kind, tone: REVIEW_TONES[kind] });
  switch (review?.kind) {
    case "fix":
      return as("fix_first");
    case "outdated":
      return as("review_outdated");
    case "unchecked":
      return as("tests_unchecked");
    case "none": {
      // Without a single check, "ready to merge" would only mean "no conflicts".
      const open = details?.filter((pr) => pr.state !== "merged" && pr.state !== "closed") ?? [];
      const untested = open.some((pr) => !pr.checks_rollup && (pr.checks_total ?? 0) === 0);
      return state.kind === "ready_to_merge" && untested ? as("tests_unchecked") : state;
    }
  }
  return state;
}
