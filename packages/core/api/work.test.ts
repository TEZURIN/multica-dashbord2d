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
    expect(releases).toMatchObject([{ name: "1.0", items: [], hidden_count: 0 }]);
    expect(next.items).toMatchObject([{ number: 1, issues: [] }]);
    expect(can_release).toBe(false);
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
    expect(refused({ code: "changed", preview: { broken: 1 } })).toEqual({ code: "changed", message: "" });
    expect(refused("oops")).toBeNull();
    expect(workRefusal(new Error("offline"))).toBeNull();
  });
});
