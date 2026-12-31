import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import type { WorkClash } from "../types";
import { workKeys } from "./releases";

/** Open pull requests that change the same place. The server compares them on GitHub. */
export const workClashesOptions = (wsId: string) =>
  queryOptions({
    queryKey: workKeys.clashes(wsId),
    queryFn: () => api.listWorkClashes(),
    enabled: !!wsId,
  });

/** One side of a clash: a card, and its pull request that is meant. */
export interface ClashSide {
  cardId: string;
  pullRequestId: string;
}

export interface CardClash extends Omit<WorkClash, "pull_request_ids"> {
  id: string;
  sides: readonly [ClashSide, ClashSide];
}

/**
 * Clashes between cards. Two pull requests of one card are that card's own
 * business, and two cards get one line, the more certain one.
 */
export function clashesOfCards(clashes: readonly WorkClash[], cardsOf: ReadonlyMap<string, readonly string[]>): CardClash[] {
  const found = new Map<string, CardClash>();
  for (const { pull_request_ids: ids, ...clash } of clashes) {
    const [a, b] = ids.map((id) => cardsOf.get(id) ?? []);
    if (!a?.[0] || !b?.[0] || a.some((id) => b.includes(id))) continue;
    const sides = [
      { cardId: a[0], pullRequestId: ids[0]! },
      { cardId: b[0], pullRequestId: ids[1]! },
    ] as const;
    const id = [a[0], b[0]].sort().join(":");
    if (found.get(id)?.kind === "lines" || (found.has(id) && clash.kind === "file")) continue;
    found.set(id, { ...clash, id, sides });
  }
  return [...found.values()];
}

/** Which of two to merge first: the one that is ready, else the smaller one. */
export function mergeFirst<T extends { ready: boolean; changed: number | null }>(a: T, b: T): T {
  if (a.ready !== b.ready) return a.ready ? a : b;
  return (b.changed ?? Infinity) < (a.changed ?? Infinity) ? b : a;
}
