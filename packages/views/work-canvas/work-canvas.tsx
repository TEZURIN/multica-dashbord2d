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
  mostUrgent,
  partRows,
  resolveContainers,
  useWorkTreeStore,
  type CardClash,
  type TreeCardInput,
  type TreeOffset,
  type WorkCardTone,
} from "@multica/core/work-tree";
import { buttonVariants } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { useReleaseLabel } from "./release-dialogs";
import { ClashLabel } from "./clash";
import { BigCard, SharedFrame, TaskFrame, type CardBranch } from "./card-frame";
import { AlertBadge, WorkCard, lineColor, type CardHandlers } from "./work-card";
import { linkId, type StageCard, type TreeStage } from "./tree-stage";
import { SharedCard } from "./shared-card";
import { canLeaveShared } from "./shared-dialogs";
import { isReviewed, isSharedReviewed } from "./role-actions";
import { picturedPullRequests, useResults } from "./run-result";
import { isDone, openPullRequests, treeInputs, type SharedNode, type WorkNode } from "./use-work-tree";

/** Waits this long for a second click before one click opens the chat beside the tree. */
export const DOUBLE_CLICK_MS = 230;
/** Cards whose comments and runs are read at once. */
export const CLOSE_UP_LIMIT = 30;
const DRAG_THRESHOLD = 6;
const NO_CARDS: readonly string[] = [];
const NONE_HIDDEN: ReadonlySet<string> = new Set();
const NO_OFFSETS: Readonly<Record<string, TreeOffset>> = {};
/** How often cards coming into view are looked up while the camera moves. */
const LOOK_MS = 200;
/** Finished cards without a pull request have no buttons to leave room for. */
const FINISHED_HEIGHT = 104;
/** A card whose result is running shows its picture. */
const PICTURED_HEIGHT = 238;
/** A shared card always says what is inside. */
const SHARED_MERGED_HEIGHT = 118;
/** The line about the review of open pull requests. */
const REVIEW_HEIGHT = 28;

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

/** A release at one end of a past tree. */
export interface TreeEnd {
  title: string;
  detail: string;
  /** What a click does. Without one it leads nowhere. */
  action: string | undefined;
  onClick: () => void;
}

/**
 * What is directly inside each card that has something inside. A shared pull
 * request counts a task with parts of its own too, which keeps its own place.
 */
function partsByCard(inputs: readonly TreeCardInput[]) {
  const containers = resolveContainers(inputs);
  const byId = new Map(inputs.map((input) => [input.id, input]));
  const parts = new Map<string, Set<TreeCardInput>>();
  const put = (into: string, part: TreeCardInput) => parts.set(into, (parts.get(into) ?? new Set()).add(part));
  for (const input of inputs) {
    const container = containers.get(input.id);
    if (container) put(container, input);
    for (const source of input.sourceIds ?? []) {
      const part = byId.get(source);
      if (part && source !== input.id) put(input.id, part);
    }
  }
  return { containers, parts };
}

export interface WorkCanvasProps {
  nodes: readonly WorkNode[];
  shared: readonly SharedNode[];
  /** Cards left out of the tree. What they are inside still counts them. */
  hiddenIds?: ReadonlySet<string>;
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
  /** The card that is open in place. */
  openFrame: string | null;
  onFrame: (id: string | null) => void;
  /** Parts side by side in it, at most. */
  columns: number;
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
  /** The tree between two releases that are out. It can be looked at, and nothing else. */
  past?: { from: TreeEnd; to: TreeEnd };
  children?: ReactNode;
}

