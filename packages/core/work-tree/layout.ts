/**
 * Where every card of the Work tree goes. Pure: no React, no DOM, no clock.
 *
 * The tree reads top to bottom. A card hangs under its `parentId`. A card with
 * `sourceIds` is a join: it hangs below every card it was made from, inside
 * the closest card that contains them all (or at the top level when none
 * does). Joins are what lets several branches end in one shared card.
 *
 * Coordinates are world units with x = 0 on the release axis and y = 0 at the
 * top of the root.
 */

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
}

export const WORK_TREE_METRICS: TreeMetrics = {
  cardWidth: 240,
  cardHeight: 150,
  foldedHeight: 70,
  rootHeight: 58,
  gapX: 34,
  gapY: 100,
  maxRowWidth: 3300,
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

  let bandTop = metrics.rootHeight + gapY;
  let band: RowEntry[] = [];
  let bandWidth = -gapX;
  const placeBand = () => {
    if (band.length > 0) bandTop = placeRow(band, 0, bandTop) + gapY;
    band = [];
    bandWidth = -gapX;
  };
  for (const entry of rowOf(null)) {
    const width = widthOf(entry) + gapX;
    if (band.length > 0 && bandWidth + width > metrics.maxRowWidth) placeBand();
    band.push(entry);
    bandWidth += width;
  }
  placeBand();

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
  return { cards: placedCards, visible, nextReleaseY, bounds };
}
