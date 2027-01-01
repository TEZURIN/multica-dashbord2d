import {
  WORK_TREE_METRICS as M,
  cardsInView,
  centerOnCard,
  MIN_OPEN_ZOOM,
  fitTree,
  lineLength,
  linePath,
  zoomAt,
  type TreeCamera,
  type TreeLayout,
  type TreeOffset,
} from "@multica/core/work-tree";

/** How a card's lines are drawn. Colours live in the markup. */
export interface StageCard {
  id: string;
  lineWidth: number;
  /** The line to it has a gap: the work failed. */
  broken: boolean;
  faint: boolean;
  dimmed: boolean;
  /** Its line to the next release: solid when it is in there, loose while it only could be. */
  joins: "solid" | "loose" | null;
}

/** A dotted line between two cards, beside the lines of the tree. */
export interface StageClash {
  id: string;
  cards: readonly [string, string];
}

interface Point {
  x: number;
  y: number;
}

interface Body extends Point {
  /** Of the card. `width` is how thick its line is. */
  across: number;
  height: number;
  opacity: number;
  scale: number;
  gap: number;
  width: number;
  /** 0 to 1: how much of the line to it and of the one to the release is drawn. */
  grown: number;
  joined: number;
  /** What its lines pass through right now, on the way to where the layout wants them. */
  branch: readonly Point[];
  release: readonly Point[];
}

/** Elements one card owns on the stage. */
type CardPart = "card" | "branch" | "release" | "spark" | "alert";
type ClashPart = "clash" | "clash-label" | "link";
type StagePart = "viewport" | "world" | "next" | "pull" | "popover";

/** The name of the line between two parts of a frame. */
export const linkId = (from: string, to: string) => `${from}:${to}`;

const EASE_CARDS = 7;
const EASE_CAMERA = 5;
const GROW_SECONDS = 0.8;
/** The command bar floats over this much of the bottom edge. */
export const BOTTOM_INSET = 84;
const GRID = 26;

/** Dash and gap of the lines that only point at the next release, in world units. */
const LOOSE_DASH = 5;
const LOOSE_GAP = 9;
const smooth = (value: number) => value * value * (3 - 2 * value);

/** Labels on the tree are not drawn smaller than this. */
const LABEL_ZOOM = 0.8;

/**
 * The curve between two cards: under both when they stand side by side, else
 * from the side of the lower one up to the higher one.
 */
function clashCurve(a: Body, b: Body): [Point, Point, Point] {
  const [low, high] = a.y > b.y ? [a, b] : [b, a];
  const right = low.x < high.x;
  const at = (x: number, y: number) => ({ x, y });
  const under = high.y + high.height;
  if (low.y - high.y < 90) {
    const from = at(low.x + low.across * (right ? 0.72 : 0.28), low.y + low.height);
    const to = at(high.x + high.across * (right ? 0.28 : 0.72), under);
    return [from, at((from.x + to.x) / 2, Math.max(from.y, to.y) + 60), to];
  }
  const from = at(low.x + (right ? low.across : 0), low.y + low.height * 0.45);
  const to = at(high.x + high.across * (right ? 0.3 : 0.7), under);
  return [from, at(to.x + (right ? 30 : -30), Math.max(from.y, to.y + 46)), to];
}

/**
 * Moves the tree: every card, line and the camera ease towards where the
 * layout says they belong. It writes styles straight to the elements, so a
 * frame costs no React render, and it stops asking for frames once everything
 * has arrived. With reduced motion everything is simply where it belongs.
 */
export class TreeStage {
  camera: TreeCamera = { x: 0, y: 0, zoom: 1 };
  /** Runs after each frame that moved the camera. */
  onCamera: (() => void) | null = null;

  private still = false;
  private cameraTarget: TreeCamera | null = null;
  private layout: TreeLayout | null = null;
  private cards: readonly StageCard[] = [];
  private clashes: readonly StageClash[] = [];
  private bodies = new Map<string, Body>();
  private spawns = new Map<string, Point>();
  private parts = new Map<string, HTMLElement | SVGElement>();
  private refs = new Map<string, (element: HTMLElement | SVGElement | null) => void>();
  private nextY = 0;
  private held: string | null = null;
  /** The card moved last. It stays above the cards it was dropped on. */
  private raised: string | null = null;
  private pull: { from: string; to: Point } | null = null;
  private frame = 0;
  private last = 0;

