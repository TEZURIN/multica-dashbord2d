import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, IssueTableRowsRequest } from "@multica/core/types";
import { treeInputs, useWorkTree } from "./use-work-tree";

const h = vi.hoisted(() => ({
  api: {
    listIssueTableRows: vi.fn(),
    getAgentTaskSnapshot: vi.fn(),
    listInbox: vi.fn(),
    listIssueUnread: vi.fn(),
    listAgents: vi.fn(),
    listIssuePullRequestSummaries: vi.fn(),
    listIssuePullRequests: vi.fn(),
    listTimeline: vi.fn(),
    listTasksByIssue: vi.fn(),
    listWorkReleases: vi.fn(),
    listWorkShared: vi.fn(),
    listWorkClashes: vi.fn(),
    listWorkAuto: vi.fn(),
    getChildIssueProgress: vi.fn(),
    listChildrenByParents: vi.fn(),
  },
}));

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: h.api,
}));
vi.mock("@multica/core/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/hooks")>()),
  useWorkspaceId: () => "ws-1",
}));
vi.mock("@multica/core/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/permissions")>()),
  useCurrentMember: () => ({ userId: "me", role: "member" }),
}));
vi.mock("@multica/core/issue-statuses/hooks", async () => {
  const { buildIssueStatusCatalog } = await import("@multica/core/issue-statuses/queries");
  const catalog = buildIssueStatusCatalog(
    [
      { key: "todo", category: "unstarted" },
      { key: "in_progress", category: "started" },
      { key: "done", category: "done" },
      { key: "cancelled", category: "closed" },
    ] as Parameters<typeof buildIssueStatusCatalog>[0],
  );
  return { useIssueStatuses: () => catalog };
});

const now = new Date().toISOString();
const long = "2020-01-01T00:00:00Z";
const issue = (number: number, status: string, patch: Partial<Issue> = {}) =>
  ({
    id: `i${number}`,
    number,
    identifier: `MUL-${number}`,
    title: `Task ${number}`,
    status,
    assignee_type: null,
    assignee_id: null,
    creator_id: "me",
    parent_issue_id: null,
    updated_at: now,
    ...patch,
  }) as Issue;

