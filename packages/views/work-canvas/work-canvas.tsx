import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import type { WorkReleases } from "@multica/core/types";
import {
  WORK_TREE_METRICS,
  isFarZoom,
  layoutWorkTree,
  lineWidth,
  useWorkTreeStore,
  type CardClash,
  type TreeOffset,
} from "@multica/core/work-tree";
import { buttonVariants } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { useReleaseLabel } from "./release-dialogs";
import { ClashLabel } from "./clash";
import { AlertBadge, WorkCard, lineColor } from "./work-card";
import type { StageCard, TreeStage } from "./tree-stage";
import { SharedCard } from "./shared-card";
import { picturedPullRequests, useResults } from "./run-result";
import { openPullRequests, type SharedNode, type WorkNode } from "./use-work-tree";

/** Waits this long for a second click before one click opens the chat beside the tree. */
export const DOUBLE_CLICK_MS = 230;
/** Cards whose comments and runs are read at once. */
export const CLOSE_UP_LIMIT = 30;
const DRAG_THRESHOLD = 6;
const NO_CARDS: readonly string[] = [];
/** How often cards coming into view are looked up while the camera moves. */
const LOOK_MS = 200;
/** Finished cards without a pull request have no buttons to leave room for. */
const FINISHED_HEIGHT = 104;
/** A card whose result is running shows its picture. */
const PICTURED_HEIGHT = 238;
/** A shared card always says what is inside. */
const SHARED_MERGED_HEIGHT = 118;

type Gesture =
  | { kind: "pan"; x: number; y: number }
  | { kind: "move"; id: string; x: number; y: number; from: TreeOffset }
  | { kind: "pull"; id: string };

/** Where a pulled line ends, and what letting go there does. */
export interface PullEnd {
  /** What will happen, or why nothing will. */
  text: string;
  act?: () => void;
  /** It ends at the next release. */
  release?: boolean;
}

export interface WorkCanvasProps {
  nodes: readonly WorkNode[];
  shared: readonly SharedNode[];
  clashes: readonly CardClash[];
  /** What a card is called in a sentence. */
  nameOf: (id: string) => string;
  onClash: (id: string) => void;
  /** The shared card being updated, if any. */
  updatingShared: string | null;
  releases: WorkReleases | undefined;
  stage: TreeStage;
  still: boolean;
  selectedId: string | null;
  /** Matches the search and the filter. */
  matches: (node: WorkNode) => boolean;
  closeUp: ReadonlySet<string>;
  /** Reports the cards whose comments and runs are worth reading. */
  onLook: (ids: readonly string[]) => void;
  onOpen: (id: string, full: boolean) => void;
  /** A line was pulled out of a card and let go in empty space. */
  onPull: (id: string) => void;
  onPullStart: () => void;
  /** What a line from this card to the next release does. */
  toNextRelease: (id: string) => PullEnd;
  /** What a line from one card to another does; null when nothing at all. */
  toCard: (from: string, onto: string) => PullEnd | null;
  /** Cards whose branch can become one shared pull request. */
  assemblable: ReadonlySet<string>;
  onAssemble: (id: string) => void;
  onSplit: (id: string) => void;
  onDecide: (id: string, accept: boolean) => void;
  /** Cards whose proposals are being accepted or removed. */
  deciding: ReadonlySet<string>;
  onSplitShared: (id: string) => void;
  onUpdateShared: (id: string) => void;
  onNextRelease: () => void;
  onPastReleases: () => void;
  onMerge: (id: string) => void;
  onTakeOut: (id: string) => void;
  children?: ReactNode;
}

