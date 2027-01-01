// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { WorkIssueRef, WorkRelease, WorkReleaseItem } from "../types";
import { pastCards, releasesAround } from "./past";

const issue = (number: number, patch: Partial<WorkIssueRef> = {}): WorkIssueRef => ({
  id: `i${number}`, identifier: `MUL-${number}`, title: `Task ${number}`, project_id: null, ...patch,
});
const item = (number: number, issues: WorkIssueRef[]): WorkReleaseItem => ({
  pull_request_id: `pr-${number}`, provider: "github", repo_owner: "acme", repo_name: "app", number, title: `Change ${number}`, html_url: "", merged_at: null, issues,
});
const release = (id: string, repo = ""): WorkRelease => ({
  id, source: "tag", name: id, commit_sha: "", repo_owner: repo && "acme", repo_name: repo, contents_known: true, other_numbers: [],
  released_at: "", released_by_id: "", released_by_name: "", items: [], hidden_count: 0,
});

describe("pastCards", () => {
  it("adds the task that parts belong to, and keeps every pull request of an issue", () => {
    const parent = issue(1);
    const cards = pastCards({ items: [item(12, [issue(3, { parent, stage: 2 })]), item(11, [issue(2, { parent, stage: 1 })]), item(13, [issue(3, { parent, stage: 2 })])] });
    expect(cards.map(({ id, parentId, stage, items }) => [id, parentId, stage, items.map((one) => one.number)])).toEqual([
      ["i1", null, null, []],
      ["i2", "i1", 1, [11]],
      ["i3", "i1", 2, [12, 13]],
    ]);
  });

  it("keeps what is known of a task that is also a parent, in either order", () => {
    const top = issue(1);
    const middle = issue(2, { parent: top, stage: 3 });
    const part = issue(3, { parent: issue(2) });
    for (const items of [[item(11, [middle]), item(12, [part])], [item(12, [part]), item(11, [middle])]]) {
      const card = pastCards({ items }).find(({ id }) => id === "i2");
      expect(card).toMatchObject({ parentId: "i1", stage: 3 });
      expect(card?.items).toHaveLength(1);
    }
  });

  it("shows a pull request whose issue is gone by its number", () => {
    expect(pastCards({ items: [item(7, [])] })).toMatchObject([{ id: "pr-7", name: "#7", title: "Change 7", issue: null }]);
  });
});

describe("releasesAround", () => {
  it("stays in the repository of the release", () => {
    const list = [release("b2", "web"), release("a2", "app"), release("b1", "web"), release("a1", "app")];
    const around = (id: string) => {
      const { earlier, later } = releasesAround(list, id);
      return [earlier?.id, later?.id];
    };
    expect(around("a2")).toEqual(["a1", undefined]);
    expect(around("b1")).toEqual([undefined, "b2"]);
    expect(around("gone")).toEqual([undefined, undefined]);
  });
});
