/**
 * Where every card of the Work tree goes. Pure: no React, no DOM, no clock.
 *
 * The tree has two levels. Every task without a parent, and every shared pull
 * request, is a card between the last release and the next. One of them at a
 * time can be open: it becomes a frame with its parts inside, in the order
 * they can be done. What is deeper is folded into the card that shows it.
 *
 * Many cards wrap into bands. A corridor on the release axis then stays free of
 * cards in every band, so the lines of the lower bands, and those from the
 * upper bands to the next release, have a way through.
 *
 * Coordinates are world units with x = 0 on the release axis and y = 0 at the
 * top of the root.
 */
import { LineObstacles, routeAround, type LinePoint } from "./lines";

export interface TreeCardInput {
  id: string;
  parentId: string | null;
  /** The cards a shared one is made of. Empty or omitted for an ordinary card. */
  sourceIds?: readonly string[];
  /** The cards that come before this one where both are parts of the same frame. */
  after?: readonly string[];
  /** Defaults to `metrics.cardHeight`. */
  height?: number;
}

export interface TreeOffset {
  x: number;
  y: number;
}

export interface TreeMetrics {
  cardWidth: number;
  cardHeight: number;
  rootHeight: number;
  /** Space between neighbours in a row. */
  gapX: number;
  /** Space between a card and the releases above and below it, where the lines run. */
  gapY: number;
  /** Cards wrap onto another band past this width. */
  maxRowWidth: number;
  /** Space between two bands, where many lines turn at once. */
  bandGap: number;
  /** Width of the corridor on the release axis, once there are several bands. */
  corridor: number;
  /** Inside a frame: the edge, the room for its heading, and between its parts. */
  framePad: number;
  frameHeader: number;
  frameGapX: number;
  frameGapY: number;
  /** A frame is never narrower, so its heading fits. */
  frameWidth: number;
}

export const WORK_TREE_METRICS: TreeMetrics = {
  cardWidth: 240,
  cardHeight: 150,
  rootHeight: 58,
  gapX: 34,
  gapY: 100,
  maxRowWidth: 3300,
  bandGap: 150,
  corridor: 180,
  framePad: 18,
  frameHeader: 116,
  frameGapX: 20,
  frameGapY: 44,
  frameWidth: 332,
};

export interface TreeLayoutInput {
  cards: readonly TreeCardInput[];
  /** The card shown as a frame. Ignored when it has no parts or is inside another card. */
  open?: string | null;
  /** Parts side by side in the frame, at most. */
  columns?: number;
  /** How far the user dragged a card. The parts of a frame move along. */
  offsets?: Readonly<Record<string, TreeOffset>>;
  metrics?: TreeMetrics;
}

export interface PlacedCard {
  id: string;
  /** Top-left corner. A hidden card has the place of the card that shows it. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** The visible card this one is inside, or null while it shows. */
  foldedInto: string | null;
  /** The open frame it is a part of. */
  frame: string | null;
  /** The cards it is inside, closest first. */
  ancestors: readonly string[];
  /** Every card inside it at any depth, in input order. */
  descendants: readonly string[];
  lines: CardLines;
}

/** What a card's lines pass through between their two ends. Parts of a frame have none. */
export interface CardLines {
  /** From the last release. */
  branch: readonly LinePoint[];
  /** Down to the next release. */
  release: readonly LinePoint[];
}

export interface TreeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TreeLayout {
  cards: ReadonlyMap<string, PlacedCard>;
  /** Ids of the cards that show, in input order. */
  visible: readonly string[];
  /** The card shown as a frame, or null. */
  open: string | null;
  /** Lines between the parts of the frame, from what comes first. */
  links: readonly { from: string; to: string }[];
  /** Top of the next release. */
  nextReleaseY: number;
  bounds: TreeBounds;
}

const EMPTY_OFFSETS: Readonly<Record<string, TreeOffset>> = {};
const NO_LINES: CardLines = { branch: [], release: [] };
/** Lines to the next release share the middle of the corridor. */
const RELEASE_LANE = 6;

/**
 * A lane in the corridor for each branch that starts below the first band.
 * Whoever leaves the corridor first, or goes furthest out, runs on its outside,
 * so no two of them cross on the way.
 */
