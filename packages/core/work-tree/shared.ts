import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { githubKeys } from "../github/queries";
import type { WorkShared } from "../types";
import { REVIEW_TONES, type WorkCardTone, type WorkReviewStateKind } from "./card-state";
import { workKeys } from "./releases";

/** The server refuses more. */
export const MAX_SHARED_SOURCES = 10;

export const workSharedOptions = (wsId: string) =>
  queryOptions({
    queryKey: workKeys.shared(wsId),
    queryFn: () => api.listWorkShared(),
    enabled: !!wsId,
  });

function useSharedMutation<TInput, TResult>(wsId: string, mutationFn: (input: TInput) => Promise<TResult>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    // The dialog closes on the answer, so the tree must have caught up by then.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: githubKeys.pullRequestSummaries(wsId) });
      return client.invalidateQueries({ queryKey: workKeys.tree(wsId) });
    },
  });
}

export const useCombineWork = (wsId: string) =>
  useSharedMutation(wsId, (pullRequestIds: readonly string[]) => api.combineWork(pullRequestIds));

export const useChangeWorkShared = (wsId: string) =>
  useSharedMutation(wsId, ({ id, action }: { id: string; action: "update" | "split" }) => api.changeWorkShared(id, action));

export type WorkSharedStateKind =
  | WorkReviewStateKind
  | "merged"
  | "checks_failed"
  | "conflict"
  /** A source has commits it does not hold yet. */
  | "outdated"
  | "checks_running"
  | "ready_to_merge"
  /** Open, and GitHub has not said more. */
  | "ready_for_review";

const TONES: Record<WorkSharedStateKind, WorkCardTone> = {
  ...REVIEW_TONES,
  merged: "ok",
  checks_failed: "bad",
  conflict: "bad",
  outdated: "ask",
  checks_running: "line",
  ready_to_merge: "ok",
  ready_for_review: "muted",
};

const isOpen = ({ pull_request: pr }: WorkShared) => pr.state !== "merged" && pr.state !== "closed";

/** What the card of a shared pull request says about it, in one phrase. */
export function workSharedState(shared: WorkShared): { kind: WorkSharedStateKind; tone: WorkCardTone } {
  const { pull_request: pr } = shared;
  const read = pr.snapshot_available !== false;
  const kind: WorkSharedStateKind = !isOpen(shared)
    ? "merged"
    : read && (pr.checks_rollup === "failure" || pr.checks_rollup === "error")
      ? "checks_failed"
      : read && pr.mergeable === "conflicting"
        ? "conflict"
        : shared.sources.some((source) => source.outdated)
          ? "outdated"
          : read && (pr.checks_running ?? 0) > 0
            ? "checks_running"
            : read && pr.merge_state_status === "clean"
              ? "ready_to_merge"
              : "ready_for_review";
  return { kind, tone: TONES[kind] };
}

/** The outermost open shared pull request each source is in, by pull request id. */
export function openSharedOf(list: readonly WorkShared[]): Map<string, WorkShared> {
  const direct = new Map<string, WorkShared>();
  for (const shared of list) {
    if (isOpen(shared)) for (const source of shared.sources) direct.set(source.pull_request_id, shared);
  }
  const outermost = new Map<string, WorkShared>();
  for (const [id, first] of direct) {
    let top = first;
    const seen = new Set([id]);
    for (let next = direct.get(top.pull_request.id); next && !seen.has(top.pull_request.id); next = direct.get(top.pull_request.id)) {
      seen.add(top.pull_request.id);
      top = next;
    }
    outermost.set(id, top);
  }
  return outermost;
}

/** A pull request to combine: one of an issue, or a shared one. */
export interface CombinePart {
  id: string;
  number: number;
  title: string;
  provider: string;
  repo_owner: string;
  repo_name: string;
}

export type CombineProblem = "nothing_open" | "together" | "provider" | "repository" | "too_many";

/**
 * What combining two sets of pull requests would take, each already lifted to
 * the shared pull request it is in, or why it cannot be done.
 */
export function planCombine(from: readonly CombinePart[], onto: readonly CombinePart[]): { parts: CombinePart[]; problem?: CombineProblem } {
  const parts = [...new Map([...from, ...onto].map((part) => [part.id, part])).values()].sort((a, b) => a.number - b.number);
  const repo = (part: CombinePart) => `${part.repo_owner}/${part.repo_name}`.toLowerCase();
  const problem: CombineProblem | undefined =
    from.length === 0 || onto.length === 0
      ? "nothing_open"
      : parts.length < 2
        ? "together"
        : parts.some((part) => part.provider !== "github")
          ? "provider"
          : parts.some((part) => repo(part) !== repo(parts[0]!))
            ? "repository"
            : parts.length > MAX_SHARED_SOURCES
              ? "too_many"
              : undefined;
  return { parts, ...(problem ? { problem } : {}) };
}