function render(closeUp: string[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const near = new Set(closeUp);
  return renderHook(() => useWorkTree(near, closeUp), { wrapper }).result;
}

beforeEach(() => {
  for (const method of Object.values(h.api)) method.mockReset().mockResolvedValue([]);
  h.api.listIssuePullRequestSummaries.mockResolvedValue({ pull_requests: [] });
  h.api.getChildIssueProgress.mockResolvedValue({ progress: [] });
  h.api.listChildrenByParents.mockResolvedValue({ issues: [] });
  h.api.listWorkShared.mockResolvedValue([]);
  h.api.listWorkClashes.mockResolvedValue({ clashes: [], unchecked: 0 });
  h.api.listWorkReleases.mockResolvedValue({
    releases: [],
    next: { items: [], hidden_count: 0, suggested_name: "1.0" },
    can_release: true,
  });
  h.api.listIssueTableRows.mockImplementation(async ({ query }: IssueTableRowsRequest) => {
    const issues = query.filters.statuses?.includes("done")
      ? [
          issue(1, "done", { updated_at: long }),
          issue(2, "done", { updated_at: long }),
          issue(4, "done"),
        ]
      : [issue(5, "in_progress"), issue(3, "todo", { parent_issue_id: "i1" })];
    return { rows: issues.map((row) => ({ issue: row })), total: issues.length, next_cursor: null };
  });
});

describe("useWorkTree", () => {
  it("shows open work, recent finished work, and old finished work that still has open sub-issues", async () => {
    const result = render();
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.nodes.map((node) => node.issue.number)).toEqual([1, 3, 4, 5]);
    expect(h.api.listIssueTableRows.mock.calls.flatMap(([request]) => request.query.filters.statuses).sort()).toEqual([
      "done",
      "in_progress",
      "todo",
    ]);
  });

  it("adds the finished parts of a task that are no longer on the lists, but not cancelled ones", async () => {
    h.api.getChildIssueProgress.mockResolvedValue({ progress: [{ parent_issue_id: "i1", done: 1, total: 2 }, { parent_issue_id: "i99", done: 0, total: 5 }] });
    h.api.listChildrenByParents.mockResolvedValue({
      issues: [issue(3, "todo", { parent_issue_id: "i1" }), issue(6, "done", { parent_issue_id: "i1" }), issue(7, "cancelled", { parent_issue_id: "i1" })],
    });
    const result = render();
    await waitFor(() => expect(result.current.nodes.map((node) => node.issue.number)).toEqual([1, 3, 4, 5, 6]));
    expect(h.api.listChildrenByParents.mock.calls.map(([ids]) => ids)).toEqual([["i1"]]);
  });

  it("puts parts after their blockers, and a shared pull request after what is in it", () => {
    const parts = [issue(1, "todo"), issue(2, "todo", { parent_issue_id: "i1" }), issue(3, "todo", { parent_issue_id: "i1", blocked_by: [{ id: "i2" }] as Issue["blocked_by"] })];
    const shared = { shared: { id: "s1" }, cardIds: ["i2", "i3"] } as unknown as Parameters<typeof treeInputs>[1][number];
    expect(treeInputs(parts.map((one) => ({ issue: one })), [shared]).map(({ id, after }) => [id, after])).toEqual([
      ["i1", undefined],
      ["i2", []],
      ["i3", ["i2"]],
      ["s1", ["i2", "i3"]],
    ]);
  });

  it("reads comments and runs only of the cards that are close", async () => {
    h.api.listTimeline.mockResolvedValue([
      { id: "c1", type: "comment", actor_type: "member", actor_id: "me", content: "Hello", created_at: now },
    ]);
    const result = render(["i5"]);
    await waitFor(() => expect(result.current.nodes.find((node) => node.issue.id === "i5")?.last?.content).toBe("Hello"));
    expect(h.api.listTimeline.mock.calls.map(([id]) => id)).toEqual(["i5"]);
    expect(h.api.listTasksByIssue.mock.calls.map(([id]) => id)).toEqual(["i5"]);
  });

  it("marks a failed run of the viewer's own issue as waiting for them", async () => {
    h.api.getAgentTaskSnapshot.mockResolvedValue([
      { id: "t1", issue_id: "i5", agent_id: "agent-1", status: "failed", created_at: now, completed_at: now },
    ]);
    const result = render();
    await waitFor(() =>
      expect(result.current.nodes.find((node) => node.issue.id === "i5")).toMatchObject({
        waits: true,
        state: { kind: "run_failed", run: { id: "t1" } },
      }),
    );
  });

  it("waits for the viewer on work without a person only when a step is theirs", async () => {
    const auto = (issue_id: string, step: string) => ({ issue_id, root_issue_id: issue_id, enabled_by: "me", step, reason: "", fix_rounds: 0, runs: 1 });
    h.api.listIssueTableRows.mockImplementation(async ({ query }: IssueTableRowsRequest) => {
      const issues = query.filters.statuses?.includes("done") ? [] : [issue(5, "in_review"), issue(6, "in_review"), issue(7, "in_progress")];
      return { rows: issues.map((row) => ({ issue: row })), total: issues.length, next_cursor: null };
    });
    h.api.listWorkAuto.mockResolvedValue({ issues: [auto("i5", "review"), auto("i7", "person")], tasks_at_once: 2, run_limit: 6, fix_limit: 2 });
    const result = render();
    await waitFor(() => expect(result.current.auto?.issues).toHaveLength(2));
    await waitFor(() => expect(result.current.nodes.map((node) => [node.issue.id, node.waits, node.auto?.step])).toEqual([
      ["i5", false, "review"],
      ["i6", true, undefined],
      ["i7", true, "person"],
    ]));
  });

  it("drops finished work once it is released, and marks what the next release holds", async () => {
    const pull = (id: string, issueId: string) => ({ issue_id: issueId, id, provider: "github", number: 1, state: "merged" });
    const item = (id: string, issueId: string) => ({ pull_request_id: id, issues: [{ id: issueId }] });
    h.api.listIssuePullRequestSummaries.mockResolvedValue({ pull_requests: [pull("pr-4", "i4"), pull("pr-5", "i5")] });
    h.api.listWorkReleases.mockResolvedValue({
      releases: [{ name: "1.0", items: [item("pr-4", "i4")], hidden_count: 0 }],
      next: { items: [item("pr-5", "i5")], hidden_count: 0, suggested_name: "1.1" },
      can_release: true,
    });
    const result = render();
    await waitFor(() => expect(result.current.nodes.map((node) => node.issue.id)).toEqual(["i1", "i3", "i5"]));
    expect(result.current.nodes[2]!.inNext).toHaveLength(1);
    expect(result.current.nodes[0]!.inNext).toHaveLength(0);
  });

  it("hangs a shared pull request below its cards, also inside another one", async () => {
    const pull = (number: number, issueId: string) => ({ issue_id: issueId, id: `pr-${number}`, provider: "github", number, state: "open" });
    const source = (number: number, issue_ids: string[]) => ({ pull_request_id: `pr-${number}`, number, title: "", state: "open", html_url: "", outdated: false, issue_ids });
    const shared = (number: number, sources: object[]) => ({ id: `s${number}`, pull_request: { id: `pr-${number}`, number, state: "open" }, base: "main", sources, hidden_count: 0 });
    h.api.listIssuePullRequestSummaries.mockResolvedValue({ pull_requests: [pull(11, "i1"), pull(12, "i3")] });
    h.api.listWorkShared.mockResolvedValue([shared(20, [source(11, ["i1"]), source(12, ["i3"])]), shared(21, [source(20, []), source(13, ["gone"])])]);
    const result = render();
    await waitFor(() => expect(result.current.shared).toHaveLength(2));
    const [inner, outer] = result.current.shared;
    expect(inner).toMatchObject({ cardIds: ["i1", "i3"], inside: true });
    expect(outer).toMatchObject({ cardIds: ["s20"], names: ["#20", "#13"], inside: false });
    expect([...outer!.issueIds]).toEqual(["i1", "i3", "gone"]);
    expect(result.current.nodes.find((node) => node.issue.id === "i1")!.shared).toBe(true);
    expect(result.current.sharedOf!.get("pr-11")!.id).toBe("s21");
  });

  it("draws a clash between the cards the pull requests are on", async () => {
    const pull = (number: number, issueId: string) => ({ issue_id: issueId, id: `pr-${number}`, provider: "github", number, state: "open" });
    h.api.listIssuePullRequestSummaries.mockResolvedValue({ pull_requests: [pull(11, "i5"), pull(20, "i3")] });
    h.api.listWorkShared.mockResolvedValue([
      { id: "s20", pull_request: { id: "pr-20", number: 20, state: "open" }, base: "main", sources: [{ pull_request_id: "pr-12", number: 12, title: "", state: "open", html_url: "", outdated: false, issue_ids: ["i3"] }], hidden_count: 0 },
    ]);
    h.api.listWorkClashes.mockResolvedValue({ clashes: [{ pull_request_ids: ["pr-11", "pr-20"], kind: "lines", files: [], file_count: 1 }], unchecked: 2 });
    const result = render();
    // The shared one stands for itself, also when an issue is linked to it.
    await waitFor(() => expect(result.current.clashes.map(({ sides }) => sides.map((side) => side.cardId))).toEqual([["i5", "s20"]]));
    expect(result.current.unchecked).toBe(2);
  });
});