function branchLanes(
  branches: readonly { id: string; x: number; band: number }[],
  corridor: number,
): Map<string, number> {
  const lanes = new Map<string, number>();
  const outer = corridor / 2 - 14;
  const inner = RELEASE_LANE * 2;
  for (const side of [-1, 1]) {
    const own = branches
      .filter((branch) => (side < 0 ? branch.x < 0 : branch.x >= 0))
      .sort((a, b) => a.band - b.band || Math.abs(b.x) - Math.abs(a.x));
    for (const [index, { id }] of own.entries()) {
      lanes.set(id, side * (outer - ((outer - inner) * index) / Math.max(1, own.length - 1)));
    }
  }
  return lanes;
}

/**
 * The card each card is inside. A sub-issue is inside its parent. A shared pull
 * request is inside the closest card that holds everything it is made of; when
 * none does it stands on its own and holds its sources, except a task with
 * parts of its own, which keeps its place. Unknown parents, self references and
 * cycles resolve to the top level, so bad data moves a card and never hangs the
 * page.
 */
export function resolveContainers(cards: readonly TreeCardInput[]): Map<string, string | null> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const containers = new Map<string, string | null>();
  const resolving = new Set<string>();

  const chainOf = (id: string): string[] => {
    const chain = [id];
    for (let next = containerOf(id); next !== null && !chain.includes(next); next = containerOf(next)) {
      chain.push(next);
    }
    return chain;
  };

  const sourcesOf = (card: TreeCardInput) => (card.sourceIds ?? []).filter((source) => source !== card.id && byId.has(source));

  const containerOf = (id: string): string | null => {
    const known = containers.get(id);
    if (known !== undefined) return known;
    if (resolving.has(id)) return null;
    resolving.add(id);
    const card = byId.get(id)!;
    const sources = sourcesOf(card);
    let container: string | null = null;
    if (sources.length > 0) {
      const [first, ...rest] = sources.map(chainOf);
      container = first!.find((candidate) => candidate !== id && rest.every((chain) => chain.includes(candidate))) ?? null;
      // One source alone holds itself; a shared one still belongs beside it.
      if (sources.length === 1) container = containerOf(sources[0]!);
    } else if (card.parentId && card.parentId !== id && byId.has(card.parentId)) {
      container = card.parentId;
    }
    resolving.delete(id);
    containers.set(id, container);
    return container;
  };

  const reaches = (from: string, to: string) => {
    const seen = new Set<string>();
    for (let next: string | null = from; next !== null && !seen.has(next); next = containers.get(next) ?? null) {
      if (next === to) return true;
      seen.add(next);
    }
    return false;
  };

  for (const card of cards) containerOf(card.id);
  // A cycle leaves one link pointing back into it: cut the first one found.
  for (const card of cards) {
    const above = containers.get(card.id) ?? null;
    if (above !== null && reaches(above, card.id)) containers.set(card.id, null);
  }

  const parents = new Set(containers.values());
  const onTop = cards.filter((card) => containers.get(card.id) === null && sourcesOf(card).length > 0);
  for (const shared of onTop) {
    for (const source of sourcesOf(shared)) {
      const isShared = (byId.get(source)!.sourceIds?.length ?? 0) > 0;
      if (containers.get(source) === null && (isShared || !parents.has(source)) && !reaches(shared.id, source)) {
        containers.set(source, shared.id);
      }
    }
  }
  return containers;
}

/**
 * The parts of a frame in rows: whatever comes after another part is in a lower
 * row. Parts that wait for each other in a circle stay where they are found.
 */
export function partRows(parts: readonly Pick<TreeCardInput, "id" | "after">[]): string[][] {
  const byId = new Map(parts.map((part) => [part.id, part]));
  const ranks = new Map<string, number>();
  const rankOf = (id: string, above: ReadonlySet<string>): number => {
    const known = ranks.get(id);
    if (known !== undefined) return known;
    const inside = new Set([...above, id]);
    const before = (byId.get(id)!.after ?? []).filter((other) => byId.has(other) && !inside.has(other));
    const rank = Math.max(0, ...before.map((other) => rankOf(other, inside) + 1));
    ranks.set(id, rank);
    return rank;
  };
  const rows: string[][] = [];
  for (const { id } of parts) (rows[rankOf(id, new Set())] ??= []).push(id);
  return rows.filter((row) => row.length > 0);
}

