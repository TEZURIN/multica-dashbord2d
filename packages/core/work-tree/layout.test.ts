// @vitest-environment node
import { describe, expect, it } from "vitest";
import { WORK_TREE_METRICS as M, layoutWorkTree, partRows, resolveContainers, type TreeCardInput } from "./layout";

const card = (id: string, parentId: string | null = null, sourceIds?: string[]): TreeCardInput => ({
  id,
  parentId,
  ...(sourceIds ? { sourceIds } : {}),
});
const at = (layout: ReturnType<typeof layoutWorkTree>, id: string) => layout.cards.get(id)!;

/** No two visible cards may cover each other, except a frame its own parts. */
function expectNoOverlap(layout: ReturnType<typeof layoutWorkTree>) {
  const cards = layout.visible.map((id) => at(layout, id));
  for (const [i, a] of cards.entries()) {
    for (const b of cards.slice(i + 1)) {
      if (a.frame === b.id || b.frame === a.id) continue;
      const apart =
        a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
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

  it("shows a task with parts as one card", () => {
    const layout = layoutWorkTree({ cards: [card("a"), card("a1", "a"), card("a1x", "a1"), card("b")] });
    expect(layout.visible).toEqual(["a", "b"]);
    expect(layout.open).toBeNull();
    expect(at(layout, "a")).toMatchObject({ y: M.rootHeight + M.gapY, width: M.cardWidth, foldedInto: null });
    expect(at(layout, "a").descendants).toEqual(["a1", "a1x"]);
    expect(at(layout, "a1x")).toMatchObject({ foldedInto: "a", ancestors: ["a1", "a"], x: at(layout, "a").x });
  });

  it("wraps many top-level tasks into bands", () => {
    const layout = layoutWorkTree({ cards: Array.from({ length: 40 }, (_, i) => card(`t${i}`)) });
    expect(layout.bounds.right - layout.bounds.left).toBeLessThanOrEqual(M.maxRowWidth);
    expect(new Set(layout.visible.map((id) => at(layout, id).y)).size).toBeGreaterThan(1);
    expectNoOverlap(layout);
  });

  it("moves a dragged card and nothing else", () => {
    const cards = [card("a"), card("b")];
    const before = layoutWorkTree({ cards });
    const after = layoutWorkTree({ cards, offsets: { a: { x: 50, y: 20 } } });
    expect(at(after, "a")).toMatchObject({ x: at(before, "a").x + 50, y: at(before, "a").y + 20 });
    expect(at(after, "b")).toMatchObject({ x: at(before, "b").x, y: at(before, "b").y });
  });

  it("keeps the next release below a card dragged down", () => {
    const layout = layoutWorkTree({ cards: [card("a")], offsets: { a: { x: 0, y: 900 } } });
    expect(layout.nextReleaseY).toBe(at(layout, "a").y + M.cardHeight + M.gapY);
  });
});

describe("an open card", () => {
  const cards: TreeCardInput[] = [
    card("before"),
    card("a"),
    { ...card("a1", "a"), height: 104 },
    { ...card("a2", "a"), after: ["a1"] },
    { ...card("a3", "a"), after: ["a1"] },
    card("a2x", "a2"),
    card("next"),
  ];

  it("holds its parts in order, and the neighbours move aside", () => {
    const closed = layoutWorkTree({ cards });
    const layout = layoutWorkTree({ cards, open: "a" });
    expect(layout.open).toBe("a");
    // One level only: what is in a part stays in it.
    expect(layout.visible).toEqual(["before", "a", "a1", "a2", "a3", "next"]);
    expect(at(layout, "a2x").foldedInto).toBe("a2");
    expect(layout.links).toEqual([{ from: "a1", to: "a2" }, { from: "a1", to: "a3" }]);
    const frame = at(layout, "a");
    for (const id of ["a1", "a2", "a3"]) {
      const part = at(layout, id);
      expect(part.frame).toBe("a");
      expect(part.x).toBeGreaterThanOrEqual(frame.x + M.framePad);
      expect(part.x + part.width).toBeLessThanOrEqual(frame.x + frame.width - M.framePad);
      expect(part.y).toBeGreaterThanOrEqual(frame.y + M.frameHeader);
      expect(part.y + part.height).toBeLessThan(frame.y + frame.height);
    }
    expect(at(layout, "a2").y).toBe(at(layout, "a1").y + 104 + M.frameGapY);
    expect(at(layout, "a3").y).toBe(at(layout, "a2").y);
    expect(at(layout, "before").x).toBeLessThan(at(closed, "before").x);
    expect(at(layout, "next").x).toBeGreaterThan(at(closed, "next").x);
    expect(layout.nextReleaseY).toBeGreaterThan(closed.nextReleaseY);
    expectNoOverlap(layout);
  });

  it("takes as many parts side by side as there is room for", () => {
    const layout = layoutWorkTree({ cards, open: "a", columns: 1 });
    expect(at(layout, "a").width).toBe(M.frameWidth);
    expect(at(layout, "a3").y).toBeGreaterThan(at(layout, "a2").y);
    expectNoOverlap(layout);
  });

  it("takes its parts along when it is dragged", () => {
    const before = layoutWorkTree({ cards, open: "a" });
    const after = layoutWorkTree({ cards, open: "a", offsets: { a: { x: 30, y: 9 }, a1: { x: 500, y: 500 } } });
    for (const id of ["a", "a1", "a3"]) {
      expect(at(after, id)).toMatchObject({ x: at(before, id).x + 30, y: at(before, id).y + 9 });
    }
  });

  it.each(["before", "a2", "gone"])("stays closed when it has nothing to show or is a part itself: %s", (open) => {
    expect(layoutWorkTree({ cards, open })).toMatchObject({ open: null, visible: ["before", "a", "next"] });
  });
});

describe("shared pull requests", () => {
  it("hold what they are made of", () => {
    const cards = [card("a"), card("b"), card("c"), { ...card("pr", null, ["a", "c"]), after: ["a", "c"] }];
    expect(layoutWorkTree({ cards }).visible).toEqual(["b", "pr"]);
    const layout = layoutWorkTree({ cards, open: "pr" });
    expect(layout.visible).toEqual(["a", "b", "c", "pr"]);
    expect(at(layout, "a").frame).toBe("pr");
    expectNoOverlap(layout);
  });

  it("stay inside the task all of their parts belong to, after those parts", () => {
    const cards = [card("a"), card("a1", "a"), card("a2", "a"), { ...card("pr", null, ["a1", "a2"]), after: ["a1", "a2"] }];
    expect(resolveContainers(cards).get("pr")).toBe("a");
    const layout = layoutWorkTree({ cards, open: "a" });
    expect(at(layout, "pr").y).toBeGreaterThan(at(layout, "a1").y);
    expect(layout.links).toEqual([{ from: "a1", to: "pr" }, { from: "a2", to: "pr" }]);
  });

  it("leave a task with parts of its own where it is, and show it while open", () => {
    const cards = [card("big"), card("big1", "big"), card("b"), card("pr", null, ["big", "b"])];
    expect(layoutWorkTree({ cards }).visible).toEqual(["big", "pr"]);
    const layout = layoutWorkTree({ cards, open: "pr" });
    expect(at(layout, "big").frame).toBe("pr");
    expect(at(layout, "big1").foldedInto).toBe("big");
    expectNoOverlap(layout);
  });

  it("can be combined again", () => {
    const cards = [card("a"), card("b"), card("c"), card("ab", null, ["a", "b"]), card("all", null, ["ab", "c"])];
    expect(layoutWorkTree({ cards }).visible).toEqual(["all"]);
    const layout = layoutWorkTree({ cards, open: "all" });
    expect(layout.visible).toEqual(["c", "ab", "all"]);
    expect(at(layout, "a").foldedInto).toBe("ab");
  });

  it("accept a single source and sources that are gone", () => {
    const layout = layoutWorkTree({ cards: [card("a"), card("one", null, ["a", "gone"]), card("none", null, ["gone"])] });
    expect(layout.visible).toContain("one");
    expect(layout.visible).toContain("none");
    expectNoOverlap(layout);
  });
});

describe("partRows", () => {
  it("puts every part below what it comes after, also through a third one", () => {
    const part = (id: string, ...after: string[]) => ({ id, after });
    expect(partRows([part("c", "b", "a"), part("a"), part("b", "a"), part("d", "gone")])).toEqual([["a", "d"], ["b"], ["c"]]);
  });

  it("places parts that wait for each other", () => {
    const rows = partRows([{ id: "a", after: ["b"] }, { id: "b", after: ["a"] }]);
    expect(rows.flat().sort()).toEqual(["a", "b"]);
  });
});

describe("bad data", () => {
  it.each([
    ["an unknown parent", [card("a", "gone")]],
    ["a card inside itself", [card("a", "a")]],
    ["parents in a circle", [card("a", "b"), card("b", "c"), card("c", "a"), card("d", "a")]],
    ["joins in a circle", [card("a", null, ["b"]), card("b", null, ["a"])]],
  ])("still places every card with %s", (_, cards) => {
    for (const open of [null, "a", "b"]) {
      const layout = layoutWorkTree({ cards, open });
      expect(layout.visible.length).toBeGreaterThan(0);
      for (const { id } of cards) expect(Number.isFinite(at(layout, id).x + at(layout, id).y)).toBe(true);
    }
  });
});