export function WorkCanvas({
  nodes: allNodes,
  shared: allShared,
  hiddenIds = NONE_HIDDEN,
  clashes: allClashes,
  nameOf,
  onClash,
  updatingShared,
  releases,
  stage,
  still,
  selectedId,
  openFrame,
  onFrame,
  columns,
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
  past,
  children,
}: WorkCanvasProps) {
  const { t } = useT("work");
  const svgId = useId();
  const savedOffsets = useWorkTreeStore((s) => s.offsets);
  const setOffset = useWorkTreeStore((s) => s.setOffset);
  const [drag, setDrag] = useState<{ id: string; offset: TreeOffset } | null>(null);
  const [pullEnd, setPullEnd] = useState<PullEnd | null>(null);
  const releaseLabel = useReleaseLabel();
  const [panning, setPanning] = useState(false);
  const [far, setFar] = useState(false);

  const viewOnly = past !== undefined;
  const nodes = useMemo(() => allNodes.filter((node) => !hiddenIds.has(node.issue.id)), [allNodes, hiddenIds]);
  const shared = useMemo(() => allShared.filter((node) => !hiddenIds.has(node.shared.id)), [allShared, hiddenIds]);
  const clashes = useMemo(
    () => allClashes.filter(({ sides }) => !sides.some((side) => hiddenIds.has(side.cardId))),
    [allClashes, hiddenIds],
  );
  const offsets = useMemo(
    // Cards were moved on the current tree, where the same ones may stand.
    () => (viewOnly ? NO_OFFSETS : drag ? { ...savedOffsets, [drag.id]: drag.offset } : savedOffsets),
    [savedOffsets, drag, viewOnly],
  );
  const { data: results } = useResults(false);
  const pictured = useMemo(() => picturedPullRequests(results?.runs), [results]);
  const { cards, containers, parts } = useMemo(() => {
    const inputs = treeInputs(nodes, shared);
    const { containers, parts } = partsByCard(inputs);
    const heights = new Map<string, number>();
    for (const node of nodes) {
      const { id } = node.issue;
      // A card that opens in place looks the same whatever its own state is.
      if (containers.get(id) === null && parts.has(id)) continue;
      if (node.finished && node.inNext.length === 0) heights.set(id, FINISHED_HEIGHT);
      else {
        const height = openPullRequests(node).some((pr) => pictured.has(pr.id)) ? PICTURED_HEIGHT : WORK_TREE_METRICS.cardHeight;
        heights.set(id, height + (isReviewed(node) ? REVIEW_HEIGHT : 0));
      }
    }
    for (const node of shared) {
      const { id } = node.shared;
      if (node.state.kind === "merged") heights.set(id, SHARED_MERGED_HEIGHT);
      else if (isSharedReviewed(node)) heights.set(id, WORK_TREE_METRICS.cardHeight + REVIEW_HEIGHT);
    }
    return { cards: inputs.map((input) => ({ ...input, height: heights.get(input.id) })), containers, parts };
  }, [nodes, shared, pictured]);
  const layout = useMemo(
    () => layoutWorkTree({ cards, open: openFrame, columns, offsets }),
    [cards, openFrame, columns, offsets],
  );

  /** Everything inside each card, with what is left out of the tree. */
  const allParts = useMemo(() => partsByCard(treeInputs(allNodes, allShared)).parts, [allNodes, allShared]);
  /** What each card says about the cards inside it. */
  const branches = useMemo(() => {
    const byId = new Map(allNodes.map((node) => [node.issue.id, node]));
    const looks = new Map<string, { number: number; tone: WorkCardTone }>([
      ...nodes.map(({ issue, state }) => [issue.id, { number: issue.number, tone: state.tone }] as const),
      ...shared.map(({ shared: one, state }) => [one.id, { number: one.pull_request.number, tone: state.tone }] as const),
    ]);
    const within = (id: string, from: typeof parts, found = new Set<string>()): Set<string> => {
      for (const part of from.get(id) ?? []) {
        if (found.has(part.id) || part.id === id) continue;
        found.add(part.id);
        within(part.id, from, found);
      }
      return found;
    };
    const accepted = (ids: Iterable<string>) => [...ids].flatMap((id) => byId.get(id) ?? []).filter((part) => !part.proposed);
    const maps = new Map<string, Pick<CardBranch, "rows" | "links"> & { inside: ReadonlySet<string> }>();
    const tasks = new Map<string, CardBranch & { all: readonly WorkNode[] }>();
    for (const [id, own] of allParts) {
      if (hiddenIds.has(id)) continue;
      const list = [...(parts.get(id) ?? [])];
      const ids = new Set(list.map((part) => part.id));
      const map = {
        rows: partRows(list).map((row) => row.map((part) => ({ id: part, ...looks.get(part)! }))),
        links: list.flatMap((part) => (part.after ?? []).filter((from) => ids.has(from)).map((from) => ({ from, to: part.id }))),
        inside: within(id, parts),
      };
      maps.set(id, map);
      const node = byId.get(id);
      if (!node) continue;
      const direct = accepted([...own].map((part) => part.id));
      const inside = accepted(map.inside);
      tasks.set(id, {
        ...map,
        done: direct.filter(isDone).length,
        total: direct.length,
        proposed: list.filter((part) => byId.get(part.id)?.proposed).length,
        // The task itself has a say only while something happens on it.
        urgent: mostUrgent([...(node.waits || node.state.run ? [node] : []), ...inside]) ?? node,
        waits: node.waits || inside.some((part) => part.waits),
        past: viewOnly,
        all: [node, ...accepted(within(id, allParts))],
      });
    }
    return { maps, tasks };
  }, [allNodes, nodes, shared, parts, allParts, hiddenIds, viewOnly]);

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
  const stageCards = useMemo(() => {
    const isPart = (id: string) => layout.cards.get(id)!.frame !== null;
    const isMatch = (id: string) =>
      matching.has(id) || [...(branches.maps.get(id)?.inside ?? [])].some((part) => matching.has(part));
    return [
      ...nodes.map((node): StageCard => {
        const { id } = node.issue;
        const branch = containers.get(id) === null ? branches.tasks.get(id) : undefined;
        const { state } = branch?.urgent ?? node;
        const all = branch?.all ?? [node];
        const changed = all.flatMap((one) => one.changed ?? []);
        const merged = branch && branch.total > 0
          ? branch.done === branch.total && all.some((one) => one.state.kind === "merged")
          : node.state.kind === "merged";
        return {
          id,
          lineWidth: lineWidth(changed.length > 0 ? changed.reduce((sum, one) => sum + one, 0) : null),
          broken: state.tone === "bad",
          faint: state.kind === "stopped" || state.kind === "not_started" || state.kind === "in_progress" || state.kind === "no_agent",
          dimmed: !isMatch(id),
          joins: isPart(id)
            ? null
            : !merged
              ? "loose"
              : // Without a release record, merged is all there is to go by.
                !releases || all.some((one) => one.inNext.length > 0)
                ? "solid"
                : null,
        };
      }),
      ...shared.map((node): StageCard => {
        const { additions = 0, deletions = 0 } = node.shared.pull_request;
        return {
          id: node.shared.id,
          lineWidth: lineWidth(additions + deletions || null),
          broken: false,
          faint: false,
          dimmed: node.issueIds.size > 0 && ![...node.issueIds].some((id) => matching.has(id)),
          joins: isPart(node.shared.id) ? null : node.state.kind === "merged" ? "solid" : "loose",
        };
      }),
    ];
  }, [nodes, shared, layout, containers, branches, matching, releases]);

  // Which cards are on screen, and whether they can be read there. Asked a few
  // times a second while the camera moves, and once more when it has stopped.
  const sharedIds = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    sharedIds.current = sharedCards;
  }, [sharedCards]);
  const insideRef = useRef(branches.maps);
  useLayoutEffect(() => {
    insideRef.current = branches.maps;
  }, [branches]);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const farRef = useRef(false);
  const lookTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const look = useCallback(() => {
    lookTimer.current = null;
    // A closed card speaks for its parts, so those are read after the ones that show.
    const shown = stage.inView();
    const inView = [...new Set([...shown, ...shown.flatMap((id) => [...(insideRef.current.get(id)?.inside ?? [])])])].filter(
      (id) => !sharedIds.current.has(id),
    );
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

  // The camera and the keyboard follow a card that opens or closes.
  const framed = useRef<string | null>(null);
  useEffect(() => {
    const before = framed.current;
    framed.current = layout.open;
    const moved = layout.open ?? before;
    if (before === layout.open || moved === null) return;
    stage.reveal(moved);
    const viewport = viewportRef.current;
    const focus = document.activeElement;
    if (!viewport || (focus !== document.body && !viewport.contains(focus))) return;
    if (layout.open === null) stage.focusCard(moved);
    else viewport.querySelector<HTMLElement>("[data-work-close]")?.focus({ preventScroll: true });
  }, [layout.open, stage]);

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

  /** The last click opened a card in place. */
  const opened = useRef(false);
  /** Whether a click shows what is inside. One level only: a part opens as a card. */
  const opens = (id: string) => parts.has(id) && containers.get(id) === null && layout.cards.get(id)?.frame === null;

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
    // Between the parts of a frame is as empty as around the cards.
    if (onto === layout.open && layout.cards.get(from)?.frame === onto) return null;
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
    const id = viewOnly ? undefined : cardOf(event.target);
    const pulls = id && (event.target as Element).closest("[data-work-port]");
    // The parts of a frame keep their order, so they move with it.
    const moves = id && (layout.cards.get(id)?.frame ?? id);
    const action: Gesture = pulls
      ? { kind: "pull", id }
      : moves
        ? { kind: "move", id: moves, ...at, from: savedOffsets[moves] ?? { x: 0, y: 0 } }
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
        to: { x: place.x + place.width / 2, y: place.y + place.height + 50 },
      });
      onPull(id);
      return;
    }
    // The second click of a double click lands on what the first one opened.
    if (event.detail >= 2 && opened.current) return;
    opened.current = false;
    if (layout.open === id) {
      // The frame itself only holds its parts; its name leads to the task.
      if (!(event.target as Element).closest("[data-work-open]")) return;
    } else if (opens(id)) {
      opened.current = true;
      onFrame(id);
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
  const latest = useRef({ onMerge, onTakeOut, onAssemble, onSplit, onDecide });
  useLayoutEffect(() => {
    latest.current = { onMerge, onTakeOut, onAssemble, onSplit, onDecide };
  });
  const handlers = useMemo(
    (): CardHandlers => ({
      onFocus: (id) => stage.reveal(id),
      onMerge: (id) => latest.current.onMerge(id),
      onTakeOut: (id) => latest.current.onTakeOut(id),
      onAssemble: (id) => latest.current.onAssemble(id),
      onSplit: (id) => latest.current.onSplit(id),
      onDecide: (id, accept) => latest.current.onDecide(id, accept),
    }),
    [stage],
  );
  const closeFrame = () => onFrame(null);
  const sharedById = new Map(shared.map((node) => [node.shared.id, node]));
  /** The parts of an open shared pull request that can leave it. */
  const host = layout.open === null ? undefined : sharedById.get(layout.open);
  const leaving = new Set(host && canLeaveShared(host) ? host.cardIds : []);
  // The cards with lines to both releases.
  const onTop = (id: string) => containers.get(id) === null && layout.cards.get(id)?.frame === null;
  const topNodes = nodes.flatMap((node) =>
    onTop(node.issue.id) ? [{ node, urgent: branches.tasks.get(node.issue.id)?.urgent ?? node }] : [],
  );
  const looseLines = (
    <>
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
    </>
  );

  const taskCard = (node: WorkNode) => {
    const { id } = node.issue;
    const place = layout.cards.get(id)!;
    const branch = branches.tasks.get(id);
    const common = { node, stage, far, closeUp: closeUp.has(id) };
    const actions = {
      handlers,
      canAssemble: assemblable.has(id),
      proposals: proposals.get(id) ?? 0,
      deciding: deciding.has(id),
    };
    if (branch && layout.open === id) {
      return <TaskFrame key={id} {...common} {...actions} selected={selectedId === id} branch={branch} onClose={closeFrame} />;
    }
    if (branch && opens(id)) {
      return (
        <BigCard
          key={id}
          {...common}
          closeUp={closeUp.has(branch.urgent.issue.id)}
          branch={branch}
          hidden={false}
          selected={selectedId === id || (selectedId !== null && branches.maps.get(id)!.inside.has(selectedId))}
          onFocus={handlers.onFocus}
        />
      );
    }
    return (
      <WorkCard
        key={id}
        {...common}
        {...actions}
        hidden={place.foldedInto !== null}
        doneParts={branch?.done}
        allParts={branch?.total}
        selected={selectedId === id}
        inShared={leaving.has(id)}
      />
    );
  };
  const sharedCard = (node: SharedNode) => {
    const { id, sources } = node.shared;
    const common = {
      node,
      stage,
      far,
      onFocus: handlers.onFocus,
      onMerge: handlers.onMerge,
      onSplit: onSplitShared,
      onUpdate: onUpdateShared,
      updating: updatingShared === id,
    };
    if (layout.open === id) {
      const loose = sources.filter(
        (source) =>
          !source.issue_ids.some((issue) => layout.cards.has(issue) || hiddenIds.has(issue)) &&
          !allShared.some((other) => other.shared.pull_request.id === source.pull_request_id),
      );
      return <SharedFrame key={id} {...common} loose={loose.map(({ number }) => `#${number}`)} onClose={closeFrame} />;
    }
    return (
      <SharedCard
        key={id}
        {...common}
        branch={opens(id) ? branches.maps.get(id) : undefined}
        hidden={layout.cards.get(id)!.foldedInto !== null}
        onTakeOut={leaving.has(id) ? handlers.onTakeOut : undefined}
      />
    );
  };
  // A frame comes first, then its lines and its parts, for the keyboard and so
  // that each lies over the one before.
  const taskById = new Map(nodes.map((node) => [node.issue.id, node]));
  const cardAt = (id: string) => {
    const node = taskById.get(id);
    const one = sharedById.get(id);
    return node ? taskCard(node) : one && sharedCard(one);
  };
  const inFrame =
    layout.open === null ? [] : (branches.maps.get(layout.open)?.rows.flat() ?? []).map(({ id }) => id).filter((id) => layout.cards.get(id)?.frame);
  const framedIds = new Set([layout.open, ...inFrame]);

  const last = releases?.releases[0];
  const merged = releases
    ? releases.next.items.length + releases.next.hidden_count
    : allNodes.filter((node) => node.state.kind === "merged").length;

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
          {topNodes.map(({ node: { issue }, urgent: { state, waits } }) => {
            const pathId = `${svgId}-${issue.id}`;
            return (
              <g
                key={issue.id}
                style={{ "--work-line": lineColor(issue.number) } as CSSProperties}
                className={cn(state.tone === "ask" && waits && "animate-pulse motion-reduce:animate-none")}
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
          {shared.map(
            ({ shared: { id, pull_request: pr } }) =>
              onTop(id) && (
                <g key={id} style={{ "--work-line": lineColor(pr.number) } as CSSProperties}>
                  <path ref={stage.ref("branch", id)} pathLength={1} className="stroke-(--work-line)" />
                  <path ref={stage.ref("release", id)} pathLength={1} className="stroke-(--work-line)" />
                </g>
              ),
          )}
          {layout.open === null && looseLines}
        </svg>
        <ReleaseNode
          className="-left-30"
          far={far}
          title={last?.name ?? t(($) => $.release.last)}
          detail={last ? releaseLabel(last) : releases ? t(($) => $.release.none_yet) : t(($) => $.release.not_loaded)}
          action={last ? t(($) => $.release.show) : releases ? t(($) => $.past.why_none) : undefined}
          onClick={onPastReleases}
          {...past?.from}
        />
        <ReleaseNode
          ref={stage.ref("next")}
          far={far}
          next
          open={!viewOnly}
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
          {...past?.to}
        />
        {[
          ...(layout.open === null
            ? []
            : [
                cardAt(layout.open),
                <svg
                  key="lines"
                  aria-hidden
                  className="pointer-events-none absolute top-0 left-0 z-1 size-px overflow-visible"
                  fill="none"
                  strokeLinecap="round"
                >
                  {layout.links.map(({ from, to }) => (
                    <path key={linkId(from, to)} ref={stage.ref("link", linkId(from, to))} strokeWidth={2} className="stroke-muted-foreground" />
                  ))}
                  {looseLines}
                </svg>,
                ...inFrame.map(cardAt),
              ]),
          ...cards.filter(({ id }) => !framedIds.has(id)).map(({ id }) => cardAt(id)),
        ]}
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
        {topNodes.map(
          ({ node: { issue }, urgent }) =>
            urgent.state.tone === "bad" && (
              <AlertBadge key={issue.id} cardId={issue.id} node={urgent} stage={stage} onOpen={openBeside} />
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
  next = false,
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
  /** The one at the bottom. */
  next?: boolean;
  /** Still collecting work. */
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
      data-work-release={next ? "next" : "last"}
      disabled={!action}
      onClick={onClick}
      className={cn(
        "enabled:cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring",
        aimed && "ring-4 ring-ring/40",
        "absolute top-0 flex min-h-14.5 w-60 flex-col items-center justify-center rounded-lg border px-3 py-1.5 text-center",
        next && "left-0",
        open ? "border-dashed border-muted-foreground bg-card text-card-foreground" : "bg-primary text-primary-foreground",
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
