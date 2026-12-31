// @vitest-environment node
import { describe, expect, it } from "vitest";
import { MAX_TREE_ZOOM, MIN_FIT_ZOOM, cardsInView, centerOnCard, fitTree, isFarZoom, zoomAt } from "./camera";
import { WORK_TREE_METRICS, layoutWorkTree } from "./layout";

const viewport = { width: 1000, height: 800 };

describe("work tree camera", () => {
  it("keeps the point under the pointer in place while zooming", () => {
    const before = { x: 30, y: -40, zoom: 0.8 };
    const at = { x: 200, y: 300 };
    const after = zoomAt(before, 1.25, at);
    expect((at.x - after.x) / after.zoom).toBeCloseTo((at.x - before.x) / before.zoom);
    expect((at.y - after.y) / after.zoom).toBeCloseTo((at.y - before.y) / before.zoom);
    expect(zoomAt(before, 100, at).zoom).toBe(MAX_TREE_ZOOM);
  });

  it("does not flip detail back and forth around one zoom level", () => {
    expect(isFarZoom(0.56, false)).toBe(false);
    expect(isFarZoom(0.56, true)).toBe(true);
  });

  it("shows a small tree whole and the top of a big one", () => {
    const small = fitTree({ left: -200, right: 200, top: 0, bottom: 500 }, viewport);
    expect(small).toMatchObject({ zoom: 1, x: 500 });
    const tall = fitTree({ left: -200, right: 200, top: 0, bottom: 50_000 }, viewport);
    expect(tall.zoom).toBe(MIN_FIT_ZOOM);
    expect(tall.y).toBeGreaterThan(0);
  });

  it("centres a card and lists only what is on screen", () => {
    const layout = layoutWorkTree({ cards: Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, parentId: null })) });
    const last = layout.cards.get("t59")!;
    const camera = centerOnCard(last, { x: 0, y: 0, zoom: 0.2 }, viewport);
    expect(camera.x + (last.x + WORK_TREE_METRICS.cardWidth / 2) * camera.zoom).toBeCloseTo(500);
    const seen = cardsInView(layout, camera, viewport);
    expect(seen).toContain("t59");
    expect(seen).not.toContain("t0");
  });
});