export function WorkCanvas({
  nodes,
  shared,
  clashes,
  nameOf,
  onClash,
  updatingShared,
  releases,
  stage,
  still,
  selectedId,
  matches,
  closeUp,
  onLook,
  onOpen,
  onPull,
  onPullStart,
  toNextRelease,
  toCard,
  assemblable,
  onAssemble,
  onSplit,
  onDecide,
  deciding,
  onSplitShared,
  onUpdateShared,
  onNextRelease,
  onPastReleases,
  onMerge,
  onTakeOut,
  children,
}: WorkCanvasProps) {
  const { t } = useT("work");
  const svgId = useId();
  const foldedIds = useWorkTreeStore((s) => s.folded);
  const savedOffsets = useWorkTreeStore((s) => s.offsets);
  const setFolded = useWorkTreeStore((s) => s.setFolded);
  const setOffset = useWorkTreeStore((s) => s.setOffset);
  const [drag, setDrag] = useState<{ id: string; offset: TreeOffset } | null>(null);
  const [pullEnd, setPullEnd] = useState<PullEnd | null>(null);
  const releaseLabel = useReleaseLabel();
  const [panning, setPanning] = useState(false);
  const [far, setFar] = useState(false);

  const folded = useMemo(() => new Set(foldedIds), [foldedIds]);
  const offsets = useMemo(
    () => (drag ? { ...savedOffsets, [drag.id]: drag.offset } : savedOffsets),
    [savedOffsets, drag],
  );
  const { data: results } = useResults(false);
  const pictured = useMemo(() => picturedPullRequests(results?.runs), [results]);
  const cards = useMemo(
    () => [
      ...nodes.map((node) => ({
        id: node.issue.id,
        parentId: node.issue.parent_issue_id,
        ...(node.finished && node.inNext.length === 0 ? { height: FINISHED_HEIGHT }
          : openPullRequests(node).some((pr) => pictured.has(pr.id)) ? { height: PICTURED_HEIGHT } : {}),
      })),
      ...shared.map(({ shared: { id }, state, cardIds }) => ({
        id,
        parentId: null,
        sourceIds: cardIds,
        ...(state.kind === "merged" ? { height: SHARED_MERGED_HEIGHT } : {}),
      })),
    ],
    [nodes, shared, pictured],
  );
  const layout = useMemo(() => layoutWorkTree({ cards, folded, offsets }), [cards, folded, offsets]);

  const waiting = useMemo(() => new Set(nodes.filter((node) => node.waits).map((node) => node.issue.id)), [nodes]);
  const proposals = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { issue, proposed } of nodes) {
      const parent = issue.parent_issue_id;
      if (proposed && parent) counts.set(parent, (counts.get(parent) ?? 0) + 1);
    }
    return counts;
  }, [nodes]);
  const stageClashes = useMemo(
    () => clashes.map(({ id, sides: [a, b] }) => ({ id, cards: [a.cardId, b.cardId] as const })),
    [clashes],
  );
  const sharedCards = useMemo(() => new Set(shared.map((node) => node.shared.id)), [shared]);
  const matching = useMemo(() => new Set(nodes.filter(matches).map((node) => node.issue.id)), [nodes, matches]);
  const stageCards = useMemo(
    () => [
      ...nodes.map((node): StageCard => {
        const { issue, state } = node;
        const place = layout.cards.get(issue.id)!;
        const isFolded = folded.has(issue.id);
        const shownBelow = !isFolded && place.descendants.length > 0;
        return {
          id: issue.id,
          parentId: place.ancestors[0] ?? null,
          lineWidth: lineWidth(node.changed),
          broken: state.tone === "bad",
          faint: state.kind === "stopped" || state.kind === "not_started" || state.kind === "in_progress" || state.kind === "no_agent",
          dimmed: !matching.has(issue.id) && !(isFolded && place.descendants.some((id) => matching.has(id))),
          joins: place.joinedBy
            ? "solid"
            : state.kind !== "merged"
              ? shownBelow
                ? null
                : "loose"
              : // Without a release record, merged is all there is to go by.
                !releases || node.inNext.length > 0
                ? "solid"
                : null,
        };
      }),
      ...shared.map((node): StageCard => {
        const { additions = 0, deletions = 0 } = node.shared.pull_request;
        return {
          id: node.shared.id,
          // It has no line from above; this is where it grows out of.
          parentId: node.cardIds[0] ?? null,
          lineWidth: lineWidth(additions + deletions || null),
          broken: false,
          faint: false,
          dimmed: node.issueIds.size > 0 && ![...node.issueIds].some((id) => matching.has(id)),
          joins: layout.cards.get(node.shared.id)!.joinedBy || node.state.kind === "merged" ? "solid" : "loose",
        };
      }),
    ],
    [nodes, shared, layout, folded, matching, releases],
  );

  // Which cards are on screen, and whether they can be read there. Asked a few
  // times a second while the camera moves, and once more when it has stopped.
  const sharedIds = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    sharedIds.current = sharedCards;
  }, [sharedCards]);
  const farRef = useRef(false);
  const lookTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const look = useCallback(() => {
    lookTimer.current = null;
    const inView = stage.inView().filter((id) => !sharedIds.current.has(id));
    // From afar only a small tree is read: its states are worth it, its text is not shown.
    onLook(farRef.current && inView.length > CLOSE_UP_LIMIT ? NO_CARDS : inView);
  }, [onLook, stage]);
  const lookSoon = useCallback(() => {
    lookTimer.current ??= setTimeout(look, LOOK_MS);
  }, [look]);
  useEffect(() => {
    stage.onCamera = () => {
      const next = isFarZoom(stage.camera.zoom, farRef.current);
      if (next !== farRef.current) {
        farRef.current = next;
        setFar(next);
      }
      lookSoon();
    };
    return () => {
      stage.onCamera = null;
      if (lookTimer.current) clearTimeout(lookTimer.current);
      lookTimer.current = null;
    };
  }, [stage, lookSoon]);

  useLayoutEffect(() => stage.setStill(still), [stage, still]);
  useEffect(() => () => stage.destroy(), [stage]);
  const placed = useRef(false);
  useLayoutEffect(() => {
    stage.update(layout, stageCards, stageClashes);
    if (!placed.current) {
      placed.current = true;
      stage.open();
    }
  }, [stage, layout, stageCards, stageClashes]);
  useEffect(lookSoon, [layout, lookSoon]);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const setViewport = useCallback(
    (element: HTMLDivElement | null) => {
      viewportRef.current = element;
      stage.ref("viewport")(element);
    },
    [stage],
  );
  // React listens to wheel passively, and the page behind must not zoom.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if ((event.target as Element).closest("[role=dialog]")) return;
      event.preventDefault();
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      if (event.ctrlKey || event.metaKey) {
        const box = viewport.getBoundingClientRect();
        const at = { x: event.clientX - box.left, y: event.clientY - box.top };
        stage.zoom(Math.exp(-event.deltaY * unit * 0.005), at, true);
      } else {
        // Shift turns a plain mouse wheel sideways.
        const sideways = event.shiftKey && event.deltaX === 0;
        stage.pan(-(sideways ? event.deltaY : event.deltaX) * unit, sideways ? 0 : -event.deltaY * unit);
      }
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [stage]);

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ start: { x: number; y: number }; live: boolean; action: Gesture } | null>(null);
  /** The click that ends a drag opens nothing. */
  const dragged = useRef(false);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (clickTimer.current && clearTimeout(clickTimer.current)), []);

  const cardOf = (target: EventTarget | null) =>
    (target as Element | null)?.closest<HTMLElement>("[data-work-card]")?.dataset.workCard;
  /** Dialogs and forms portal out of the canvas but still bubble through it. */
  const isCanvasEvent = (event: PointerEvent | MouseEvent) =>
    event.currentTarget.contains(event.target as Node) && !(event.target as Element).closest("[data-work-control]");

  /**
   * What a pulled line does where the pointer is: null over the empty canvas,
   * and "nothing" over a card that takes no line. Capture retargets pointer
   * events, so look up what is there.
   */
  const endAt = (from: string, at: { x: number; y: number }): PullEnd | "nothing" | null => {
    const under = document.elementFromPoint?.(at.x, at.y) ?? null;
    if (under?.closest("[data-work-release=next]")) return toNextRelease(from);
    const onto = cardOf(under);
    if (!onto) return null;
    return (onto !== from && toCard(from, onto)) || "nothing";
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !isCanvasEvent(event)) return;
    const at = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, at);
    dragged.current = false;
    if (pointers.current.size > 1) {
      // A second finger turns whatever the first one did into a pinch.
      gesture.current = null;
      stage.hold(null);
      stage.setPull(null);
      setPullEnd(null);
      setDrag(null);
      return;
    }
    const id = cardOf(event.target);
    const pulls = id && (event.target as Element).closest("[data-work-port]");
    const action: Gesture = pulls
      ? { kind: "pull", id }
      : id
        ? { kind: "move", id, ...at, from: savedOffsets[id] ?? { x: 0, y: 0 } }
        : { kind: "pan", ...at };
    gesture.current = { start: at, live: false, action };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const at = { x: event.clientX, y: event.clientY };
    if (pointers.current.size === 2) {
      const other = [...pointers.current].find(([id]) => id !== event.pointerId)![1];
      const span = (point: { x: number; y: number }) => Math.max(1, Math.hypot(point.x - other.x, point.y - other.y));
      const box = event.currentTarget.getBoundingClientRect();
      const middle = { x: (at.x + other.x) / 2 - box.left, y: (at.y + other.y) / 2 - box.top };
      stage.pan((at.x - before.x) / 2, (at.y - before.y) / 2);
      stage.zoom(span(at) / span(before), middle, true);
      dragged.current = true;
      pointers.current.set(event.pointerId, at);
      return;
    }
    pointers.current.set(event.pointerId, at);
    const current = gesture.current;
    if (!current) return;
    if (!current.live) {
      if (Math.hypot(at.x - current.start.x, at.y - current.start.y) < DRAG_THRESHOLD) return;
      current.live = true;
      dragged.current = true;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      if (current.action.kind === "pan") setPanning(true);
      if (current.action.kind === "move") stage.hold(current.action.id);
      if (current.action.kind === "pull") onPullStart();
    }
    const { action } = current;
    if (action.kind === "pan") stage.pan(at.x - before.x, at.y - before.y);
    else if (action.kind === "pull") {
      stage.setPull({ from: action.id, to: stage.toWorld(at.x, at.y) });
      const found = endAt(action.id, at);
      const end = found === "nothing" ? null : found;
      setPullEnd((current) => (current?.text === end?.text ? current : end));
    } else setDrag({ id: action.id, offset: stage.dragged(action.from, at.x - action.x, at.y - action.y) });
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    const current = gesture.current;
    gesture.current = null;
    setPanning(false);
    if (!current?.live) return;
    const { action } = current;
    const cancelled = event.type === "pointercancel";
    if (action.kind === "move") {
      stage.hold(null);
      setDrag(null);
      if (!cancelled) {
        setOffset(action.id, stage.dragged(action.from, event.clientX - action.x, event.clientY - action.y));
      }
    } else if (action.kind === "pull") {
      setPullEnd(null);
      const end = cancelled ? "nothing" : endAt(action.id, { x: event.clientX, y: event.clientY });
      // Only an issue can get a sub-issue.
      if (end === null && !sharedIds.current.has(action.id)) {
        onPull(action.id);
        return;
      }
      stage.setPull(null);
      if (end === null || end === "nothing") return;
      if (end.act) end.act();
      else toast(end.text);
    }
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (dragged.current && event.detail !== 0) {
      dragged.current = false;
      return;
    }
    const id = isCanvasEvent(event) ? cardOf(event.target) : undefined;
    if (!id) return;
    if (clickTimer.current) clearTimeout(clickTimer.current);
    if ((event.target as Element).closest("[data-work-port]")) {
      if (sharedIds.current.has(id)) return;
      // Without dragging, the new sub-task starts right below its card.
      const place = layout.cards.get(id)!;
      onPullStart();
      stage.setPull({
        from: id,
        to: { x: place.x + WORK_TREE_METRICS.cardWidth / 2, y: place.y + place.height + 50 },
      });
      onPull(id);
      return;
    }
    if (sharedIds.current.has(id)) {
      onMerge(id);
      return;
    }
    if (event.detail >= 2) onOpen(id, true);
    // Enter and Space report no click count, and cannot double click.
    else if (event.detail === 0) onOpen(id, false);
    else clickTimer.current = setTimeout(() => onOpen(id, false), DOUBLE_CLICK_MS);
  };

  const openBeside = useCallback((id: string) => onOpen(id, false), [onOpen]);
  const onFocus = useCallback((id: string) => stage.reveal(id), [stage]);
  const last = releases?.releases[0];
  const merged = releases
    ? releases.next.items.length + releases.next.hidden_count
    : nodes.filter((node) => node.state.kind === "merged").length;

  return (
    // The cards inside carry the keyboard; the canvas itself only pans.
    <div
      ref={setViewport}
      data-slot="work-canvas"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onClick={onClick}
      // Focus moving to a card off screen must move the camera, not the box.
      onScroll={(event) => event.currentTarget.scrollTo?.(0, 0)}
      className={cn(
        "absolute inset-0 touch-none overflow-hidden bg-[radial-gradient(var(--border)_1px,transparent_1px)] select-none",
        panning ? "cursor-grabbing" : "cursor-grab",
      )}
    >
      <div ref={stage.ref("world")} className="absolute top-0 left-0 origin-top-left">
        <svg aria-hidden className="pointer-events-none absolute top-0 left-0 size-px overflow-visible" fill="none" strokeLinecap="round">
          {nodes.map((node) => {
            const { issue, state } = node;
            const pathId = `${svgId}-${issue.id}`;
            return (
              <g
                key={issue.id}
                style={{ "--work-line": lineColor(issue.number) } as CSSProperties}
                className={cn(state.tone === "ask" && node.waits && "animate-pulse motion-reduce:animate-none")}
              >
                <path ref={stage.ref("release", issue.id)} pathLength={1} className="stroke-(--work-line)" />
                <path
                  ref={stage.ref("branch", issue.id)}
                  id={pathId}
                  pathLength={1}
                  className={
                    state.tone === "bad" ? "stroke-destructive" : state.tone === "ask" ? "stroke-warning" : "stroke-(--work-line)"
                  }
                />
                {state.kind === "working" && !still && (
                  <circle ref={stage.ref("spark", issue.id)} r={5} className="fill-(--work-line)">
                    <animateMotion dur="2s" repeatCount="indefinite">
                      <mpath href={`#${pathId}`} />
                    </animateMotion>
                  </circle>
                )}
              </g>
            );
          })}
          {shared.map(({ shared: { id, pull_request: pr } }) => (
            <path
              key={id}
              ref={stage.ref("release", id)}
              pathLength={1}
              style={{ "--work-line": lineColor(pr.number) } as CSSProperties}
              className="stroke-(--work-line)"
            />
          ))}
          {clashes.map(({ id, kind }) => (
            <path
              key={id}
              ref={stage.ref("clash", id)}
              strokeWidth={2.5}
              strokeDasharray="1 7"
              className={kind === "lines" ? "stroke-destructive" : "stroke-muted-foreground"}
            />
          ))}
          <path ref={stage.ref("pull")} className="stroke-foreground" strokeWidth={3} strokeDasharray="6 8" />
        </svg>
        <ReleaseNode
          className="-left-30"
          far={far}
          title={last?.name ?? t(($) => $.release.last)}
          detail={last ? releaseLabel(last) : releases ? t(($) => $.release.none_yet) : t(($) => $.release.not_loaded)}
          action={last ? t(($) => $.release.show) : undefined}
          onClick={onPastReleases}
        />
        <ReleaseNode
          ref={stage.ref("next")}
          far={far}
          open
          title={t(($) => $.release.next)}
          detail={merged > 0 ? t(($) => $.release.merged, { count: merged }) : t(($) => $.release.nothing_merged)}
          action={
            !releases || merged === 0
              ? undefined
              : releases.can_release
                ? t(($) => $.release.make)
                : t(($) => $.release.show)
          }
          onClick={onNextRelease}
          aimed={pullEnd?.release}
        />
        {nodes.map((node) => {
          const { id } = node.issue;
          const place = layout.cards.get(id)!;
          return (
            <WorkCard
              key={id}
              node={node}
              stage={stage}
              far={far}
              closeUp={closeUp.has(id)}
              folded={folded.has(id)}
              hidden={place.foldedInto !== null}
              subTasks={place.descendants.filter((other) => !sharedCards.has(other)).length}
              waiting={(waiting.has(id) ? 1 : 0) + place.descendants.filter((other) => waiting.has(other)).length}
              selected={selectedId === id}
              onFold={setFolded}
              onFocus={onFocus}
              onMerge={onMerge}
              onTakeOut={onTakeOut}
              canAssemble={assemblable.has(id)}
              onAssemble={onAssemble}
              onSplit={onSplit}
              proposals={proposals.get(id) ?? 0}
              onDecide={onDecide}
              deciding={deciding.has(id)}
            />
          );
        })}
        {shared.map((node) => (
          <SharedCard
            key={node.shared.id}
            node={node}
            stage={stage}
            far={far}
            hidden={layout.cards.get(node.shared.id)!.foldedInto !== null}
            onFocus={onFocus}
            onMerge={onMerge}
            onSplit={onSplitShared}
            onUpdate={onUpdateShared}
            updating={updatingShared === node.shared.id}
          />
        ))}
        {clashes.map((clash) => {
          const [a, b] = clash.sides;
          const [from, to] = [a, b].map(({ cardId }) => layout.cards.get(cardId)?.foldedInto ?? cardId);
          return (
            <ClashLabel
              key={clash.id}
              id={clash.id}
              clash={clash}
              names={[nameOf(a.cardId), nameOf(b.cardId)]}
              stage={stage}
              hidden={from === to}
              onOpen={onClash}
            />
          );
        })}
        {nodes.map(
          (node) =>
            node.state.tone === "bad" && (
              <AlertBadge key={node.issue.id} node={node} stage={stage} onOpen={openBeside} />
            ),
        )}
      </div>
      {pullEnd && (
        <p
          role="status"
          className={cn(
            "pointer-events-none absolute top-3 left-1/2 max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-md border bg-popover px-3 py-1.5 text-label text-popover-foreground shadow-floating",
            !pullEnd.act && "text-destructive",
          )}
        >
          {pullEnd.text}
        </p>
      )}
      {children}
    </div>
  );
}