  /** A stable ref callback for one element of the stage. */
  ref(part: StagePart): (element: HTMLElement | SVGElement | null) => void;
  ref(part: CardPart | ClashPart, id: string): (element: HTMLElement | SVGElement | null) => void;
  ref(part: string, id = "") {
    const key = `${part}:${id}`;
    let ref = this.refs.get(key);
    if (!ref) {
      ref = (element) => {
        if (element) this.parts.set(key, element);
        else this.parts.delete(key);
        // The form mounts after the line it belongs to stopped moving.
        if (element && part === "popover") this.placePopover();
      };
      this.refs.set(key, ref);
    }
    return ref;
  }

  private part(part: CardPart | ClashPart | StagePart, id = "") {
    return this.parts.get(`${part}:${id}`);
  }

  setStill(still: boolean) {
    this.still = still;
    this.wake();
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  /** New places and looks. The first tree appears in place; later cards grow. */
  update(layout: TreeLayout, cards: readonly StageCard[], clashes: readonly StageClash[] = []) {
    const first = this.layout === null;
    for (const { id } of this.clashes) {
      if (clashes.some((clash) => clash.id === id)) continue;
      for (const part of ["clash", "clash-label"]) this.refs.delete(`${part}:${id}`);
    }
    this.clashes = clashes;
    for (const { from, to } of this.layout?.links ?? []) {
      if (!layout.links.some((link) => link.from === from && link.to === to)) this.refs.delete(`link:${linkId(from, to)}`);
    }
    this.layout = layout;
    this.cards = cards;
    const present = new Set(cards.map((card) => card.id));
    for (const id of this.bodies.keys()) {
      if (present.has(id)) continue;
      this.bodies.delete(id);
      for (const part of ["card", "branch", "release", "spark", "alert"]) this.refs.delete(`${part}:${id}`);
    }
    for (const card of cards) {
      if (this.bodies.has(card.id)) continue;
      const place = layout.cards.get(card.id);
      if (!place) continue;
      const parent = place.ancestors[0] ? this.bodies.get(place.ancestors[0]) : undefined;
      const spawn = this.spawns.get(card.id);
      this.spawns.delete(card.id);
      const start: Point = first
        ? place
        : (spawn ?? (parent ? { x: parent.x, y: parent.y + parent.height } : { x: -M.cardWidth / 2, y: M.rootHeight }));
      this.bodies.set(card.id, {
        x: start.x,
        y: start.y,
        across: place.width,
        height: place.height,
        opacity: first ? 1 : 0,
        scale: first ? 1 : 0.4,
        gap: first && card.broken ? 1 : 0,
        width: card.lineWidth,
        grown: first ? 1 : 0,
        joined: first && card.joins ? 1 : 0,
        branch: place.lines.branch,
        release: place.lines.release,
      });
    }
    if (first) this.nextY = layout.nextReleaseY;
    this.wake();
  }

  /** A card about to be listed comes from the end of the pulled line. */
  growFromPull(id: string) {
    if (this.pull) this.spawns.set(id, { x: this.pull.to.x - M.cardWidth / 2, y: this.pull.to.y });
  }

  viewport() {
    const element = this.part("viewport");
    return { width: element?.clientWidth ?? 0, height: element?.clientHeight ?? 0 };
  }

  toWorld(clientX: number, clientY: number): Point {
    const box = this.part("viewport")?.getBoundingClientRect();
    return {
      x: (clientX - (box?.left ?? 0) - this.camera.x) / this.camera.zoom,
      y: (clientY - (box?.top ?? 0) - this.camera.y) / this.camera.zoom,
    };
  }

  private moveCamera(target: TreeCamera, now = false) {
    if (now || this.still) {
      this.camera = target;
      this.cameraTarget = null;
    } else {
      this.cameraTarget = target;
    }
    this.wake(true);
  }

  /** The whole tree, however small that makes it. */
  fit() {
    if (this.layout) this.moveCamera(fitTree(this.layout.bounds, this.viewport(), BOTTOM_INSET));
  }

  /** The first look: the whole tree, or as much of it as can still be read. */
  open() {
    if (this.layout) this.moveCamera(fitTree(this.layout.bounds, this.viewport(), BOTTOM_INSET, MIN_OPEN_ZOOM), true);
  }

  reveal(id: string) {
    const card = this.layout?.cards.get(id);
    const shown = card?.foldedInto ? this.layout?.cards.get(card.foldedInto) : card;
    if (shown) this.moveCamera(centerOnCard(shown, this.cameraTarget ?? this.camera, this.viewport(), BOTTOM_INSET));
  }

  /** Whether the card is on the tree itself, not folded into another one. */
  shows(id: string) {
    return this.layout?.cards.get(id)?.foldedInto === null;
  }

  /** Hands the keyboard back to a card, or the one it is folded into, without scrolling the canvas box. */
  focusCard(id: string) {
    this.part("card", this.layout?.cards.get(id)?.foldedInto ?? id)?.querySelector<HTMLElement>("[data-work-open]")?.focus({ preventScroll: true });
  }

  pan(dx: number, dy: number) {
    const from = this.cameraTarget ?? this.camera;
    this.moveCamera({ ...from, x: from.x + dx, y: from.y + dy }, true);
  }

  /** Zooms around a point of the viewport, by default its centre. */
  zoom(factor: number, at?: Point, now = false) {
    const { width, height } = this.viewport();
    this.moveCamera(zoomAt(this.cameraTarget ?? this.camera, factor, at ?? { x: width / 2, y: height / 2 }), now);
  }

  /** The card under the pointer follows it exactly while it is dragged. */
  hold(id: string | null) {
    this.held = id;
    if (id) this.raised = id;
    this.wake();
  }

  /** The loose line pulled out of a card, or null once it is let go. */
  setPull(pull: { from: string; to: Point } | null) {
    this.pull = pull;
    this.wake(true);
  }

  inView(): string[] {
    return this.layout ? cardsInView(this.layout, this.camera, this.viewport()) : [];
  }

  private cameraDirty = true;

  private wake(camera = false) {
    if (camera) this.cameraDirty = true;
    if (this.frame) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.step);
  }

