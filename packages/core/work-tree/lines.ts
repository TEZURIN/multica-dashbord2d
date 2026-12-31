/**
 * The lines of the Work tree. Pure: points in, path out.
 *
 * A line is a list of points it passes through, always leaving and arriving
 * vertically, so each stretch stays between the heights of its two ends. That
 * is what lets the layout promise free space: a stretch inside the gap between
 * two rows cannot touch a card of either.
 */

export interface LinePoint {
  x: number;
  y: number;
}

export interface LineBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const bendOf = (a: LinePoint, b: LinePoint) => (a.x === b.x ? Math.abs(b.y - a.y) / 3 : Math.max(24, Math.abs(b.y - a.y) / 2));

export function linePath(points: readonly LinePoint[]): string {
  const [start, ...rest] = points;
  if (!start) return "";
  let path = `M${start.x} ${start.y}`;
  let from = start;
  for (const to of rest) {
    const bend = bendOf(from, to);
    path += `C${from.x} ${from.y + bend} ${to.x} ${to.y - bend} ${to.x} ${to.y}`;
    from = to;
  }
  return path;
}

/** The length of the straight stretches: close enough to size dashes with. */
export function lineLength(points: readonly LinePoint[]): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
  }
  return length;
}

function pointOn(a: LinePoint, b: LinePoint, t: number): LinePoint {
  const bend = bendOf(a, b);
  const u = 1 - t;
  const [p0, p1, p2, p3] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return {
    x: (p0 + p1) * a.x + (p2 + p3) * b.x,
    y: p0 * a.y + p1 * (a.y + bend) + p2 * (b.y - bend) + p3 * b.y,
  };
}

/** Boxes by the horizontal strips they cover, so a line looks only at those near it. */
export class LineObstacles {
  private readonly strips = new Map<number, LineBox[]>();
  private static readonly STRIP = 160;

  constructor(readonly boxes: readonly LineBox[]) {
    for (const box of boxes) {
      const last = Math.floor((box.y + box.height) / LineObstacles.STRIP);
      for (let strip = Math.floor(box.y / LineObstacles.STRIP); strip <= last; strip++) {
        const group = this.strips.get(strip);
        if (group) group.push(box);
        else this.strips.set(strip, [box]);
      }
    }
  }

  /** The first box the line runs through, other than the cards it connects. */
  hit(points: readonly LinePoint[], ends: ReadonlySet<string>): LineBox | null {
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1]!, points[i]!];
      const steps = Math.max(4, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 20));
      for (let step = 0; step <= steps; step++) {
        const { x, y } = pointOn(a, b, step / steps);
        for (const box of this.strips.get(Math.floor(y / LineObstacles.STRIP)) ?? []) {
          if (x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height && !ends.has(box.id)) return box;
        }
      }
    }
    return null;
  }
}

/** Room left between a detour and the card it goes around. */
const CLEARANCE = 16;
const MAX_LANES = 48;

/**
 * The points between two ends that keep the line off the cards. The suggested
 * way is taken when it is free; otherwise the shortest single lane past the
 * cards is. When every lane is blocked the suggestion stands: a line behind a
 * card is better than no line.
 */
export function routeAround(
  from: LinePoint,
  to: LinePoint,
  suggested: readonly LinePoint[],
  obstacles: LineObstacles,
  ends: ReadonlySet<string>,
): readonly LinePoint[] {
  const free = (via: readonly LinePoint[]) => obstacles.hit([from, ...via, to], ends) === null;
  if (free(suggested)) return suggested;
  if (suggested.length > 0 && free([])) return [];
  const drop = to.y - from.y;
  if (drop < 40) return suggested;
  const turn = Math.min(60, drop / 3);
  const lanes = new Set<number>();
  for (const box of obstacles.boxes) {
    if (box.y + box.height < from.y || box.y > to.y) continue;
    lanes.add(box.x - CLEARANCE);
    lanes.add(box.x + box.width + CLEARANCE);
  }
  const detour = (x: number) => Math.abs(x - from.x) + Math.abs(x - to.x);
  for (const x of [...lanes].sort((a, b) => detour(a) - detour(b)).slice(0, MAX_LANES)) {
    const via = [
      { x, y: from.y + turn },
      { x, y: to.y - turn },
    ];
    if (free(via)) return via;
  }
  return suggested;
}
