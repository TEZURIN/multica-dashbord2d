// @vitest-environment node
import { describe, expect, it } from "vitest";
import { WORK_TREE_METRICS as M, layoutWorkTree, type TreeCardInput, type TreeLayout, type TreeOffset } from "./layout";
import { LineObstacles, linePath, routeAround, type LinePoint } from "./lines";

/** Repeatable numbers, so a failing tree can be looked at again. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function randomTree(seed: number, size: number): TreeCardInput[] {
  const next = random(seed);
  return Array.from({ length: size }, (_, i) => ({
    id: `c${i}`,
    parentId: i > 0 && next() < 0.55 ? `c${Math.floor(next() * i)}` : null,
    ...(next() < 0.2 ? { height: 104 } : {}),
  }));
}

/** Every drawn line as "card: line" when it runs behind a card it does not connect. */
function linesBehindCards(layout: TreeLayout): string[] {
  const obstacles = new LineObstacles(
    layout.visible.map((id) => {
      const { x, y, height } = layout.cards.get(id)!;
      return { id, x, y, height, width: M.cardWidth };
    }),
  );
  const middle = (id: string) => layout.cards.get(id)!.x + M.cardWidth / 2;
  const behind: string[] = [];
  const check = (name: string, points: LinePoint[], ends: string[]) => {
    const box = obstacles.hit(points, new Set(ends));
    if (box) behind.push(`${name} behind ${box.id}`);
  };
  for (const id of layout.visible) {
    const card = layout.cards.get(id)!;
    const parent = card.ancestors[0];
    const above = parent ? layout.cards.get(parent)! : null;
    const start = above ? { x: middle(parent!), y: above.y + above.height } : { x: 0, y: M.rootHeight };
    const foot = { x: middle(id), y: card.y + card.height };
    check(`${id} branch`, [start, ...card.lines.branch, { x: middle(id), y: card.y }], parent ? [id, parent] : [id]);
    if (card.joinedBy) {
      const join = layout.cards.get(card.joinedBy)!;
      check(`${id} join`, [foot, ...card.lines.join, { x: middle(join.id), y: join.y }], [id, join.id]);
    } else if (!card.descendants.some((other) => layout.cards.get(other)!.foldedInto === null)) {
      check(`${id} release`, [foot, ...card.lines.release, { x: 0, y: layout.nextReleaseY }], [id]);
    }
  }
  return behind;
}

describe("lines of the tidy tree", () => {
  it.each([1, 2, 3, 4, 5, 6])("run behind no card, tree %i", (seed) => {
    for (const size of [6, 25, 60, 150]) {
      expect(linesBehindCards(layoutWorkTree({ cards: randomTree(seed * 97 + size, size) }))).toEqual([]);
    }
  });

  it("go straight from the release to a single row of cards", () => {
    const layout = layoutWorkTree({ cards: randomTree(3, 1) });
    expect(layout.cards.get("c0")!.lines.branch).toEqual([]);
  });

  it("stay free with folded branches", () => {
    const cards = randomTree(11, 80);
    expect(linesBehindCards(layoutWorkTree({ cards, folded: new Set(["c0", "c4", "c9"]) }))).toEqual([]);
  });

  it("never turn upwards", () => {
    const layout = layoutWorkTree({ cards: randomTree(8, 150) });
    for (const id of layout.visible) {
      const { lines, y, height } = layout.cards.get(id)!;
      const release = [y + height, ...lines.release.map((point) => point.y), layout.nextReleaseY];
      expect(release).toEqual([...release].sort((a, b) => a - b));
    }
  });
});

describe("lines around moved cards", () => {
  it("go around a card dropped onto them", () => {
    const cards: TreeCardInput[] = [
      { id: "a", parentId: null },
      { id: "a1", parentId: "a" },
      { id: "b", parentId: null },
    ];
    const tidy = layoutWorkTree({ cards });
    const a1 = tidy.cards.get("a1")!;
    const b = tidy.cards.get("b")!;
    // `b` lands between `a1` and the next release, with a1 pushed down to make room.
    const offsets: Record<string, TreeOffset> = {
      a1: { x: 0, y: 300 },
      b: { x: a1.x - b.x, y: a1.y - b.y + 20 },
    };
    const moved = layoutWorkTree({ cards, offsets });
    expect(moved.cards.get("a1")!.lines.branch.length).toBeGreaterThan(0);
    expect(linesBehindCards(moved)).toEqual([]);
  });

  it("keep the suggested way when nothing else is free", () => {
    const wall = Array.from({ length: 60 }, (_, i) => ({ id: `w${i}`, x: (i - 30) * 240, y: 100, width: 240, height: 100 }));
    expect(routeAround({ x: 1, y: 0 }, { x: 1, y: 300 }, [], new LineObstacles(wall), new Set())).toEqual([]);
  });
});

describe("shared cards", () => {
  it("get lines from their sources past the cards between them", () => {
    const cards: TreeCardInput[] = [
      { id: "a", parentId: null },
      { id: "a1", parentId: "a" },
      { id: "a2", parentId: "a" },
      { id: "b", parentId: null },
      { id: "pr", parentId: null, sourceIds: ["a", "b"] },
    ];
    const layout = layoutWorkTree({ cards });
    expect(layout.cards.get("a")!.joinedBy).toBe("pr");
    expect(linesBehindCards(layout)).toEqual([]);
  });
});

describe("linePath", () => {
  it("draws one curve per stretch", () => {
    expect(linePath([{ x: 0, y: 0 }, { x: 0, y: 30 }, { x: 40, y: 130 }])).toBe(
      "M0 0C0 10 0 20 0 30C0 80 40 80 40 130",
    );
    expect(linePath([])).toBe("");
  });
});