export function layoutWorkTree({
  cards,
  open: wanted = null,
  columns = 3,
  offsets = EMPTY_OFFSETS,
  metrics = WORK_TREE_METRICS,
}: TreeLayoutInput): TreeLayout {
  const { cardWidth, gapX, gapY } = metrics;
  const byId = new Map(cards.map((card) => [card.id, card]));
  const containers = resolveContainers(cards);

  const ancestors = new Map<string, string[]>();
  const descendants = new Map<string, string[]>(cards.map((card) => [card.id, []]));
  for (const card of cards) {
    const chain: string[] = [];
    for (let next = containers.get(card.id) ?? null; next !== null; next = containers.get(next) ?? null) {
      chain.push(next);
      descendants.get(next)!.push(card.id);
    }
    ancestors.set(card.id, chain);
  }

  // ---- What shows: the cards on the top level, and the parts of the open one.
  const made = new Set(wanted === null ? [] : byId.get(wanted)?.sourceIds);
  const parts =
    wanted !== null && containers.get(wanted) === null
      ? cards.filter(({ id }) => id !== wanted && (containers.get(id) === wanted || made.has(id)))
      : [];
  const open = parts.length > 0 ? wanted : null;
  const inFrame = new Set(parts.map((part) => part.id));
  const top = cards.filter(({ id }) => containers.get(id) === null && !inFrame.has(id)).map((card) => card.id);
  const shows = new Set([...top, ...inFrame]);
  const heightOf = (id: string) => byId.get(id)!.height ?? metrics.cardHeight;

  // ---- The frame, with its parts placed from its own top left corner.
  const inside = new Map<string, TreeOffset>();
  const size = { width: cardWidth, height: metrics.cardHeight };
  const links: { from: string; to: string }[] = [];
  if (open !== null) {
    const rows = partRows(parts).flatMap((row) =>
      Array.from({ length: Math.ceil(row.length / columns) }, (_, i) => row.slice(i * columns, (i + 1) * columns)),
    );
    const widthOfRow = (row: readonly string[]) => row.length * (cardWidth + metrics.frameGapX) - metrics.frameGapX;
    size.width = Math.max(metrics.frameWidth, ...rows.map((row) => widthOfRow(row) + metrics.framePad * 2));
    let y = metrics.frameHeader;
    for (const row of rows) {
      const left = (size.width - widthOfRow(row)) / 2;
      for (const [i, id] of row.entries()) inside.set(id, { x: left + i * (cardWidth + metrics.frameGapX), y });
      y += Math.max(...row.map(heightOf)) + metrics.frameGapY;
    }
    // The dot a line is pulled out of hangs below the last row.
    size.height = y - metrics.frameGapY + metrics.framePad + 8;
    for (const { id, after = [] } of parts) {
      for (const from of new Set(after)) if (from !== id && inFrame.has(from)) links.push({ from, to: id });
    }
  }
  const widthOf = (id: string) => (id === open ? size.width : cardWidth);
  const boxHeight = (id: string) => (id === open ? size.height : heightOf(id));

  // ---- The top level, in bands.
  const rowWidth = (row: readonly string[]) => row.reduce((total, id) => total + widthOf(id) + gapX, -gapX);
  const positions = new Map<string, TreeOffset>();
  /** Places a row and returns its lowest edge. */
  const placeRow = (row: readonly string[], centerX: number, y: number): number => {
    let left = centerX - rowWidth(row) / 2;
    let bottom = y;
    for (const id of row) {
      positions.set(id, { x: left, y });
      bottom = Math.max(bottom, y + boxHeight(id));
      left += widthOf(id) + gapX;
    }
    return bottom;
  };
  const bands: { ids: string[]; width: number; top: number; bottom: number }[] = [];
  for (const id of top) {
    const width = widthOf(id) + gapX;
    const band = bands.at(-1);
    if (band && band.width + width <= metrics.maxRowWidth) {
      band.ids.push(id);
      band.width += width;
    } else {
      // The corridor is part of every band's width, so wrapping never depends on itself.
      bands.push({ ids: [id], width: metrics.corridor + width, top: 0, bottom: 0 });
    }
  }
  const bandOf = new Map<string, number>();
  let bandTop = metrics.rootHeight + gapY;
  for (const [index, band] of bands.entries()) {
    band.top = bandTop;
    if (bands.length === 1) {
      band.bottom = placeRow(band.ids, 0, bandTop);
    } else {
      // Halves of about the same width on both sides of the corridor.
      let split = 0;
      let left = 0;
      const total = band.width - metrics.corridor;
      while (split < band.ids.length && left + (widthOf(band.ids[split]!) + gapX) / 2 <= total / 2) {
        left += widthOf(band.ids[split]!) + gapX;
        split += 1;
      }
      const halves = [band.ids.slice(0, split), band.ids.slice(split)] as const;
      band.bottom = bandTop;
      for (const [side, half] of halves.entries()) {
        if (half.length === 0) continue;
        const middle = (metrics.corridor + rowWidth(half)) / 2;
        band.bottom = Math.max(band.bottom, placeRow(half, side === 0 ? -middle : middle, bandTop));
      }
    }
    for (const id of band.ids) bandOf.set(id, index);
    bandTop = band.bottom + metrics.bandGap;
  }

  const placed = new Map<string, PlacedCard>();
  const place = (id: string, at: Pick<PlacedCard, "x" | "y" | "width" | "height">, foldedInto: string | null) =>
    placed.set(id, {
      id,
      x: at.x,
      y: at.y,
      width: at.width,
      height: at.height,
      foldedInto,
      frame: inFrame.has(id) ? open : null,
      ancestors: ancestors.get(id)!,
      descendants: descendants.get(id)!,
      lines: NO_LINES,
    });
  for (const id of top) {
    const { x, y } = positions.get(id)!;
    place(id, { x: x + (offsets[id]?.x ?? 0), y: y + (offsets[id]?.y ?? 0), width: widthOf(id), height: boxHeight(id) }, null);
  }
  for (const [id, at] of inside) {
    const frame = placed.get(open!)!;
    place(id, { x: frame.x + at.x, y: frame.y + at.y, width: cardWidth, height: heightOf(id) }, null);
  }
  for (const { id } of cards) {
    if (shows.has(id)) continue;
    const host = placed.get(ancestors.get(id)!.find((other) => shows.has(other))!)!;
    // It comes out of the middle of the card, and goes back into it.
    place(id, { x: host.x + (host.width - cardWidth) / 2, y: host.y, width: cardWidth, height: heightOf(id) }, host.id);
  }

  const visible = cards.filter(({ id }) => shows.has(id)).map((card) => card.id);
  const bounds: TreeBounds = { left: -cardWidth / 2, top: 0, right: cardWidth / 2, bottom: metrics.rootHeight };
  for (const id of top) {
    const card = placed.get(id)!;
    bounds.left = Math.min(bounds.left, card.x);
    bounds.right = Math.max(bounds.right, card.x + card.width);
    bounds.top = Math.min(bounds.top, card.y);
    bounds.bottom = Math.max(bounds.bottom, card.y + card.height);
  }
  const nextReleaseY = bounds.bottom + gapY;
  bounds.bottom = nextReleaseY + metrics.rootHeight;

  // ---- Lines. The tidy tree has a free way for each of them; dragged cards
  // may need a detour.
  const moved = top.some((id) => offsets[id]);
  const obstacles = new LineObstacles(top.map((id) => placed.get(id)!));
  const middleOf = (id: string) => placed.get(id)!.x + placed.get(id)!.width / 2;
  const lanes = branchLanes(
    top.filter((id) => bandOf.get(id)! > 0).map((id) => ({ id, x: middleOf(id), band: bandOf.get(id)! })),
    metrics.corridor,
  );
  const lowest = bands.at(-1)?.bottom ?? 0;
  /** Points a dragged card left behind on the wrong side of an end are dropped. */
  const between = (from: LinePoint, to: LinePoint, points: LinePoint[]) =>
    points.filter((point) => point.y > from.y + 1 && point.y < to.y - 1);
  const start: LinePoint = { x: 0, y: metrics.rootHeight };
  const end: LinePoint = { x: 0, y: nextReleaseY };

  for (const id of top) {
    const card = placed.get(id)!;
    const band = bandOf.get(id)!;
    const x = middleOf(id);
    const head: LinePoint = { x, y: card.y };
    const foot: LinePoint = { x, y: card.y + card.height };
    const lane = lanes.get(id);
    const own = new Set([id]);

    let branch: readonly LinePoint[] =
      lane === undefined
        ? []
        : between(start, head, [
            { x: lane, y: bands[0]!.top },
            { x: lane, y: bands[band]!.top - metrics.bandGap },
          ]);
    const down: LinePoint[] = [{ x, y: bands[band]!.bottom }];
    if (band < bands.length - 1) {
      const turned = bands[band]!.bottom + metrics.bandGap;
      const side = x < 0 ? -RELEASE_LANE : RELEASE_LANE;
      down.push({ x: side, y: turned }, { x: side, y: lowest });
    }
    let release: readonly LinePoint[] = between(foot, end, down);
    if (moved) {
      branch = routeAround(start, head, branch, obstacles, own);
      release = routeAround(foot, end, release, obstacles, own);
    }
    placed.set(id, { ...card, lines: { branch, release } });
  }
  return { cards: placed, visible, open, links, nextReleaseY, bounds };
}