function ReleaseNode({
  ref,
  far,
  open = false,
  title,
  detail,
  action,
  onClick,
  aimed = false,
  className,
}: {
  ref?: (element: HTMLElement | null) => void;
  far: boolean;
  /** The next release: still collecting work. */
  open?: boolean;
  title: string;
  detail: string;
  /** What a click does. Without one the release cannot be opened. */
  action?: string;
  onClick: () => void;
  /** A pulled line is over it. */
  aimed?: boolean;
  className?: string;
}) {
  return (
    <button
      ref={ref}
      type="button"
      data-work-control=""
      data-work-release={open ? "next" : "last"}
      disabled={!action}
      onClick={onClick}
      className={cn(
        "enabled:cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring",
        aimed && "ring-4 ring-ring/40",
        "absolute top-0 flex min-h-14.5 w-60 flex-col items-center justify-center rounded-lg border px-3 py-1.5 text-center",
        open ? "left-0 border-dashed border-muted-foreground bg-card text-card-foreground" : "bg-primary text-primary-foreground",
        className,
      )}
    >
      <span className={cn("font-medium", far ? "text-display-sm" : "text-body")}>{title}</span>
      <span className={cn("opacity-80", far ? "sr-only" : "text-caption")}>{detail}</span>
      {action && !far && (
        <span className={buttonVariants({ size: "xs", variant: open ? "default" : "secondary", className: "mt-1" })}>{action}</span>
      )}
    </button>
  );
}
