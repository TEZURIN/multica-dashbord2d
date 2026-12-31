/**
 * Where every card of the Work tree goes. Pure: no React, no DOM, no clock.
 *
 * The tree reads top to bottom. A card hangs under its `parentId`. A card with
 * `sourceIds` is a join: it hangs below every card it was made from, inside
 * the closest card that contains them all (or at the top level when none
 * does). Joins are what lets several branches end in one shared card.
 *
 * Many top-level branches wrap into bands. A corridor on the release axis then
 * stays free of cards in every band, so the lines of the lower bands, and those
 * from the upper bands to the next release, have a way through.
 *
 * Coordinates are world units with x = 0 on the release axis and y = 0 at the
 * top of the root.
 */
import { LineObstacles, routeAround, type LinePoint } from "./lines";

export interface TreeCardInput {
  id: string;
  parentId: string | null;
  /** The cards this one joins. Empty or omitted for an ordinary card. */
  sourceIds?: readonly string[];
  /** Height when it is not folded. Defaults to `metrics.cardHeight`. */
  height?: number;
}

export interface TreeOffset {
  x: number;
  y: number;
}

export interface TreeMetrics {
  cardWidth: number;
  cardHeight: number;
  /** A folded card shows only its title and status. */
  foldedHeight: number;
  rootHeight: number;
  /** Space between neighbours in a row. */
  gapX: number;
  /** Space between a card and what hangs below it, where the lines run. */
  gapY: number;
  /** Top-level branches wrap onto another band past this width. */
  maxRowWidth: number;
  /** Space between two bands, where many lines turn at once. */
  bandGap: number;
  /** Width of the corridor on the release axis, once there are several bands. */
  corridor: number;
}

export const WORK_TREE_METRICS: TreeMetrics = {
  cardWidth: 240,
  cardHeight: 150,
  foldedHeight: 70,
  rootHeight: 58,
  gapX: 34,
  gapY: 100,
  maxRowWidth: 3300,
  bandGap: 150,
  corridor: 180,
};

export interface TreeLayoutInput {
  cards: readonly TreeCardInput[];
  folded?: ReadonlySet<string>;
  /** How far the user dragged a card. Everything below it moves along. */
  offsets?: Readonly<Record<string, TreeOffset>>;
  metrics?: TreeMetrics;
}

export interface PlacedCard {
  id: string;
  /** Top-left corner. A hidden card has the position of the card it folded into. */
  x: number;
  y: number;
  height: number;
  /** The outermost folded card this one is inside, or null while it shows. */
  foldedInto: string | null;
  /** The card it hangs in, closest first, up to the top level. */
  ancestors: readonly string[];
  /** Every card hanging in it at any depth, in input order. */
  descendants: readonly string[];
  /** The visible card that joins this one, if any. */
  joinedBy: string | null;
  lines: CardLines;
}

/** What a card's lines pass through between their two ends. */
export interface CardLines {
  /** From its parent card or the last release. Unused by a card with sources. */
  branch: readonly LinePoint[];
  /** Down to the next release. */
  release: readonly LinePoint[];
  /** Down to the card it is a source of, when `joinedBy` names one. */
  join: readonly LinePoint[];
}

export interface TreeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TreeLayout {
  cards: ReadonlyMap<string, PlacedCard>;
  /** Ids that are not folded away, in input order. */
  visible: readonly string[];
  /** Top of the next release. */
  nextReleaseY: number;
  bounds: TreeBounds;
}

const EMPTY_FOLDED: ReadonlySet<string> = new Set();
const EMPTY_OFFSETS: Readonly<Record<string, TreeOffset>> = {};

const NO_LINES: CardLines = { branch: [], release: [], join: [] };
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

/** One entry of a row: a card, below the row of entries it joins when it is a join. */
interface RowEntry {
  id: string;
  parts: RowEntry[];
}