  private step = (now: number) => {
    this.frame = 0;
    const dt = Math.min(0.05, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    const cameraMoving = this.stepCamera(dt);
    const cardsMoving = this.stepCards(dt);
    if (cameraMoving || cardsMoving) this.frame = requestAnimationFrame(this.step);
  };

  private stepCamera(dt: number): boolean {
    const target = this.cameraTarget;
    if (target) {
      const k = 1 - Math.exp(-dt * EASE_CAMERA);
      const { x, y, zoom } = this.camera;
      const next = { x: x + (target.x - x) * k, y: y + (target.y - y) * k, zoom: zoom + (target.zoom - zoom) * k };
      const arrived = Math.abs(target.zoom - next.zoom) < 0.0005 && Math.hypot(target.x - next.x, target.y - next.y) < 0.4;
      this.camera = arrived ? target : next;
      if (arrived) this.cameraTarget = null;
    }
    if (!target && !this.cameraDirty) return false;
    this.cameraDirty = false;
    const { x, y, zoom } = this.camera;
    const world = this.part("world");
    if (world) world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    const viewport = this.part("viewport");
    if (viewport) {
      viewport.style.backgroundSize = `${GRID * zoom}px ${GRID * zoom}px`;
      viewport.style.backgroundPosition = `${x}px ${y}px`;
    }
    this.placePopover();
    this.drawClashes();
    this.onCamera?.();
    return this.cameraTarget !== null;
  }

  /** Keeps the new sub-task form at the end of the pulled line, on screen. */
  private placePopover() {
    const popover = this.part("popover") as HTMLElement | undefined;
    if (!popover || !this.pull) return;
    const { width, height } = this.viewport();
    const clamp = (value: number, high: number) => Math.max(8, Math.min(Math.max(8, high), value));
    const x = this.camera.x + this.pull.to.x * this.camera.zoom - popover.offsetWidth / 2;
    const y = this.camera.y + this.pull.to.y * this.camera.zoom;
    popover.style.transform = `translate(${clamp(x, width - popover.offsetWidth - 8)}px, ${clamp(
      y,
      height - popover.offsetHeight - BOTTOM_INSET,
    )}px)`;
  }

  private stepCards(dt: number): boolean {
    const { layout } = this;
    if (!layout) return false;
    const k = this.still ? 1 : 1 - Math.exp(-dt * EASE_CARDS);
    const grow = this.still ? 1 : dt / GROW_SECONDS;
    let moving = false;
    /** Eases one value and notes whether it still has a way to go. */
    const ease = (from: number, to: number, epsilon: number, rate = k) => {
      const next = from + (to - from) * rate;
      if (Math.abs(to - next) < epsilon) return to;
      moving = true;
      return next;
    };
    const advance = (from: number, to: 0 | 1) => {
      if (to === 0 || from >= 1) return to;
      const next = Math.min(1, from + grow);
      if (next < 1) moving = true;
      return next;
    };

    /** A line keeps its shape while it moves; one that turns differently changes at once. */
    const bend = (from: readonly Point[], to: readonly Point[], rate: number): readonly Point[] =>
      from === to || from.length !== to.length
        ? to
        : from.map((point, i) => ({ x: ease(point.x, to[i]!.x, 0.3, rate), y: ease(point.y, to[i]!.y, 0.3, rate) }));

    this.nextY = ease(this.nextY, layout.nextReleaseY, 0.3);
    const next = this.part("next");
    if (next) next.style.transform = `translate(${-M.cardWidth / 2}px, ${this.nextY}px)`;

    for (const card of this.cards) {
      const body = this.bodies.get(card.id);
      const place = layout.cards.get(card.id);
      if (!body || !place) continue;
      const shown = place.foldedInto === null;
      // Under the pointer a card does not ease, and neither do the parts of a frame.
      const rate = this.held !== null && (this.held === card.id || this.held === place.frame) ? 1 : k;
      body.x = ease(body.x, place.x, 0.3, rate);
      body.y = ease(body.y, place.y, 0.3, rate);
      body.across = ease(body.across, place.width, 0.3);
      body.height = ease(body.height, place.height, 0.3);
      body.scale = ease(body.scale, shown ? 1 : 0.1, 0.005);
      body.opacity = ease(body.opacity, shown ? (card.dimmed ? 0.16 : 1) : 0, 0.005);
      body.gap = ease(body.gap, card.broken ? 1 : 0, 0.005);
      body.width = ease(body.width, card.lineWidth, 0.02);
      body.grown = advance(body.grown, 1);
      body.joined = advance(body.joined, card.joins ? 1 : 0);
      const lineRate = this.held === null ? k : 1;
      body.branch = bend(body.branch, place.lines.branch, lineRate);
      body.release = bend(body.release, place.lines.release, lineRate);
    }
    for (const card of this.cards) this.draw(card, layout);
    this.drawLinks();
    this.drawClashes();
    this.drawPull();
    return moving;
  }

  private draw(card: StageCard, layout: TreeLayout) {
    const body = this.bodies.get(card.id);
    if (!body) return;
    const gone = body.opacity < 0.02;
    const element = this.part("card", card.id);
    if (element) {
      element.style.transform = `translate(${body.x}px, ${body.y}px) scale(${body.scale})`;
      element.style.width = `${body.across}px`;
      element.style.height = `${body.height}px`;
      element.style.opacity = String(body.opacity);
      element.style.visibility = gone ? "hidden" : "";
      // A card that was dragged passes over the others, and so does a frame with its parts.
      const place = layout.cards.get(card.id);
      const above = this.raised === card.id || layout.open === card.id || !!place?.frame;
      element.style.zIndex = above ? "1" : "";
    }
    const top = { x: body.x + body.across / 2, y: body.y };
    const source = { x: 0, y: M.rootHeight };
    const branch = this.part("branch", card.id);
    if (branch) {
      branch.setAttribute("d", linePath([source, ...body.branch, top]));
      branch.setAttribute("stroke-width", String(body.width));
      branch.setAttribute("opacity", String(gone ? 0 : body.opacity * (card.faint ? 0.35 : 1)));
      const broken = body.gap > 0.02 && body.grown === 1;
      branch.setAttribute("stroke-dasharray", broken ? `${0.5 - 0.17 * body.gap} ${0.34 * body.gap} 1` : "1 1");
      branch.setAttribute("stroke-dashoffset", String(broken ? 0 : 1 - smooth(body.grown)));
    }
    const alert = this.part("alert", card.id) as HTMLElement | undefined;
    if (alert) {
      // The gap is in the middle of the line, and the badge sits in the gap.
      const line = branch as SVGPathElement | undefined;
      const middle = line?.getPointAtLength?.(line.getTotalLength() / 2) ?? {
        x: (source.x + top.x) / 2,
        y: (source.y + top.y) / 2,
      };
      alert.style.transform = `translate(${middle.x}px, ${middle.y}px) translate(-50%, -50%) scale(${body.gap})`;
      alert.style.visibility = gone || body.gap < 0.02 ? "hidden" : "";
      alert.style.opacity = String(body.opacity);
    }
    const spark = this.part("spark", card.id);
    if (spark) spark.setAttribute("opacity", String(body.grown === 1 && !gone ? body.opacity : 0));

    const release = this.part("release", card.id);
    if (release) {
      const shown = card.joins !== null && layout.cards.get(card.id)?.foldedInto === null && !gone;
      const solid = card.joins === "solid";
      release.setAttribute("opacity", String(shown ? body.opacity * (solid ? 1 : 0.22 * body.joined) : 0));
      if (shown) {
        const points = [{ x: top.x, y: body.y + body.height }, ...body.release, { x: 0, y: this.nextY }];
        release.setAttribute("d", linePath(points));
        const length = Math.max(1, lineLength(points));
        release.setAttribute("stroke-width", String(solid ? body.width : 2));
        release.setAttribute("stroke-dasharray", solid ? "1 1" : `${LOOSE_DASH / length} ${LOOSE_GAP / length}`);
        release.setAttribute("stroke-dashoffset", String(solid ? 1 - smooth(body.joined) : 0));
      }
    }
  }

  private drawLinks() {
    for (const { from, to } of this.layout?.links ?? []) {
      const [a, b] = [this.bodies.get(from), this.bodies.get(to)];
      const line = this.part("link", linkId(from, to));
      if (!a || !b || !line) continue;
      line.setAttribute("d", linePath([{ x: a.x + a.across / 2, y: a.y + a.height }, { x: b.x + b.across / 2, y: b.y }]));
      line.setAttribute("opacity", String(Math.min(a.opacity, b.opacity)));
    }
  }

  private drawClashes() {
    const { layout } = this;
    if (!layout) return;
    for (const { id, cards } of this.clashes) {
      const path = this.part("clash", id);
      const label = this.part("clash-label", id) as HTMLElement | undefined;
      // A folded card is drawn by the one it is folded into.
      const [a, b] = cards.map((card) => this.bodies.get(layout.cards.get(card)?.foldedInto ?? card));
      const opacity = a && b && a !== b ? Math.min(a.opacity, b.opacity) : 0;
      path?.setAttribute("opacity", String(opacity));
      if (label) {
        label.style.opacity = String(opacity);
        label.style.visibility = opacity < 0.02 ? "hidden" : "";
      }
      if (!a || !b || a === b) continue;
      const [from, bend, to] = clashCurve(a, b);
      path?.setAttribute("d", `M${from.x} ${from.y}Q${bend.x} ${bend.y} ${to.x} ${to.y}`);
      if (label) {
        // On the middle of the curve, and still readable from afar.
        const at = { x: (from.x + 2 * bend.x + to.x) / 4, y: (from.y + 2 * bend.y + to.y) / 4 };
        const scale = Math.max(1, LABEL_ZOOM / this.camera.zoom);
        label.style.transform = `translate(${at.x}px, ${at.y}px) translate(-50%, -50%) scale(${scale})`;
      }
    }
  }

  private drawPull() {
    const line = this.part("pull");
    if (!line) return;
    const from = this.pull && this.bodies.get(this.pull.from);
    line.setAttribute("opacity", from ? "1" : "0");
    if (from && this.pull) {
      line.setAttribute("d", linePath([{ x: from.x + from.across / 2, y: from.y + from.height }, this.pull.to]));
    }
  }

  /** The dragged card's offset after the pointer moved this far on screen. */
  dragged(from: TreeOffset, dx: number, dy: number): TreeOffset {
    return { x: from.x + dx / this.camera.zoom, y: from.y + dy / this.camera.zoom };
  }
}
