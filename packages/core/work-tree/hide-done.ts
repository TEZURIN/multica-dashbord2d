import { resolveContainers, type TreeCardInput } from "./layout";

/**
 * The cards to leave out of the tree when finished work is hidden. One with
 * unfinished work inside it, at any depth, stays as the context of that work.
 */
export function doneCards(cards: readonly TreeCardInput[], isDone: (id: string) => boolean): Set<string> {
  const containers = resolveContainers(cards);
  const hidden = new Set(cards.map((card) => card.id));
  for (const { id } of cards) {
    if (isDone(id)) continue;
    for (let keep: string | null = id; keep !== null; keep = containers.get(keep) ?? null) hidden.delete(keep);
  }
  return hidden;
}
