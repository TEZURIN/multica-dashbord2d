// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WorkCardState } from "./card-state";
import { reviewKey, reviewedState, workReview, type WorkReview } from "./review";

const A = "a".repeat(40);
const B = "b".repeat(40);
const review = (values: Record<string, string | boolean>, heads: Record<string, string | undefined>) =>
  workReview(
    Object.fromEntries(Object.entries(values).map(([id, value]) => [reviewKey(id), value])),
    Object.keys(heads),
    Object.entries(heads).map(([id, head_sha]) => ({ id, head_sha })),
  );

describe("workReview", () => {
  it("reads what the reviewer recorded for the newest commit", () => {
    expect(review({}, { p1: A })).toEqual({ kind: "none" });
    expect(review({ p1: `merge ${A}` }, { p1: A })).toEqual({ kind: "merge" });
    expect(review({ p1: "merge AAAAAAA" }, { p1: A })).toEqual({ kind: "merge" });
    expect(review({ p1: `fix 3 ${A}` }, { p1: A })).toEqual({ kind: "fix", findings: 3 });
    // "Fix first" without a finding still means: not yet.
    expect(review({ p1: `fix 0 ${A}` }, { p1: A })).toEqual({ kind: "fix", findings: 1 });
  });

  it("does not carry a review over to newer commits, or to an unknown one", () => {
    expect(review({ p1: `merge ${A}` }, { p1: B })).toEqual({ kind: "outdated" });
    expect(review({ p1: `merge ${A}` }, { p1: undefined })).toEqual({ kind: "outdated" });
  });

  it("takes anything else for no review", () => {
    for (const value of ["merge", "merge it", `approve ${A}`, `merge ${A} now`, true]) {
      expect(review({ p1: value }, { p1: A })).toEqual({ kind: "none" });
    }
  });

  it("adds up several pull requests, and is done only when all are reviewed", () => {
    expect(review({ p1: `fix 2 ${A}`, p2: `fix 1 ${B}` }, { p1: A, p2: B })).toEqual({ kind: "fix", findings: 3 });
    expect(review({ p1: `merge ${A}`, p2: `merge ${B}` }, { p1: A, p2: B })).toEqual({ kind: "merge" });
    expect(review({ p1: `merge ${A}` }, { p1: A, p2: B })).toEqual({ kind: "outdated" });
  });

  it("does not take a review without the tests for one that says it can be merged", () => {
    expect(review({ p1: `unchecked ${A}` }, { p1: A })).toEqual({ kind: "unchecked" });
    expect(review({ p1: `unchecked ${A}` }, { p1: B })).toEqual({ kind: "outdated" });
    expect(review({ p1: `merge ${A}`, p2: `unchecked ${B}` }, { p1: A, p2: B })).toEqual({ kind: "unchecked" });
    expect(review({ p1: `fix 1 ${A}`, p2: `unchecked ${B}` }, { p1: A, p2: B })).toEqual({ kind: "fix", findings: 1 });
  });

  it("says nothing about a recorded review before the commits are read", () => {
    expect(workReview({ [reviewKey("p1")]: `merge ${A}` }, ["p1"], undefined)).toBeNull();
    expect(workReview({}, ["p1"], undefined)).toEqual({ kind: "none" });
  });
});

describe("reviewedState", () => {
  const ready: WorkCardState = { kind: "ready_to_merge", tone: "ok" };
  const tested = [{ state: "open" as const, checks_total: 3, checks_rollup: "success" as const }];
  const kind = (review: WorkReview | null, state = ready, details: Parameters<typeof reviewedState>[2] = tested) =>
    reviewedState(state, review, details).kind;

  it("is ready only as far as the review of the newest commits goes", () => {
    expect(kind({ kind: "merge" })).toBe("ready_to_merge");
    expect(kind({ kind: "none" })).toBe("ready_to_merge");
    expect(kind(null)).toBe("ready_to_merge");
    expect(kind({ kind: "fix", findings: 2 })).toBe("fix_first");
    expect(kind({ kind: "outdated" })).toBe("review_outdated");
    expect(kind({ kind: "unchecked" })).toBe("tests_unchecked");
    expect(kind({ kind: "fix", findings: 1 }, { kind: "ready_for_review", tone: "ok" })).toBe("fix_first");
  });

  it("does not call work without any check ready, unless a reviewer tested it", () => {
    const untested = [{ state: "open" as const, checks_total: 0, checks_rollup: null }];
    expect(kind({ kind: "none" }, ready, untested)).toBe("tests_unchecked");
    expect(kind({ kind: "merge" }, ready, untested)).toBe("ready_to_merge");
  });

  it("leaves what says more than a review alone", () => {
    const failed: WorkCardState = { kind: "checks_failed", tone: "bad" };
    expect(reviewedState(failed, { kind: "fix", findings: 2 }, tested)).toBe(failed);
  });
});
