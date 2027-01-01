/** The Work tree's camera. Pure math; the view owns the element and the gestures. */
import type { TreeBounds, TreeLayout } from "./layout";
import { WORK_TREE_METRICS } from "./layout";

/** Screen position of the world origin, and the scale. */
export interface TreeCamera {
  x: number;
  y: number;
  zoom: number;
}

export interface TreeViewport {
  width: number;
  height: number;
}

export const MIN_TREE_ZOOM = 0.12;
export const MAX_TREE_ZOOM = 1.8;
export const TREE_ZOOM_STEP = 1.25;
/** Opening on a big tree stops here: smaller cards cannot be read. */
export const MIN_OPEN_ZOOM = 0.5;

const FAR_BELOW = 0.62;
const NEAR_ABOVE = 0.66;

/** Two thresholds, so zooming around one of them does not flicker the cards. */
export function isFarZoom(zoom: number, wasFar: boolean): boolean {
  return zoom < (wasFar ? NEAR_ABOVE : FAR_BELOW);
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** Scales around a screen point, which stays where it is. */
export function zoomAt(camera: TreeCamera, factor: number, at: { x: number; y: number }): TreeCamera {
  const zoom = clamp(camera.zoom * factor, MIN_TREE_ZOOM, MAX_TREE_ZOOM);
  const ratio = zoom / camera.zoom;
  return { zoom, x: at.x - (at.x - camera.x) * ratio, y: at.y - (at.y - camera.y) * ratio };
}

/** Shows the whole tree, or its top when that takes a smaller zoom than `minZoom`. */
export function fitTree(
  bounds: TreeBounds,
  viewport: TreeViewport,
  bottomInset = 0,
  minZoom = MIN_TREE_ZOOM,
): TreeCamera {
  const margin = 26;
  const width = bounds.right - bounds.left + margin * 2;
  const height = bounds.bottom - bounds.top + margin * 2;
  const free = { width: Math.max(1, viewport.width), height: Math.max(1, viewport.height - bottomInset) };
  const zoom = clamp(Math.min(free.width / width, free.height / height), minZoom, 1);
  const x = free.width / 2 - ((bounds.left + bounds.right) / 2) * zoom;
  const y =
    height * zoom > free.height
      ? (margin - bounds.top) * zoom
      : free.height / 2 - ((bounds.top + bounds.bottom) / 2) * zoom;
  return { zoom, x, y };
}

/**
 * Centres one card at a size its text can be read at. A frame that does not fit
 * gets smaller for its width, and shows its top when it is too tall.
 */
export function centerOnCard(
  card: { x: number; y: number; width: number; height: number },
  camera: TreeCamera,
  viewport: TreeViewport,
  bottomInset = 0,
): TreeCamera {
  const margin = 16;
  const free = Math.max(1, viewport.height - bottomInset);
  const wide = Math.max(1, viewport.width - margin * 2) / card.width;
  const tall = (free - margin * 2) / card.height;
  const zoom = Math.max(MIN_OPEN_ZOOM, Math.min(clamp(camera.zoom, 0.75, 1), wide, Math.max(0.75, tall)));
  const height = card.height * zoom;
  return {
    zoom,
    x: viewport.width / 2 - (card.x + card.width / 2) * zoom,
    y: (height > free - margin * 2 ? margin : (free - height) / 2) - card.y * zoom,
  };
}

/** The cards that show on screen, with half a card of margin around it. */
export function cardsInView(layout: TreeLayout, camera: TreeCamera, viewport: TreeViewport): string[] {
  const { cardWidth } = WORK_TREE_METRICS;
  const margin = cardWidth / 2;
  const left = -camera.x / camera.zoom - margin;
  const top = -camera.y / camera.zoom - margin;
  const right = left + viewport.width / camera.zoom + margin * 2;
  const bottom = top + viewport.height / camera.zoom + margin * 2;
  return layout.visible.filter((id) => {
    const card = layout.cards.get(id)!;
    return card.x < right && card.x + card.width > left && card.y < bottom && card.y + card.height > top;
  });
}