/**
 * The card each card hangs in. Unknown parents, self references and cycles
 * resolve to the top level, so bad data moves a card and never hangs the page.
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

  const containerOf = (id: string): string | null => {
    const known = containers.get(id);
    if (known !== undefined) return known;
    if (resolving.has(id)) return null;
    resolving.add(id);
    const card = byId.get(id)!;
    const sources = (card.sourceIds ?? []).filter((source) => source !== id && byId.has(source));
    let container: string | null = null;
    if (sources.length > 0) {
      const [first, ...rest] = sources.map(chainOf);
      container = first!.find((candidate) => candidate !== id && rest.every((chain) => chain.includes(candidate))) ?? null;
      // One source alone contains itself; the join still belongs below it, not in it.
      if (sources.length === 1) container = containerOf(sources[0]!);
    } else if (card.parentId && card.parentId !== id && byId.has(card.parentId)) {
      container = card.parentId;
    }
    resolving.delete(id);
    containers.set(id, container);
    return container;
  };

  for (const card of cards) containerOf(card.id);
  // A cycle leaves one link pointing back into it: cut the first one found.
  for (const card of cards) {
    const seen = new Set([card.id]);
    for (let next = containers.get(card.id) ?? null; next !== null; next = containers.get(next) ?? null) {
      if (seen.has(next)) {
        containers.set(card.id, null);
        break;
      }
      seen.add(next);
    }
  }
  return containers;
}

export function layoutWorkTree({
  cards,
  folded = EMPTY_FOLDED,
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
  const foldedInto = new Map<string, string | null>(
    cards.map((card) => [card.id, ancestors.get(card.id)!.filter((id) => folded.has(id)).at(-1) ?? null]),
  );
  const shown = cards.filter((card) => foldedInto.get(card.id) === null);
  const shownIn = new Map<string | null, TreeCardInput[]>();
  for (const card of shown) {
    const container = containers.get(card.id) ?? null;
    const row = shownIn.get(container);
    if (row) row.push(card);
    else shownIn.set(container, [card]);
  }

  const heightOf = (id: string) =>
    folded.has(id) && descendants.get(id)!.length > 0
      ? metrics.foldedHeight
      : (byId.get(id)!.height ?? metrics.cardHeight);

  const holds = (entry: RowEntry, id: string): boolean =>
    entry.id === id || entry.parts.some((part) => holds(part, id));

  const rows = new Map<string | null, RowEntry[]>();
  const rowOf = (container: string | null): RowEntry[] => {
    const known = rows.get(container);
    if (known) return known;
    const inside = shownIn.get(container) ?? [];
    const joins = new Map(inside.filter((card) => (card.sourceIds?.length ?? 0) > 0).map((card) => [card.id, card]));
    let row: RowEntry[] = inside.filter((card) => !joins.has(card.id)).map((card) => ({ id: card.id, parts: [] }));
    const placed = new Set<string>();
    const place = (join: TreeCardInput) => {
      if (placed.has(join.id)) return;
      placed.add(join.id);
      // The entry of this row that holds each source: itself, or the branch it is in.
      const entries = new Set<string>();
      for (const source of join.sourceIds!) {
        if (source === container || !byId.has(source)) continue;
        const entry = [source, ...ancestors.get(source)!].find((id) => (containers.get(id) ?? null) === container);
        if (entry && entry !== join.id) entries.add(entry);
      }
      for (const id of entries) {
        const earlier = joins.get(id);
        if (earlier) place(earlier);
      }
      const parts = row.filter((entry) => [...entries].some((id) => holds(entry, id)));
      if (parts.length === 0) {
        row.push({ id: join.id, parts: [] });
        return;
      }
      const at = row.indexOf(parts[0]!);
      row = row.filter((entry) => !parts.includes(entry));
      row.splice(at, 0, { id: join.id, parts });
    };
    for (const join of joins.values()) place(join);
    rows.set(container, row);
    return row;
  };

  const widths = new Map<RowEntry, number>();
  const rowWidth = (row: readonly RowEntry[]) =>
    row.reduce((total, entry) => total + widthOf(entry) + gapX, -gapX);
  const widthOf = (entry: RowEntry): number => {
    const known = widths.get(entry);
    if (known !== undefined) return known;
    const children = rowOf(entry.id);
    const width = Math.max(
      cardWidth,
      children.length > 0 ? rowWidth(children) : 0,
      entry.parts.length > 0 ? rowWidth(entry.parts) : 0,
    );
    widths.set(entry, width);
    return width;
  };

  const positions = new Map<string, TreeOffset>();
  /** Places a row and returns its lowest edge. */
  const placeRow = (row: readonly RowEntry[], centerX: number, y: number): number => {
    let left = centerX - rowWidth(row) / 2;
    let bottom = y;
    for (const entry of row) {
      const width = widthOf(entry);
      bottom = Math.max(bottom, placeEntry(entry, left + width / 2, y));
      left += width + gapX;
    }
    return bottom;
  };
  const placeEntry = (entry: RowEntry, centerX: number, top: number): number => {
    const y = entry.parts.length > 0 ? placeRow(entry.parts, centerX, top) + gapY : top;
    positions.set(entry.id, { x: centerX - cardWidth / 2, y });
    const bottom = y + heightOf(entry.id);
    const children = rowOf(entry.id);
    return children.length > 0 ? placeRow(children, centerX, bottom + gapY) : bottom;
  };

  const top = rowOf(null);
  const bands: { entries: RowEntry[]; width: number; top: number; bottom: number }[] = [];
  for (const entry of top) {
    const width = widthOf(entry) + gapX;
    const band = bands.at(-1);
    if (band && band.width + width <= metrics.maxRowWidth) {
      band.entries.push(entry);
      band.width += width;
    } else {
      // The corridor is part of every band's width, so wrapping never depends on itself.
      bands.push({ entries: [entry], width: metrics.corridor + width, top: 0, bottom: 0 });
    }
  }
  /** The band each top-level card is in. */
  const bandOf = new Map<string, number>();
  let bandTop = metrics.rootHeight + gapY;
  for (const [index, band] of bands.entries()) {
    band.top = bandTop;
    if (bands.length === 1) {
      band.bottom = placeRow(band.entries, 0, bandTop);
    } else {
      // Halves of about the same width on both sides of the corridor.
      let split = 0;
      let left = 0;
      const total = band.width - metrics.corridor;
      while (split < band.entries.length && left + (widthOf(band.entries[split]!) + gapX) / 2 <= total / 2) {
        left += widthOf(band.entries[split]!) + gapX;
        split += 1;
      }
      const halves = [band.entries.slice(0, split), band.entries.slice(split)] as const;
      band.bottom = bandTop;
      for (const [side, half] of halves.entries()) {
        if (half.length === 0) continue;
        const middle = (metrics.corridor + rowWidth(half)) / 2;
        band.bottom = Math.max(band.bottom, placeRow(half, side === 0 ? -middle : middle, bandTop));
      }
    }
    const mark = (entry: RowEntry) => {
      bandOf.set(entry.id, index);
      entry.parts.forEach(mark);
    };
    band.entries.forEach(mark);
    bandTop = band.bottom + metrics.bandGap;
  }

  const isShown = (id: string) => foldedInto.get(id) === null;
  const joinedBy = new Map<string, string>();
  for (const card of shown) {
    for (const source of card.sourceIds ?? []) {
      if (source !== card.id && byId.has(source) && isShown(source)) joinedBy.set(source, card.id);
    }
  }

  const placedCards = new Map<string, PlacedCard>();
  const place = (id: string, at: TreeOffset) =>
    placedCards.set(id, {
      id,
      x: at.x,
      y: at.y,
      height: heightOf(id),
      foldedInto: foldedInto.get(id)!,
      ancestors: ancestors.get(id)!,
      descendants: descendants.get(id)!,
      joinedBy: joinedBy.get(id) ?? null,
      lines: NO_LINES,
    });
  for (const card of shown) {
    const at = { ...positions.get(card.id)! };
    for (const id of [card.id, ...ancestors.get(card.id)!]) {
      at.x += offsets[id]?.x ?? 0;
      at.y += offsets[id]?.y ?? 0;
    }
    place(card.id, at);
  }
  for (const card of cards) {
    const host = foldedInto.get(card.id);
    if (host) place(card.id, placedCards.get(host)!);
  }

  const visible = shown.map((card) => card.id);
  const bounds: TreeBounds = { left: -cardWidth / 2, top: 0, right: cardWidth / 2, bottom: metrics.rootHeight };
  for (const id of visible) {
    const card = placedCards.get(id)!;
    bounds.left = Math.min(bounds.left, card.x);
    bounds.right = Math.max(bounds.right, card.x + cardWidth);
    bounds.top = Math.min(bounds.top, card.y);
    bounds.bottom = Math.max(bounds.bottom, card.y + card.height);
  }
  const nextReleaseY = bounds.bottom + gapY;
  bounds.bottom = nextReleaseY + metrics.rootHeight;

  // ---- Lines. The tidy tree has a free way for each of them; dragged cards
  // and cards between a source and its join may need a detour.
  const crowded = joinedBy.size > 0 || Object.keys(offsets).some((id) => foldedInto.has(id));
  const obstacles = new LineObstacles(
    visible.map((id) => {
      const { x, y, height } = placedCards.get(id)!;
      return { id, x, y, height, width: cardWidth };
    }),
  );
  const middleOf = (id: string) => placedCards.get(id)!.x + cardWidth / 2;
  const bandOfCard = (id: string) => bandOf.get(ancestors.get(id)!.at(-1) ?? id) ?? 0;
  const lanes = branchLanes(visible.filter((id) => ancestors.get(id)!.length === 0 && bandOfCard(id) > 0).map((id) => ({
    id,
    x: middleOf(id),
    band: bandOfCard(id),
  })), metrics.corridor);
  const lowest = bands.at(-1)?.bottom ?? 0;
  /** Points a dragged card left behind on the wrong side of an end are dropped. */
  const between = (from: LinePoint, to: LinePoint, points: LinePoint[]) =>
    points.filter((point) => point.y > from.y + 1 && point.y < to.y - 1);

  for (const id of visible) {
    const card = placedCards.get(id)!;
    const band = bandOfCard(id);
    const x = middleOf(id);
    const parent = card.ancestors[0];
    const start: LinePoint = parent
      ? { x: middleOf(parent), y: placedCards.get(parent)!.y + placedCards.get(parent)!.height }
      : { x: 0, y: metrics.rootHeight };
    const head: LinePoint = { x, y: card.y };
    const foot: LinePoint = { x, y: card.y + card.height };
    const end: LinePoint = { x: 0, y: nextReleaseY };
    const lane = lanes.get(id);

    let branch: readonly LinePoint[] =
      lane === undefined
        ? []
        : between(start, head, [
            { x: lane, y: bands[0]!.top },
            { x: lane, y: bands[band]!.top - metrics.bandGap },
          ]);
    if (crowded) branch = routeAround(start, head, branch, obstacles, new Set(parent ? [id, parent] : [id]));

    let release: readonly LinePoint[] = [];
    let join: readonly LinePoint[] = [];
    const target = card.joinedBy ? placedCards.get(card.joinedBy)! : null;
    if (target) {
      join = routeAround(foot, { x: target.x + cardWidth / 2, y: target.y }, [], obstacles, new Set([id, target.id]));
    } else {
      const down: LinePoint[] = [{ x, y: bands[band]!.bottom }];
      if (band < bands.length - 1) {
        const turned = bands[band]!.bottom + metrics.bandGap;
        const side = x < 0 ? -RELEASE_LANE : RELEASE_LANE;
        down.push({ x: side, y: turned }, { x: side, y: lowest });
      }
      release = between(foot, end, down);
      // A merged card with sub-issues still has a line of its own, past them.
      if (crowded || card.descendants.some(isShown)) release = routeAround(foot, end, release, obstacles, new Set([id]));
    }
    placedCards.set(id, { ...card, lines: { branch, release, join } });
  }
  return { cards: placedCards, visible, nextReleaseY, bounds };
}
