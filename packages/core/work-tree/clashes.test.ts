// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WorkClash } from "../types";
import { clashesOfCards, mergeFirst } from "./clashes";

const clash = (a: string, b: string, kind: WorkClash["kind"], path = "a.ts"): WorkClash => ({
  pull_request_ids: [a, b],
  kind,
  files: [{ path, kind, line: 0 }],
  file_count: 1,
});

describe("clashesOfCards", () => {
  const cards = new Map([["p1", ["i1"]], ["p2", ["i2", "i3"]], ["p3", ["i3"]], ["p4", ["i1"]]]);

  it("draws one line between two cards, the more certain one", () => {
    const found = clashesOfCards([clash("p1", "p2", "file"), clash("p4", "p2", "lines", "b.ts"), clash("p2", "p1", "file")], cards);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "lines",
      files: [{ path: "b.ts" }],
      sides: [{ cardId: "i1", pullRequestId: "p4" }, { cardId: "i2", pullRequestId: "p2" }],
    });
  });

  it("leaves out what is on one card or not on the tree", () => {
    expect(clashesOfCards([clash("p1", "p4", "lines"), clash("p2", "p3", "lines"), clash("p1", "gone", "lines")], cards)).toEqual([]);
  });
});

describe("mergeFirst", () => {
  it("takes the ready one, then the smaller one", () => {
    const small = { ready: false, changed: 5 };
    const large = { ready: true, changed: 900 };
    expect(mergeFirst(small, large)).toBe(large);
    expect(mergeFirst({ ...large, ready: false }, small)).toBe(small);
    const unknown = { ready: false, changed: null as number | null };
    expect(mergeFirst(unknown, small)).toBe(small);
    expect(mergeFirst(unknown, { ...unknown })).toBe(unknown);
  });
});
