import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, IssueTableRowsRequest } from "@multica/core/types";
import { useWorkTree } from "./use-work-tree";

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
});
