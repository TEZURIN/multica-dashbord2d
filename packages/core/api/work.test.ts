// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { workRefusal, workUntouched } from "../work-tree/releases";
import { ApiClient } from "./client";
import { ApiError } from "./errors";

const answer = (body: unknown) => vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));
const client = () => new ApiClient("https://api.example.test");
afterEach(() => vi.unstubAllGlobals());

const pull = { id: "pr-7", number: 7, base: "main", head_sha: "head-1" };

describe("work releases", () => {
  it("fills what an older server leaves out and skips rows it cannot read", async () => {
    answer({ releases: [{ name: "1.0" }, { nope: true }], next: { items: [{ pull_request_id: "pr-1", number: 1 }, 5] } });
    const { releases, next, can_release } = await client().listWorkReleases();
    expect(releases).toMatchObject([
      { id: "1.0", source: "recorded", name: "1.0", commit_sha: "", contents_known: true, other_numbers: [], items: [], hidden_count: 0 },
    ]);
    expect(next.items).toMatchObject([{ number: 1, issues: [] }]);
    expect(can_release).toBe(false);
  });

  it("reads a version tag whose contents are unknown", async () => {
    answer({ releases: [{ id: "t-1", source: "tag", name: "v1.1", commit_sha: "abc", contents_known: false, other_numbers: null }, { name: "v1.0", source: "branch" }], next: {} });
    expect((await client().listWorkReleases()).releases).toMatchObject([
      { id: "t-1", source: "tag", commit_sha: "abc", contents_known: false, other_numbers: [] },
      { source: "recorded" },
    ]);
  });

  it("keeps a released issue whose place among others it cannot read", async () => {
    const issues = [
      { id: "i-1", identifier: "MUL-1", stage: 2, parent: { id: "i-9", identifier: "MUL-9" } },
      { id: "i-2", identifier: "MUL-2", stage: "last", parent: "MUL-9" },
    ];
    answer({ releases: [{ name: "v1", items: [{ pull_request_id: "pr-1", number: 1, issues }] }], next: {} });
    expect((await client().listWorkReleases()).releases[0]?.items[0]?.issues).toMatchObject([
      { stage: 2, parent: { id: "i-9", title: "" } },
      { id: "i-2", stage: null, parent: null },
    ]);
  });

  it("offers no release on an answer it cannot read", async () => {
    answer("<html>");
    expect(await client().listWorkReleases()).toMatchObject({ releases: [], can_release: false });
  });
});

describe("work merge", () => {
  it("never reads a malformed answer as free to merge", async () => {
    for (const body of [null, {}, { pull_request: pull }, { pull_request: pull, blockers: "none" }, { pull_request: pull, blockers: [{}] }]) {
      answer(body);
      expect((await client().getWorkMerge("pr-7")).blockers).toEqual([{ code: "unknown", details: [] }]);
    }
  });

  it("keeps a reason and a merge method of a newer server from breaking the rest", async () => {
    answer({ pull_request: pull, methods: ["queue", "squash"], blockers: [{ code: "frozen" }] });
    expect(await client().getWorkMerge("pr-7")).toMatchObject({ methods: ["squash"], blockers: [{ code: "frozen", details: [] }] });
  });
});

describe("shared pull requests", () => {
  const github = {
    id: "pr-20", workspace_id: "w", repo_owner: "acme", repo_name: "app", number: 20, title: "Combine #11, #12", state: "open", html_url: "",
    branch: null, author_login: null, author_avatar_url: null, merged_at: null, closed_at: null, pr_created_at: "", pr_updated_at: "",
  };

  it("fills what is missing and skips one it cannot read", async () => {
    answer({ shared: [{ id: "s1", pull_request: github, sources: [{ pull_request_id: "pr-11", number: 11 }, {}] }, { id: "s2" }] });
    expect(await client().listWorkShared()).toMatchObject([
      { id: "s1", base: "", hidden_count: 0, sources: [{ number: 11, outdated: false, issue_ids: [] }] },
    ]);
    answer("<html>");
    expect(await client().listWorkShared()).toEqual([]);
  });

  it("does not fail a combine whose answer it cannot read", async () => {
    answer({ ok: true });
    expect(await client().combineWork(["a", "b"])).toBeNull();
  });
});

describe("clashes", () => {
  it("claims no more than it can read", async () => {
    answer({ clashes: [{ pull_request_ids: ["a", "b"], kind: "function", files: [{ path: "a.ts" }, {}] }, { pull_request_ids: ["a"], kind: "lines" }] });
    expect(await client().listWorkClashes()).toMatchObject({
      clashes: [{ kind: "file", files: [{ path: "a.ts", kind: "file", line: 0 }] }],
      unchecked: 0,
    });
    answer("<html>");
    expect(await client().listWorkClashes()).toEqual({ clashes: [], unchecked: 0 });
  });
});

describe("without a person", () => {
  it("does not take an answer it cannot read for nothing going on", async () => {
    answer({ issues: [{ issue_id: "a", root_issue_id: "a", step: "new step" }, { step: "develop" }], run_limit: 6 });
    expect(await client().listWorkAuto()).toMatchObject({
      issues: [{ issue_id: "a", step: "new step", reason: "", fix_rounds: 0, runs: 0 }],
      run_limit: 6,
      tasks_at_once: 0,
      projects: null,
    });
    answer({ issues: [], projects: [{ project_id: "p" }, { enabled_by: "me" }] });
    expect(await client().listWorkAuto()).toMatchObject({ projects: [{ project_id: "p", out_issue_ids: [] }] });
    answer("<html>");
    expect(await client().listWorkAuto()).toBeNull();
  });
});

describe("workUntouched", () => {
  it("is sure only when the server said so", () => {
    expect(workUntouched(new ApiError("x", 403, "Forbidden"))).toBe(true);
    expect(workUntouched(new ApiError("x", 502, "Bad Gateway", { code: "github_unavailable", error: "" }))).toBe(true);
    expect(workUntouched(new ApiError("x", 502, "Bad Gateway", { code: "unclear", error: "" }))).toBe(false);
    expect(workUntouched(new TypeError("Failed to fetch"))).toBe(false);
  });
});

describe("workRefusal", () => {
  it("reads the code, and the pull request when it is there", () => {
    const refused = (body: unknown) => workRefusal(new ApiError("x", 409, "Conflict", body));
    expect(refused({ code: "changed", error: "e", preview: { pull_request: pull, blockers: [] } })).toMatchObject({
      code: "changed",
      preview: { pull_request: { head_sha: "head-1" } },
    });
    expect(refused({ code: "changed", preview: { broken: 1 } })).toEqual({ code: "changed", message: "", details: [] });
    expect(refused("oops")).toBeNull();
    expect(workRefusal(new Error("offline"))).toBeNull();
  });
});
