// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { GitHubPullRequest, WorkShared } from "../types";
import { openSharedOf, planCombine, workSharedState, type CombinePart } from "./shared";

const shared = (number: number, sources: number[], pr: Partial<GitHubPullRequest> = {}, outdated = false): WorkShared => ({
  id: `s${number}`,
  pull_request: { id: `pr-${number}`, number, state: "open", snapshot_available: true, ...pr } as GitHubPullRequest,
  base: "main",
  sources: sources.map((n) => ({ pull_request_id: `pr-${n}`, number: n, title: "", state: "open", html_url: "", outdated, issue_ids: [] })),
  hidden_count: 0,
});
const part = (number: number, over: Partial<CombinePart> = {}): CombinePart => ({
  id: `pr-${number}`, number, title: "", provider: "github", repo_owner: "acme", repo_name: "app", ...over,
});

describe("workSharedState", () => {
  it("names the worst thing first", () => {
    const kind = (pr: Partial<GitHubPullRequest>, outdated = false) => workSharedState(shared(20, [1, 2], pr, outdated)).kind;
    expect(kind({ checks_rollup: "failure", mergeable: "conflicting" }, true)).toBe("checks_failed");
    expect(kind({ mergeable: "conflicting" }, true)).toBe("conflict");
    expect(kind({ merge_state_status: "clean" }, true)).toBe("outdated");
    expect(kind({ checks_running: 2, merge_state_status: "blocked" })).toBe("checks_running");
    expect(kind({ merge_state_status: "clean" })).toBe("ready_to_merge");
    expect(kind({ state: "merged" }, true)).toBe("merged");
  });

  it("claims nothing from a snapshot of older commits", () => {
    expect(workSharedState(shared(20, [1], { snapshot_available: false, merge_state_status: "clean", checks_rollup: "failure" })).kind).toBe("ready_for_review");
  });
});

describe("openSharedOf", () => {
  it("finds the outermost open one, and survives a cycle", () => {
    const list = [shared(20, [1, 2]), shared(21, [20, 3]), shared(22, [4], { state: "merged" })];
    const of = openSharedOf(list);
    expect([1, 20, 3, 4].map((n) => of.get(`pr-${n}`)?.id)).toEqual(["s21", "s21", "s21", undefined]);
    expect(openSharedOf([shared(20, [21]), shared(21, [20])]).size).toBe(2);
  });
});

describe("planCombine", () => {
  it("takes each pull request once", () => {
    expect(planCombine([part(2), part(1)], [part(1), part(3)])).toEqual({ parts: [part(1), part(2), part(3)] });
  });

  it("says why not", () => {
    const problem = (a: CombinePart[], b: CombinePart[]) => planCombine(a, b).problem;
    expect(problem([], [part(1)])).toBe("nothing_open");
    expect(problem([part(1)], [part(1)])).toBe("together");
    expect(problem([part(1)], [part(2, { provider: "gitea" })])).toBe("provider");
    expect(problem([part(1)], [part(2, { repo_name: "site" })])).toBe("repository");
    expect(problem([part(1)], [part(2, { repo_owner: "ACME" })])).toBeUndefined();
    expect(problem(Array.from({ length: 10 }, (_, n) => part(n)), [part(11)])).toBe("too_many");
  });
});
