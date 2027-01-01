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
  const top = layout.visible.filter((id) => layout.cards.get(id)!.frame === null);
  const obstacles = new LineObstacles(top.map((id) => layout.cards.get(id)!));
  const behind: string[] = [];
  const check = (name: string, points: LinePoint[], ends: string[]) => {
    const box = obstacles.hit(points, new Set(ends));
    if (box) behind.push(`${name} behind ${box.id}`);
  };
  for (const id of top) {
    const { x, y, width, height, lines } = layout.cards.get(id)!;
    const middle = x + width / 2;
    check(`${id} branch`, [{ x: 0, y: M.rootHeight }, ...lines.branch, { x: middle, y }], [id]);
    check(`${id} release`, [{ x: middle, y: y + height }, ...lines.release, { x: 0, y: layout.nextReleaseY }], [id]);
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

  it("stay free around an open card", () => {
    const cards = randomTree(11, 80);
    const open = cards.find(({ id, parentId }) => parentId === null && cards.some((other) => other.parentId === id))!.id;
    const layout = layoutWorkTree({ cards, open });
    expect(layout.open).toBe(open);
    expect(linesBehindCards(layout)).toEqual([]);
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
    const cards: TreeCardInput[] = [{ id: "a", parentId: null }, { id: "b", parentId: null }];
    const tidy = layoutWorkTree({ cards });
    const [a, b] = [tidy.cards.get("a")!, tidy.cards.get("b")!];
    // `b` lands between the last release and `a`, which is pushed down to make room.
    const offsets: Record<string, TreeOffset> = {
      a: { x: -a.x - a.width / 2, y: 500 },
      b: { x: -b.x - b.width / 2, y: 100 },
    };
    const moved = layoutWorkTree({ cards, offsets });
    expect(moved.cards.get("a")!.lines.branch.length).toBeGreaterThan(0);
    expect(linesBehindCards(moved)).toEqual([]);
  });

  it("keep the suggested way when nothing else is free", () => {
    const wall = Array.from({ length: 60 }, (_, i) => ({ id: `w${i}`, x: (i - 30) * 240, y: 100, width: 240, height: 100 }));
    expect(routeAround({ x: 1, y: 0 }, { x: 1, y: 300 }, [], new LineObstacles(wall), new Set())).toEqual([]);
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
