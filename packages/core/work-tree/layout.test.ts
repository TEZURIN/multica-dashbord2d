// @vitest-environment node
import { describe, expect, it } from "vitest";
import { WORK_TREE_METRICS as M, layoutWorkTree, resolveContainers, type TreeCardInput } from "./layout";

const card = (id: string, parentId: string | null = null, sourceIds?: string[]): TreeCardInput => ({
  id,
  parentId,
  ...(sourceIds ? { sourceIds } : {}),
});
const at = (layout: ReturnType<typeof layoutWorkTree>, id: string) => layout.cards.get(id)!;

/** No two visible cards may cover each other. */
function expectNoOverlap(layout: ReturnType<typeof layoutWorkTree>) {
  const cards = layout.visible.map((id) => at(layout, id));
  for (const [i, a] of cards.entries()) {
    for (const b of cards.slice(i + 1)) {
      const apart =
        a.x + M.cardWidth <= b.x || b.x + M.cardWidth <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      expect(apart, `${a.id} covers ${b.id}`).toBe(true);
    }
  }
}

describe("layoutWorkTree", () => {
  it("leaves room for the next release under an empty tree", () => {
    const layout = layoutWorkTree({ cards: [] });
    expect(layout.visible).toEqual([]);
    expect(layout.nextReleaseY).toBe(M.rootHeight + M.gapY);
  });

  it("grows downwards, with sub-tasks centred under their task", () => {
    const layout = layoutWorkTree({ cards: [card("a"), card("a1", "a"), card("a2", "a")] });
    const a = at(layout, "a");
    expect(a.x).toBe(-M.cardWidth / 2);
    expect(a.y).toBe(M.rootHeight + M.gapY);
    expect(at(layout, "a1").y).toBe(a.y + a.height + M.gapY);
    expect((at(layout, "a1").x + at(layout, "a2").x) / 2).toBe(a.x);
    expect(layout.nextReleaseY).toBeGreaterThan(at(layout, "a1").y + a.height);
    expect(a.descendants).toEqual(["a1", "a2"]);
    expect(at(layout, "a1").ancestors).toEqual(["a"]);
  });

  it("keeps cards apart in an uneven tree", () => {
    const cards = [card("a"), card("b"), card("c")];
    for (let i = 0; i < 5; i++) cards.push(card(`a${i}`, "a"), card(`a${i}x`, `a${i}`), card(`a${i}y`, `a${i}`));
    expectNoOverlap(layoutWorkTree({ cards }));
  });

  it("wraps many top-level tasks into bands", () => {
    const layout = layoutWorkTree({ cards: Array.from({ length: 40 }, (_, i) => card(`t${i}`)) });
    expect(layout.bounds.right - layout.bounds.left).toBeLessThanOrEqual(M.maxRowWidth);
    expect(new Set(layout.visible.map((id) => at(layout, id).y)).size).toBeGreaterThan(1);
    expectNoOverlap(layout);
  });

  it("folds a branch into its card", () => {
    const cards = [card("a"), card("b", "a"), card("c", "b"), card("d")];
    const layout = layoutWorkTree({ cards, folded: new Set(["a", "b"]) });
    expect(layout.visible).toEqual(["a", "d"]);
    expect(at(layout, "a").height).toBe(M.foldedHeight);
    expect(at(layout, "c")).toMatchObject({ foldedInto: "a", x: at(layout, "a").x, y: at(layout, "a").y });
  });

  it("ignores a fold on a card without sub-tasks", () => {
    expect(at(layoutWorkTree({ cards: [card("a")], folded: new Set(["a"]) }), "a").height).toBe(M.cardHeight);
  });

  it("moves a dragged card with everything below it, and nothing else", () => {
    const cards = [card("a"), card("b", "a"), card("c", "b"), card("d")];
    const before = layoutWorkTree({ cards });
    const after = layoutWorkTree({ cards, offsets: { a: { x: 50, y: 20 }, b: { x: -5, y: 1 } } });
    const moved = (id: string) => ({ x: at(after, id).x - at(before, id).x, y: at(after, id).y - at(before, id).y });
    expect(moved("a")).toEqual({ x: 50, y: 20 });
    expect(moved("b")).toEqual({ x: 45, y: 21 });
    expect(moved("c")).toEqual({ x: 45, y: 21 });
    expect(moved("d")).toEqual({ x: 0, y: 0 });
  });

  it("keeps the next release below a card dragged down", () => {
    const layout = layoutWorkTree({ cards: [card("a")], offsets: { a: { x: 0, y: 900 } } });
    expect(layout.nextReleaseY).toBe(at(layout, "a").y + M.cardHeight + M.gapY);
  });
});

describe("cards with several sources", () => {
  it("hangs the joined card below all of its sources", () => {
    const layout = layoutWorkTree({ cards: [card("a"), card("b"), card("c"), card("pr", null, ["a", "c"])] });
    const pr = at(layout, "pr");
    expect(pr.y).toBe(at(layout, "a").y + M.cardHeight + M.gapY);
    expect((at(layout, "a").x + at(layout, "c").x) / 2).toBe(pr.x);
    expect(pr.ancestors).toEqual([]);
    expectNoOverlap(layout);
  });

  it("goes below the deepest source and stays inside the task the sources share", () => {
    const cards = [card("a"), card("a1", "a"), card("a2", "a"), card("deep", "a1"), card("pr", null, ["a1", "a2"])];
    const layout = layoutWorkTree({ cards });
    expect(resolveContainers(cards).get("pr")).toBe("a");
    expect(at(layout, "pr").y).toBeGreaterThan(at(layout, "deep").y + M.cardHeight);
    expect(layoutWorkTree({ cards, folded: new Set(["a"]) }).visible).toEqual(["a"]);
    expectNoOverlap(layout);
  });

  it("joins joined cards again", () => {
    const layout = layoutWorkTree({
      cards: [card("a"), card("b"), card("c"), card("ab", null, ["a", "b"]), card("all", null, ["ab", "c"])],
    });
    expect(at(layout, "all").y).toBeGreaterThan(at(layout, "ab").y);
    expectNoOverlap(layout);
  });

  it("accepts a single source and sources that are gone", () => {
    const layout = layoutWorkTree({ cards: [card("a"), card("one", null, ["a", "gone"]), card("none", null, ["gone"])] });
    expect(at(layout, "one").y).toBeGreaterThan(at(layout, "a").y);
    expect(layout.visible).toHaveLength(3);
    expectNoOverlap(layout);
  });
});

describe("bad data", () => {
  it.each([
    ["an unknown parent", [card("a", "gone")]],
    ["a card inside itself", [card("a", "a")]],
    ["parents in a circle", [card("a", "b"), card("b", "c"), card("c", "a"), card("d", "a")]],
    ["joins in a circle", [card("a", null, ["b"]), card("b", null, ["a"])]],
  ])("still places every card with %s", (_, cards) => {
    const layout = layoutWorkTree({ cards });
    expect(layout.visible).toHaveLength(cards.length);
    for (const id of layout.visible) expect(Number.isFinite(at(layout, id).x + at(layout, id).y)).toBe(true);
  });
});
