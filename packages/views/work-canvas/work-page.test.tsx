import { useSyncExternalStore, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@multica/core/api";
import type { Agent, AgentTask, Issue, WorkAuto, WorkAutoIssue, WorkAutoProject, WorkMergePreview, WorkShared, WorkRelease, WorkReleaseItem, WorkReleases } from "@multica/core/types";
import { agentTaskSnapshotKeys } from "@multica/core/agents";
import { useWorkTreeStore, workAutoOptions } from "@multica/core/work-tree";
import { agentListOptions } from "@multica/core/workspace/queries";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import { renderWithI18n } from "../test/i18n";
import type { WorkNode } from "./use-work-tree";
import { WorkPage } from "./work-page";

const h = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const nav = {
    path: "/acme/work",
    go(path: string) {
      nav.path = path;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    nav,
    tree: { nodes: [] as unknown[], hidden: 0, releases: undefined as unknown, shared: [] as unknown[], sharedOf: undefined as unknown, clashes: [] as unknown[], unchecked: 0, auto: undefined as unknown },
    role: "member",
    api: { uploadFile: vi.fn(), listWorkRuns: vi.fn(), prepareWorkRun: vi.fn(), workRunCommand: vi.fn(), startWorkRun: vi.fn(), workRunPicture: vi.fn(), getWorkMerge: vi.fn(), mergeWork: vi.fn(), createWorkRelease: vi.fn(), combineWork: vi.fn(), changeWorkShared: vi.fn(), getIssue: vi.fn(), listTasksByIssue: vi.fn(), listTaskMessages: vi.fn(), getAgentTaskSnapshot: vi.fn(), listWorkAuto: vi.fn(), setWorkAuto: vi.fn(), setWorkAutoProject: vi.fn(), setWorkAutoMerges: vi.fn(), listProjects: vi.fn(), stopWorkAuto: vi.fn() },
    create: vi.fn(),
    cancel: vi.fn(),
    retry: vi.fn(),
    update: vi.fn(),
    comment: vi.fn(),
  };
});

vi.mock("../navigation", () => ({
  AppLink: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useNavigation: () => {
    const path = useSyncExternalStore(h.nav.subscribe, () => h.nav.path);
    const url = new URL(path, "https://example.test");
    return { pathname: url.pathname, searchParams: url.searchParams, push: h.nav.go, replace: h.nav.go };
  },
}));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: h.api,
}));
vi.mock("@multica/core/appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/appearance")>()),
  // Nothing eases, so one frame puts every card where it belongs.
  useReducedMotion: () => true,
}));
vi.mock("@multica/core/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/hooks")>()),
  useWorkspaceId: () => "ws-1",
}));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return { ...actual, useWorkspacePaths: () => actual.paths.workspace("acme") };
});
vi.mock("@multica/core/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/platform")>()),
  getCurrentWsId: () => "ws-1",
}));
vi.mock("@multica/core/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/permissions")>()),
  useCurrentMember: () => ({ userId: "me", role: h.role }),
}));
vi.mock("@multica/core/inbox/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/inbox/queries")>()),
  useInboxUnreadCount: () => 3,
}));
vi.mock("@multica/core/issues/canonical-id", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/issues/canonical-id")>()),
  useCanonicalIssue: () => ({ issue: undefined, canonicalId: null }),
}));
vi.mock("@multica/core/issues/mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/issues/mutations")>()),
  useCreateIssue: () => ({ mutateAsync: h.create }),
  useUpdateIssue: () => ({ mutateAsync: h.update }),
  useCancelIssueRun: () => ({ mutateAsync: h.cancel, isPending: false }),
  useRetryIssueRun: () => ({ mutateAsync: h.retry, isPending: false }),
  useCreateComment: (issueId: string) => ({
    mutateAsync: (body: { content: string }) => h.comment(issueId, body.content),
    isPending: false,
  }),
}));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: (_type: string, id: string) => (id === "agent-1" ? "Ada" : "Bo") }),
}));
vi.mock("../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("../issues/components/issue-peek", () => ({
  IssuePeekHost: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../issues/components/issue-detail", () => ({
  IssueDetail: ({
    issueId,
    variant = "page",
    leadingAction,
    trailingActions,
    composerHeader,
  }: Record<string, ReactNode> & { issueId: string; variant?: string }) => (
    <div data-testid="issue-detail" data-issue={issueId} data-variant={variant}>
      {leadingAction}
      {trailingActions}
      {composerHeader}
    </div>
  ),
}));
vi.mock("./use-work-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-work-tree")>()),
  useWorkTree: () => ({
    nodes: h.tree.nodes,
    releases: h.tree.releases,
    shared: h.tree.shared,
    sharedOf: h.tree.sharedOf,
    clashes: h.tree.clashes,
    unchecked: h.tree.unchecked,
    auto: h.tree.auto,
    total: h.tree.nodes.length + h.tree.hidden,
    hidden: h.tree.hidden,
    isLoading: false,
    isError: false,
    retry: () => {},
  }),
}));

const issue = (number: number, patch: Partial<Issue> = {}) =>
  ({
    id: `i${number}`,
    number,
    identifier: `MUL-${number}`,
    title: `Task ${number}`,
    status: "in_progress",
    assignee_type: "agent",
    assignee_id: "agent-1",
    parent_issue_id: null,
    project_id: null,
    ...patch,
  }) as Issue;

const node = (number: number, patch: Partial<WorkNode> = {}, fields: Partial<Issue> = {}): WorkNode => ({
  issue: issue(number, fields),
  state: { kind: "not_started", tone: "muted" },
  waits: false,
  finished: false,
  agentIds: ["agent-1"],
  changed: null,
  added: null,
  failedChecks: [],
  pullRequests: [],
  inNext: [],
  shared: false,
  proposed: false,
  review: { kind: "none" },
  auto: null,
  read: false,
  ...patch,
});

const card = (number: number) => document.querySelector<HTMLElement>(`[data-work-card="i${number}"]`)!;
const title = (number: number) => screen.getByRole("button", { name: `Task ${number}` });
const detail = () => screen.queryByTestId("issue-detail");
/** Opens a card in place and waits until one of its parts is there. */
const openInPlace = async (button: HTMLElement, part: number, detail = 0) => {
  fireEvent.click(button, { detail });
  await waitFor(() => expect(card(part)).toBeVisible());
};

const ADA = { id: "agent-1", name: "Ada", owner_id: "me", archived_at: null } as Agent;

async function renderPage(agents: Agent[] = [ADA]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(agentListOptions("ws-1").queryKey, agents);
  if (h.tree.auto) client.setQueryData(workAutoOptions("ws-1").queryKey, h.tree.auto as WorkAuto);
  const ui = () => (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkPage />
      </TooltipProvider>
    </QueryClientProvider>
  );
  const view = renderWithI18n(ui());
  await waitFor(() => expect(document.querySelector<HTMLElement>("[data-slot=work-canvas] > div")!.style.transform).not.toBe(""));
  return { ...view, client, update: () => view.rerender(ui()) };
}

beforeEach(() => {
  h.nav.path = "/acme/work";
  h.role = "member";
  h.tree = { nodes: [node(1), node(2), node(3)], hidden: 0, releases: undefined, shared: [], sharedOf: undefined, clashes: [], unchecked: 0, auto: undefined };
  for (const method of Object.values(h.api)) method.mockReset();
  h.api.listWorkRuns.mockResolvedValue({ computers: [], runs: [] });
  h.api.getIssue.mockImplementation(async (id: string) => ({ id, description: null }));
  h.api.listTasksByIssue.mockResolvedValue([]);
  h.api.listTaskMessages.mockResolvedValue([]);
  h.api.getAgentTaskSnapshot.mockResolvedValue([]);
  h.create.mockReset();
  h.comment.mockReset();
  h.update.mockReset();
  h.create.mockImplementation(async (data: { title: string }) => issue(90, { title: data.title }));
  useWorkTreeStore.setState({ offsets: {}, agentId: null, seenByUser: {} });
  // A canvas large enough to show the small test tree at full size.
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1200);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(1000);
});
afterEach(() => vi.restoreAllMocks());

describe("opening a task", () => {
  it("opens the chat beside the tree on one click", async () => {
    await renderPage();
    fireEvent.click(title(1), { detail: 1 });
    expect(h.nav.path).toBe("/acme/work");
    await waitFor(() => expect(h.nav.path).toBe("/acme/work?issue=MUL-1"));
    expect(detail()).toHaveAttribute("data-variant", "peek");
    expect(detail()).toHaveAttribute("data-issue", "i1");
  });

  it("opens full screen on a double click and leads back to the tree", async () => {
    await renderPage();
    fireEvent.click(title(1), { detail: 1 });
    fireEvent.click(title(1), { detail: 2 });
    expect(h.nav.path).toBe("/acme/work?issue=MUL-1&view=full");
    expect(detail()).toHaveAttribute("data-variant", "page");
    // The first click must not come back later and shrink it again.
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(h.nav.path).toContain("view=full");

    fireEvent.click(screen.getByRole("button", { name: "Show the tree" }));
    expect(detail()).toHaveAttribute("data-variant", "peek");
    fireEvent.click(screen.getByRole("button", { name: "Close the chat" }));
    expect(h.nav.path).toBe("/acme/work");
    expect(detail()).toBeNull();
  });

  it("opens at once from the keyboard, names the recipient, and closes on Escape", async () => {
    await renderPage();
    fireEvent.click(title(3), { detail: 0 });
    expect(h.nav.path).toBe("/acme/work?issue=MUL-3");
    expect(screen.getByRole("button", { name: "To: Ada. Change" })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(h.nav.path).toBe("/acme/work");
  });

  it("walks through the tasks that wait for the viewer", async () => {
    const asks = { waits: true, state: { kind: "question", tone: "ask" } } as const;
    h.tree.nodes = [node(1, asks), node(2), node(3, asks)];
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Waiting for me: 2" }));
    expect(h.nav.path).toBe("/acme/work?issue=MUL-1");
    fireEvent.click(screen.getByRole("button", { name: "Next: 1" }));
    expect(h.nav.path).toBe("/acme/work?issue=MUL-3");
    fireEvent.click(screen.getByRole("button", { name: "Next: 1" }));
    expect(h.nav.path).toBe("/acme/work?issue=MUL-1");
  });
});

describe("while the viewer was away", () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const changed = (number: number, minutes: number) => node(number, {}, { created_at: ago(900), updated_at: ago(minutes) });

  it("shows what changed without covering the tree, and lists all of it", async () => {
    useWorkTreeStore.setState({ seenByUser: { me: Date.now() - 120 * 60_000 } });
    h.tree.nodes = [changed(1, 60), changed(2, 30), changed(3, 300)];
    await renderPage();
    const bar = await screen.findByRole("region", { name: "While you were away" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "Show list" }));
    expect(within(bar).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      expect.stringContaining("Task 1"),
      expect.stringContaining("Task 2"),
    ]);
    fireEvent.click(within(bar).getByRole("button", { name: "Back to tree" }));
    expect(screen.queryByRole("region", { name: "While you were away" })).toBeNull();
    for (const [name, method] of Object.entries(h.api)) if (name !== "listWorkRuns") expect(method).not.toHaveBeenCalled();
  });

  it("stays quiet after a reload, even when something has just changed", async () => {
    useWorkTreeStore.setState({ seenByUser: { me: Date.now() - 60_000 } });
    h.tree.nodes = [changed(1, 0.5)];
    await renderPage();
    expect(screen.queryByRole("region", { name: "While you were away" })).toBeNull();
    expect(useWorkTreeStore.getState().seenByUser.me).toBeGreaterThan(Date.now() - 30_000);
  });
});

describe("the tree", () => {
  it("dims what the search does not match", async () => {
    await renderPage();
    fireEvent.change(screen.getByRole("searchbox", { name: "Find an issue" }), { target: { value: "mul-3" } });
    await waitFor(() => expect(card(1).style.opacity).toBe("0.16"));
    expect(card(3).style.opacity).toBe("1");
  });

  it("remembers where a card was dragged until the tree is tidied up", async () => {
    await renderPage();
    fireEvent.pointerDown(title(1), { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(title(1), { pointerId: 1, clientX: 150, clientY: 130 });
    fireEvent.pointerUp(title(1), { pointerId: 1, clientX: 150, clientY: 130 });
    fireEvent.click(title(1), { detail: 1 });
    expect(useWorkTreeStore.getState().offsets).toEqual({ i1: { x: 50, y: 30 } });
    // The dropped card stays above its neighbours.
    await waitFor(() => expect(card(1).style.zIndex).toBe("1"));
    expect(card(3).style.zIndex).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Tidy up" }));
    expect(useWorkTreeStore.getState().offsets).toEqual({});
    // The click that ended the drag opened nothing.
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(h.nav.path).toBe("/acme/work");
  });

  it("invents no release, and says when issues are left out", async () => {
    h.tree = { nodes: [node(1, { finished: true, state: { kind: "merged", tone: "ok" } })], hidden: 12, releases: undefined, shared: [], sharedOf: undefined, clashes: [], unchecked: 0, auto: undefined };
    await renderPage();
    expect(screen.getByText("Releases are not loaded")).toBeInTheDocument();
    expect(screen.getByText("Merged: 1")).toBeInTheDocument();
    expect(screen.getByText("Showing the newest 1 of 13 open issues")).toBeInTheDocument();
  });
});

describe("a task with parts", () => {
  const child = { parent_issue_id: "i1" };
  const isFrame = () => card(1).hasAttribute("data-work-frame");
  afterEach(() => void Reflect.deleteProperty(document, "elementFromPoint"));
  beforeEach(() => {
    h.tree.nodes = [
      node(1),
      node(2, { finished: true, state: { kind: "done", tone: "ok" } }, { ...child, stage: 1 }),
      node(3, { waits: true, state: { kind: "question", tone: "ask" } }, { ...child, stage: 2 }),
      node(4, { proposed: true }, child),
      node(5, {}, { parent_issue_id: "i3" }),
      node(6),
    ];
  });

  it("is one card that says how far it is and what needs attention first", async () => {
    await renderPage();
    expect(card(1)).toHaveTextContent("Done 1 of 2");
    expect(card(1)).toHaveTextContent("Waiting for an answer");
    expect(card(1).querySelectorAll("[data-work-map] circle")).toHaveLength(3);
    expect(title(1)).toHaveAttribute("aria-expanded", "false");
    for (const part of [2, 3, 4, 5]) expect(card(part)).toHaveAttribute("inert");
    await waitFor(() => expect(card(3).style.visibility).toBe("hidden"));
  });

  it("opens in place, shows its parts, and closes again", async () => {
    await renderPage();
    await openInPlace(title(1), 3, 1);
    expect(isFrame()).toBe(true);
    expect(h.nav.path).toBe("/acme/work");
    const collapse = screen.getByRole("button", { name: "Collapse Task 1" });
    expect(collapse).toHaveFocus();
    expect(card(3)).not.toHaveAttribute("inert");
    // A part with sub-issues of its own is a card here, not another frame.
    expect(card(3)).toHaveTextContent("Done 0 of 1");
    expect(card(5)).toHaveAttribute("inert");
    fireEvent.click(title(3), { detail: 0 });
    expect(h.nav.path).toBe("/acme/work?issue=MUL-3");
    expect(isFrame()).toBe(true);

    fireEvent.click(collapse);
    expect(isFrame()).toBe(false);
    expect(card(3)).toHaveAttribute("inert");
    expect(title(1)).toHaveFocus();
  });

  it("leads to its own chat by its name, and closes on Escape after the chat", async () => {
    await renderPage();
    fireEvent.click(title(1), { detail: 0 });
    fireEvent.click(card(1), { detail: 1 });
    expect(h.nav.path).toBe("/acme/work");
    fireEvent.click(title(1), { detail: 0 });
    expect(h.nav.path).toBe("/acme/work?issue=MUL-1");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(h.nav.path).toBe("/acme/work");
    expect(isFrame()).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(isFrame()).toBe(false);
  });

  it("opens by itself for a part that is asked for", async () => {
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Waiting for me: 1" }));
    await waitFor(() => expect(isFrame()).toBe(true));
    expect(h.nav.path).toBe("/acme/work?issue=MUL-3");
  });

  it("moves as a whole when a part is dragged", async () => {
    await renderPage();
    await openInPlace(title(1), 3);
    fireEvent.pointerDown(title(3), { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(title(3), { pointerId: 1, clientX: 150, clientY: 130 });
    fireEvent.pointerUp(title(3), { pointerId: 1, clientX: 150, clientY: 130 });
    expect(Object.keys(useWorkTreeStore.getState().offsets)).toEqual(["i1"]);
  });

  it("says how many proposals wait beside the accepted parts", async () => {
    await renderPage();
    expect(card(1)).toHaveTextContent("Done 1 of 2 · Proposals: 1");
  });

  it("adds a sub-issue to a part when its line ends between the parts", async () => {
    await renderPage();
    await openInPlace(title(1), 3);
    document.elementFromPoint = () => card(1);
    const port = screen.getByRole("button", { name: "Add a sub-issue to Task 3" });
    fireEvent.pointerDown(port, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(port, { pointerId: 1, clientX: 140, clientY: 220 });
    fireEvent.pointerUp(port, { pointerId: 1, clientX: 140, clientY: 220 });
    expect(screen.getByRole("dialog", { name: "Sub-issue of MUL-3" })).toBeInTheDocument();
  });
});

describe("steps", () => {
  const open = async () => {
    await renderPage();
    fireEvent.click(title(1), { detail: 0 });
  };
  const steps = () => screen.findByRole("region", { name: "Steps" });

  it("shows the list the agent keeps", async () => {
    const taskId = "11111111-1111-4111-8111-111111111111";
    h.api.listTasksByIssue.mockResolvedValue([
      { id: taskId, issue_id: "i1", agent_id: "agent-1", status: "completed", started_at: "2026-12-30T10:00:00Z", completed_at: "2026-12-30T11:00:00Z" },
    ]);
    h.api.listTaskMessages.mockResolvedValue([
      {
        task_id: taskId, seq: 1, type: "tool_use", tool: "TodoWrite",
        input: { todos: [{ content: "Read the code", status: "completed" }, { content: "Write the fix", status: "in_progress" }] },
      },
    ]);
    await open();
    const region = await steps();
    expect(within(region).getByRole("button", { name: "Steps: 1 of 2" })).toHaveAttribute("aria-expanded", "true");
    // The run is over, so nothing is under way.
    expect(within(region).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Done: Read the code", "Next: Write the fix"]);
  });

  it("falls back to the checklist of the issue, and shows nothing without one", async () => {
    h.api.getIssue.mockImplementation(async (id: string) => ({ id, description: id === "i1" ? "- [x] One\n- [ ] Two" : "Just text" }));
    await open();
    expect(await steps()).toHaveTextContent("Steps: 1 of 2");
    fireEvent.click(title(3), { detail: 0 });
    await waitFor(() => expect(h.api.getIssue.mock.calls.some(([id]) => id === "i3")).toBe(true));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Steps" })).toBeNull());
  });
});

describe("stopping a run", () => {
  const run = { id: "t1", issue_id: "i1", agent_id: "agent-1", status: "queued" } as AgentTask;

  it("asks first, then stops the run and reads the runs again", async () => {
    h.cancel.mockReset().mockResolvedValue(undefined);
    h.tree.nodes = [node(1, { state: { kind: "queued", tone: "line", run } })];
    const { client } = await renderPage();
    const refresh = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(within(card(1)).getByRole("button", { name: "Stop" }));
    expect(h.cancel).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Stop run" }));
    expect(h.cancel).toHaveBeenCalledWith("t1");
    await waitFor(() => expect(refresh).toHaveBeenCalledWith({ queryKey: agentTaskSnapshotKeys.list("ws-1") }));
    expect(h.nav.path).toBe("/acme/work");
  });

  it("resumes a stopped run", async () => {
    h.retry.mockReset().mockResolvedValue(undefined);
    h.tree.nodes = [node(1, { state: { kind: "stopped", tone: "muted", run: { ...run, status: "cancelled" } } })];
    const { client } = await renderPage();
    const refresh = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(within(card(1)).getByRole("button", { name: "Resume" }));
    expect(h.retry).toHaveBeenCalledWith("t1");
    await waitFor(() => expect(refresh).toHaveBeenCalledWith({ queryKey: agentTaskSnapshotKeys.list("ws-1") }));
  });
});

describe("a broken line", () => {
  const badge = (name: string) => screen.getByRole("button", { name });

  it("offers to try a failed run again", async () => {
    h.retry.mockReset().mockResolvedValue(undefined);
    const run = { id: "t9", issue_id: "i1", agent_id: "agent-1", status: "failed" } as AgentTask;
    h.tree.nodes = [node(1, { state: { kind: "run_failed", tone: "bad", run } }), node(3)];
    await renderPage();
    expect(document.querySelectorAll("[data-work-alert]")).toHaveLength(1);
    fireEvent.click(badge("MUL-1: The run failed. Try again"));
    expect(h.retry).toHaveBeenCalledWith("t9");
    expect(h.nav.path).toBe("/acme/work");
  });

  it("hands failed checks to the agent by name", async () => {
    h.comment.mockReset().mockResolvedValue({ id: "c1" });
    h.tree.nodes = [node(1, { state: { kind: "checks_failed", tone: "bad" }, failedChecks: ["unit", "lint"] })];
    await renderPage();
    fireEvent.click(within(card(1)).getByRole("button", { name: "Give to the agent" }));
    expect(h.comment).toHaveBeenCalledTimes(1);
    const [issueId, text] = h.comment.mock.calls[0]!;
    expect(issueId).toBe("i1");
    expect(text).toMatch(/^\[@Ada\]\(mention:\/\/agent\/agent-1\) .*unit, lint/);
  });

  it("opens the chat when there is nobody to hand it to", async () => {
    h.tree.nodes = [node(1, { state: { kind: "checks_failed", tone: "bad" }, agentIds: [] }, { assignee_id: null, assignee_type: null })];
    await renderPage();
    expect(within(card(1)).queryByRole("button", { name: "Give to the agent" })).toBeNull();
    fireEvent.click(badge("MUL-1: Something failed. Open the chat"));
    expect(h.nav.path).toBe("/acme/work?issue=MUL-1");
  });

  it("shows the added lines beside the number", async () => {
    h.tree.nodes = [node(1, { added: 214 }), node(3)];
    await renderPage();
    expect(within(card(1)).getByText("MUL-1 · +214")).toBeInTheDocument();
    expect(within(card(3)).getByText("MUL-3")).toBeInTheDocument();
  });
});

describe("creating tasks", () => {
  const phrase = () => screen.getByRole("textbox", { name: /What needs doing\? Several/ });

  it("creates one clear task right away and gives it to the agent", async () => {
    await renderPage();
    await userEvent.type(phrase(), "fix the login page{Enter}");
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    expect(h.create).toHaveBeenCalledWith({
      title: "Fix the login page",
      status: "todo",
      assignee_type: "agent",
      assignee_id: "agent-1",
    });
    await waitFor(() => expect(phrase()).toHaveValue(""));
  });

  it("shows an uncertain split first and creates only what is left in it", async () => {
    await renderPage();
    await userEvent.type(phrase(), "dark theme, export report, logout{Enter}");
    expect(h.create).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Issue 1" })).toHaveValue("Dark theme");
    await userEvent.click(screen.getByRole("button", { name: "Leave out Logout" }));
    await userEvent.click(screen.getByRole("button", { name: "Create: 2" }));
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2));
    expect(h.create.mock.calls.map(([data]) => data.title)).toEqual(["Dark theme", "Export report"]);
  });

  it("keeps a task the server refused, with the reason", async () => {
    h.create.mockRejectedValueOnce(new Error("offline"));
    await renderPage();
    await userEvent.type(phrase(), "dark theme; export report{Enter}");
    expect(await screen.findByText("Could not be created")).toBeInTheDocument();
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("textbox", { name: "Issue 1" })).toHaveValue("Dark theme");
    expect(screen.queryByRole("textbox", { name: "Issue 2" })).toBeNull();
  });

  it("makes a sub-issue from a line pulled into empty space", async () => {
    await renderPage();
    const port = screen.getByRole("button", { name: "Add a sub-issue to Task 3" });
    fireEvent.pointerDown(port, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(port, { pointerId: 1, clientX: 140, clientY: 220 });
    fireEvent.pointerUp(port, { pointerId: 1, clientX: 140, clientY: 220 });
    const form = screen.getByRole("dialog", { name: "Sub-issue of MUL-3" });
    await userEvent.type(within(form).getByRole("textbox"), "write tests{Enter}");
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    expect(h.create.mock.calls[0]![0]).toMatchObject({ title: "write tests", parent_issue_id: "i3" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("drops the line when Escape is pressed", async () => {
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Add a sub-issue to Task 1" }), { detail: 0 });
    fireEvent.keyDown(within(screen.getByRole("dialog")).getByRole("textbox"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(h.create).not.toHaveBeenCalled();
  });
});

const summary = (number: number, issueNumber: number, state = "open") => ({
  issue_id: `i${issueNumber}`,
  id: `pr-${number}`,
  provider: "github",
  repo_owner: "acme",
  repo_name: "app",
  number,
  title: `Change ${number}`,
  state,
  html_url: `https://github.com/acme/app/pull/${number}`,
});
const preview = (patch: Partial<WorkMergePreview> = {}): WorkMergePreview => ({
  pull_request: {
    id: "pr-7", number: 7, title: "Change 7", html_url: "https://github.com/acme/app/pull/7",
    repo_owner: "acme", repo_name: "app", branch: "b7", base: "main", head_sha: "head-1", state: "open",
  },
  issues: [{ id: "i1", identifier: "MUL-1", title: "Task 1", project_id: null }],
  checks_total: 3,
  methods: ["merge", "squash"],
  blockers: [],
  ...patch,
});
const refusal = (code: string, extra: object = {}) => new ApiError("refused", 409, "Conflict", { code, error: "Needs a review", ...extra });

describe("merging", () => {
  beforeEach(() => {
    h.tree.nodes = [
      node(1, { state: { kind: "ready_to_merge", tone: "ok" }, pullRequests: [summary(9, 1), summary(7, 1)] }),
      node(3),
    ];
    h.api.getWorkMerge.mockImplementation(async () => preview());
    h.api.mergeWork.mockResolvedValue(undefined);
  });
  const ask = async () => {
    await renderPage();
    fireEvent.click(within(card(1)).getByRole("button", { name: "Merge" }));
    return screen.findByRole("dialog");
  };

  it("says why a result failed and which computers cannot open one", async () => {
    h.api.listWorkRuns.mockResolvedValue({
      computers: [
        { id: "c-1", name: "Laptop", state: "update" },
        { id: "c-2", name: "Server", state: "blocked" },
      ],
      runs: [{
        id: "run-1", pull_request_id: "pr-7", computer_name: "Laptop", head_sha: "head-1", branch: "topic",
        status: "failed", reason: "exposed", detail: "port 3001",
      }],
    });
    await renderPage();
    fireEvent.click(within(card(1)).getByRole("button", { name: "Open" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("other devices could reach it"));
    expect(dialog).toHaveTextContent("port 3001");
    expect(within(dialog).getByRole("button", { name: "Laptop · Update Multica" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Server · Not available here" })).toBeDisabled();
  });

  it("shows the picture of a running result on a taller card", async () => {
    h.api.listWorkRuns.mockResolvedValue({
      computers: [],
      runs: [{ id: "run-1", pull_request_id: "pr-7", computer_name: "Laptop", head_sha: "head-1", branch: "topic", status: "running", picture_at: "2026-12-30T10:00:00Z", url: "" }],
    });
    h.api.workRunPicture.mockResolvedValue(new Blob([new Uint8Array([255, 216, 255])]));
    await renderPage();
    const open = await within(card(1)).findByRole("button", { name: "Open the result of Task 1" });
    await waitFor(() => expect(open.querySelector("img")).toHaveAttribute("src", "data:image/jpeg;base64,/9j/"));
    fireEvent.click(open);
    expect(await screen.findByRole("dialog")).toHaveTextContent("Running");
  });

  it("shows the computer and commands before running the approved edit", async () => {
    h.api.listWorkRuns.mockResolvedValue({
      computers: [],
      runs: [{
        id: "run-1", pull_request_id: "pr-7", computer_name: "Studio", head_sha: "head-1", branch: "topic", status: "ready",
        plan: { source: "package", install: "npm ci", start: "npm run dev", scripts_hash: "current", scripts: { dev: "vite" } },
      }],
    });
    h.api.startWorkRun.mockResolvedValue(undefined);
    await renderPage();
    fireEvent.click(within(card(1)).getByRole("button", { name: "Open" }));
    const dialog = await screen.findByRole("dialog");
    const start = await within(dialog).findByDisplayValue("npm run dev");
    expect(dialog).toHaveTextContent("Studio");
    expect(dialog).toHaveTextContent("vite");
    expect(h.api.startWorkRun).not.toHaveBeenCalled();
    fireEvent.change(start, { target: { value: "npm run preview" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve and run" }));
    await waitFor(() => expect(h.api.startWorkRun).toHaveBeenCalledExactlyOnceWith("run-1", {
      install: "npm ci", start: "npm run preview", scripts_hash: "current",
    }));
  });

  it("opens the window of a built program only on a click, and says on which computer", async () => {
    const run = {
      id: "run-1", pull_request_id: "pr-7", computer_id: "c-1", computer_name: "Studio", head_sha: "head-1", branch: "topic",
      status: "running", reason: "", detail: "", url: "", picture_at: "2026-12-30T10:00:00Z",
      plan: { source: "native", install: "make", start: "out/app", picture: "out/app --shot {picture}", scripts_hash: "current", scripts: {} },
    };
    h.api.listWorkRuns.mockResolvedValue({ computers: [], runs: [run] });
    h.api.workRunPicture.mockResolvedValue({ arrayBuffer: async () => Uint8Array.of(255, 216, 255).buffer });
    h.api.workRunCommand.mockResolvedValue({ id: "cmd-1", status: "succeeded", error: "", output: "" });
    await renderPage();
    fireEvent.click(await within(card(1)).findByRole("button", { name: "Open the result of Task 1" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Built");
    expect(dialog).toHaveTextContent("The window opens on the screen of Studio.");
    expect(within(dialog).queryByRole("button", { name: "Get a one-time Tailscale link" })).toBeNull();
    expect(h.api.workRunCommand).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Open the window on Studio" }));
    await waitFor(() => expect(h.api.workRunCommand).toHaveBeenCalledExactlyOnceWith("run-1", "open"));
  });

  it("shows what a program runs before the person agrees, and why its build failed", async () => {
    const run = {
      id: "run-1", pull_request_id: "pr-7", computer_id: "c-1", computer_name: "Studio", head_sha: "head-1", branch: "topic",
      status: "ready", reason: "", detail: "",
      plan: { source: "native", install: "make", start: "out/app", picture: "out/app --shot {picture}", scripts_hash: "current", scripts: {} },
    };
    h.api.listWorkRuns.mockResolvedValue({ computers: [], runs: [run] });
    h.api.startWorkRun.mockImplementation(async () => {
      h.api.listWorkRuns.mockResolvedValue({ computers: [], runs: [{ ...run, status: "failed", reason: "install_failed", detail: "error: unknown type" }] });
    });
    await renderPage();
    fireEvent.click(within(card(1)).getByRole("button", { name: "Open" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("out/app --shot {picture}"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve and run" }));
    await waitFor(() => expect(h.api.startWorkRun).toHaveBeenCalledExactlyOnceWith("run-1", { install: "make", start: "out/app", scripts_hash: "current" }));
    await waitFor(() => expect(dialog).toHaveTextContent("The build failed."));
    expect(dialog).toHaveTextContent("error: unknown type");
  });

  it("attaches the reviewed picture and position only after the person submits", async () => {
    h.tree.nodes = [node(1, { pullRequests: [summary(7, 1)] }, { workspace_id: "ws-1" })];
    h.api.listWorkRuns.mockResolvedValue({
      computers: [],
      runs: [{
        id: "run-1", pull_request_id: "pr-7", computer_name: "Studio", head_sha: "head-1", branch: "topic",
        status: "running", picture_at: "2026-01-01T10:00:00Z",
      }],
    });
    h.api.workRunPicture.mockResolvedValue({ arrayBuffer: async () => Uint8Array.of(255, 216, 255).buffer });
    h.api.uploadFile.mockResolvedValue({ id: "att-1", workspace_id: "ws-1" });
    await renderPage();
    fireEvent.click(await within(card(1)).findByRole("button", { name: "Open the result of Task 1" }));
    const dialog = await screen.findByRole("dialog");
    const picture = await within(dialog).findByRole("button", { name: "Select a spot in the screenshot" });
    fireEvent.click(picture);
    fireEvent.keyDown(picture, { key: "ArrowRight" });
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Align the title" } });
    expect(h.api.uploadFile).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create sub-issue with screenshot" }));
    await waitFor(() => expect(h.create).toHaveBeenCalledWith(expect.objectContaining({
      parent_issue_id: "i1", title: "Align the title", attachment_ids: ["att-1"],
      description: "Commit head-1 · 51% from the left, 50% from the top",
    })));
  });

  it("names what goes where and merges only what was shown", async () => {
    const dialog = await ask();
    expect(await within(dialog).findByText("Merge #7 into main?")).toBeVisible();
    expect(dialog).toHaveTextContent("main (acme/app)");
    expect(dialog).toHaveTextContent("other open pull requests: 1");
    expect(h.api.mergeWork).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Merge" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(h.api.mergeWork).toHaveBeenCalledExactlyOnceWith("pr-7", { head_sha: "head-1", base: "main", method: "merge" });
  });

  it("offers no merge while something is in the way, and hands the agent what it can mend", async () => {
    h.api.getWorkMerge.mockResolvedValue(
      preview({ blockers: [{ code: "checks_failed", details: ["lint"] }, { code: "conflict", details: [] }, { code: "from_the_future", details: [] }] }),
    );
    h.comment.mockReset().mockResolvedValue({});
    const dialog = await ask();
    expect(await within(dialog).findByText("Checks failed: lint")).toBeVisible();
    expect(dialog).toHaveTextContent("It conflicts with main");
    // A reason this version does not know still means no.
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(3);
    expect(within(dialog).queryByRole("button", { name: "Merge" })).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Give to the agent" }));
    await waitFor(() => expect(h.comment).toHaveBeenCalled());
    expect(h.comment.mock.calls[0]![1]).toContain("lint");
    expect(h.comment.mock.calls[0]![1]).toContain("up to date with main");
  });

  it("shows the new state when the pull request changed, and asks again", async () => {
    const newer = preview();
    newer.pull_request.head_sha = "head-2";
    h.api.mergeWork.mockRejectedValueOnce(refusal("changed", { preview: newer }));
    const dialog = await ask();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Merge" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("changed since you looked");
    fireEvent.click(within(dialog).getByRole("button", { name: "Merge" }));
    await waitFor(() => expect(h.api.mergeWork).toHaveBeenCalledTimes(2));
    expect(h.api.mergeWork.mock.calls[1]![1]).toMatchObject({ head_sha: "head-2" });
  });

  it("does not claim that nothing happened when the answer was lost", async () => {
    h.api.mergeWork.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const dialog = await ask();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Merge" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("not clear whether the merge went through");
  });

  it("repeats GitHub's own words when it refuses, and says when GitHub is away", async () => {
    h.api.mergeWork.mockRejectedValueOnce(refusal("refused"));
    const dialog = await ask();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Merge" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("GitHub refused: Needs a review");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    h.api.getWorkMerge.mockRejectedValue(new Error("offline"));
    fireEvent.click(within(card(1)).getByRole("button", { name: "Merge" }));
    expect(await screen.findByText(/GitHub did not answer/)).toBeVisible();
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "Merge" })).toBeNull();
  });
});

describe("releases", () => {
  const item: WorkReleaseItem = {
    pull_request_id: "pr-7", provider: "github", repo_owner: "acme", repo_name: "app", number: 7, title: "Change 7",
    html_url: "https://github.com/acme/app/pull/7", merged_at: "2026-12-20T10:00:00Z",
    issues: [{ id: "i1", identifier: "MUL-1", title: "Task 1", project_id: "p-1" }],
  };
  const releases = (patch: Partial<WorkReleases> = {}): WorkReleases => ({
    releases: [],
    next: { items: [item], hidden_count: 0, suggested_name: "1.0" },
    can_release: true,
    ...patch,
  });
  const next = () => document.querySelector<HTMLButtonElement>("[data-work-release=next]")!;
  const last = () => document.querySelector<HTMLButtonElement>("[data-work-release=last]")!;

  it("says that nothing was released, and releases what was shown on a confirmed click", async () => {
    h.tree.releases = releases();
    h.api.createWorkRelease.mockResolvedValue(undefined);
    await renderPage();
    expect(last()).toHaveTextContent("Nothing released yet");
    fireEvent.click(last());
    expect(await screen.findByRole("dialog")).toHaveTextContent("a computer where gh is signed in");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(next()).toHaveTextContent("Merged: 1");

    fireEvent.click(next());
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("starts no workflow and creates no tag");
    expect(h.api.createWorkRelease).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Winter" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Release: 1" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(h.api.createWorkRelease).toHaveBeenCalledExactlyOnceWith({ name: "Winter", pull_request_ids: ["pr-7"] });
  });

  it("explains a refused release and keeps the dialog", async () => {
    h.tree.releases = releases();
    h.api.createWorkRelease.mockRejectedValue(refusal("name_taken"));
    await renderPage();
    fireEvent.click(next());
    fireEvent.click(await screen.findByRole("button", { name: "Release: 1" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already a release with this name");
  });

  it("shows a member what is in it without the release button", async () => {
    h.tree.releases = releases({ can_release: false });
    await renderPage();
    fireEvent.click(next());
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Only owners and admins can release");
    expect(within(dialog).queryByRole("button", { name: /^Release/ })).toBeNull();
    expect(within(dialog).getByRole("link", { name: "#7 Change 7" })).toBeVisible();
  });

  it("asks an agent to undo one change, in the project it came from", async () => {
    h.tree.releases = releases();
    await renderPage();
    fireEvent.click(next());
    fireEvent.click(await screen.findByRole("button", { name: "Take out #7" }));
    fireEvent.click(await screen.findByRole("button", { name: "Prepare the undo" }));
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0]![0]).toMatchObject({
      title: "Undo #7: Change 7",
      assignee_id: "agent-1",
      project_id: "p-1",
      description: expect.stringContaining("Do not merge it"),
    });
  });

  it("takes a merged card back out before it is released", async () => {
    h.tree.nodes = [node(1, { state: { kind: "merged", tone: "ok" }, inNext: [item], pullRequests: [summary(7, 1, "merged")] })];
    h.tree.releases = releases();
    await renderPage();
    fireEvent.click(within(card(1)).getByRole("button", { name: "Take out" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Take #7 back out?");
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe("a past release", () => {
  const part = (number: number): WorkReleaseItem => ({
    pull_request_id: `pr-${number}`, provider: "github", repo_owner: "acme", repo_name: "app", number, title: `Change ${number}`,
    html_url: `https://github.com/acme/app/pull/${number}`, merged_at: "2026-12-20T10:00:00Z",
    issues: [{
      id: `old-${number}`, identifier: `MUL-${number}`, title: `Old part ${number}`, project_id: "p-1", stage: number - 30,
      parent: { id: "old-30", identifier: "MUL-30", title: "Old big task", project_id: "p-1" },
    }],
  });
  const tag = (name: string, patch: Partial<WorkRelease> = {}): WorkRelease => ({
    id: `t-${name}`, source: "tag", name, commit_sha: "c".repeat(40), repo_owner: "acme", repo_name: "app", contents_known: true, other_numbers: [],
    released_at: "2026-12-20T10:00:00Z", released_by_id: "", released_by_name: "", items: [], hidden_count: 0, ...patch,
  });
  const end = (which: "last" | "next") => document.querySelector<HTMLButtonElement>(`[data-work-release=${which}]`)!;
  const strip = () => screen.queryByRole("region", { name: /^The past/ });
  beforeEach(() => {
    const releases: WorkReleases = {
      releases: [tag("v1.2", { items: [part(31), part(32)], other_numbers: [5, 6] }), tag("v1.1", { contents_known: false })],
      next: { items: [], hidden_count: 0, suggested_name: "v1.3" },
      can_release: true,
    };
    h.tree.releases = releases;
  });

  it("leads back through the releases and forward again, and the keyboard goes along", async () => {
    await renderPage();
    expect(end("last")).toHaveTextContent("v1.2");
    fireEvent.click(end("last"));
    expect(h.nav.path).toBe("/acme/work?release=t-v1.2");
    expect(strip()).toHaveTextContent("View only. Current work does not change.");
    expect(end("next")).toHaveTextContent("Release v1.2");
    await waitFor(() => expect(end("next")).toHaveFocus());

    fireEvent.click(end("last"));
    expect(h.nav.path).toBe("/acme/work?release=t-v1.1");
    expect(screen.getByText(/What is in this release is not known/)).toBeInTheDocument();
    expect(end("last")).toBeDisabled();
    fireEvent.click(end("next"));
    expect(h.nav.path).toBe("/acme/work?release=t-v1.2");
    await waitFor(() => expect(end("last")).toHaveFocus());
    fireEvent.click(end("next"));
    expect(h.nav.path).toBe("/acme/work");
    expect(strip()).toBeNull();
    expect(title(1)).toBeInTheDocument();
  });

  it("switches releases above the tree", async () => {
    await renderPage();
    const switcher = screen.getByRole("group", { name: "Tree up to release:" });
    expect(within(switcher).getAllByRole("button").map((button) => button.textContent)).toEqual(["v1.1", "v1.2", "Now"]);
    fireEvent.click(within(switcher).getByRole("button", { name: "v1.2" }));
    expect(within(switcher).getByRole("button", { name: "v1.2" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Back to now" }));
    expect(h.nav.path).toBe("/acme/work");
  });

  it("shows what went in, in place, and offers nothing that changes it", async () => {
    h.nav.path = "/acme/work?release=t-v1.2";
    useWorkTreeStore.setState({ offsets: { "old-30": { x: 500, y: 0 } } });
    await renderPage();
    expect(screen.getByText("No issue in Multica: #5, #6")).toBeInTheDocument();
    const big = document.querySelector<HTMLElement>('[data-work-card="old-30"]')!;
    expect(big).toHaveTextContent("Parts in this release: 2");
    fireEvent.pointerDown(big, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(big, { pointerId: 1, clientX: 180, clientY: 130 });
    fireEvent.pointerUp(big, { pointerId: 1, clientX: 180, clientY: 130 });
    expect(useWorkTreeStore.getState().offsets).toEqual({ "old-30": { x: 500, y: 0 } });

    fireEvent.click(screen.getByRole("button", { name: "Old big task" }), { detail: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Old part 31" }), { detail: 0 });
    const panel = await screen.findByRole("region", { name: "Old part 31" });
    expect(within(panel).getByRole("link", { name: "#31 Change 31" })).toBeVisible();
    expect(within(panel).getByRole("link", { name: "Open the chat" })).toHaveAttribute("href", "/acme/work?issue=MUL-31");
    expect(document.querySelector("[data-work-port]")).toBeNull();
    for (const name of ["Merge", "Take out", "Split", "Stop"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(detail()).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Old part 31" })).toBeNull();
  });

  it("runs the release itself on the viewer's computer, through the same window", async () => {
    h.nav.path = "/acme/work?release=t-v1.2";
    h.api.listWorkRuns.mockResolvedValue({ computers: [{ id: "c-1", name: "Studio", state: "ready" }], runs: [] });
    h.api.prepareWorkRun.mockResolvedValue(undefined);
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Open this version" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Release v1.2");
    fireEvent.click(await within(dialog).findByRole("button", { name: /Studio/ }));
    await waitFor(() => expect(h.api.prepareWorkRun).toHaveBeenCalledExactlyOnceWith({ release_id: "t-v1.2" }, "c-1"));
  });

  it("starts a fix from the release only after a confirmed description", async () => {
    h.nav.path = "/acme/work?release=t-v1.2";
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Fix from here" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("v1.2 itself stays as it is.");
    expect(dialog).toHaveTextContent("The agent starts right away.");
    expect(within(dialog).getByRole("button", { name: "Create and start" })).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "What should be fixed?" }), { target: { value: "The title is cut off\nOn a phone" } });
    expect(h.create).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create and start" }));
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce());
    expect(h.create.mock.calls[0]![0]).toMatchObject({
      title: "The title is cut off", status: "todo", assignee_id: "agent-1", project_id: "p-1",
      description: expect.stringContaining(`release v1.2 of acme/app, commit ${"c".repeat(40)}`),
    });
    await waitFor(() => expect(h.nav.path).toBe("/acme/work"));
  });

  it("neither runs nor starts from a release whose commit is not known", async () => {
    (h.tree.releases as WorkReleases).releases[0]!.commit_sha = "";
    h.nav.path = "/acme/work?release=t-v1.2";
    await renderPage();
    expect(strip()).toHaveTextContent("No version tag is known");
    expect(screen.getByRole("button", { name: "Open this version" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Fix from here" })).toBeDisabled();
  });
});

describe("pulling a line to the next release", () => {
  const pullToNext = async () => {
    const next = document.querySelector<HTMLElement>("[data-work-release=next]")!;
    document.elementFromPoint = () => next;
    const port = card(1).querySelector<HTMLElement>("[data-work-port]")!;
    fireEvent.pointerDown(port, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(port, { pointerId: 1, clientX: 60, clientY: 90 });
    const hint = await screen.findByText(/MUL-1/, { selector: "[role=status]" });
    const text = hint.textContent;
    fireEvent.pointerUp(port, { pointerId: 1, clientX: 60, clientY: 90 });
    return text;
  };
  afterEach(() => void Reflect.deleteProperty(document, "elementFromPoint"));

  it("says it will ask to merge, and asks", async () => {
    h.tree.nodes = [node(1, { pullRequests: [summary(7, 1)] })];
    h.api.getWorkMerge.mockResolvedValue(preview());
    await renderPage();
    expect(await pullToNext()).toBe("Let go to merge #7 of MUL-1");
    expect(await screen.findByText("Merge #7 into main?")).toBeVisible();
    expect(h.api.mergeWork).not.toHaveBeenCalled();
  });

  it("says why it cannot, and opens nothing", async () => {
    h.tree.nodes = [node(1)];
    await renderPage();
    expect(await pullToNext()).toBe("MUL-1 has no open pull request to merge");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("without a person", () => {
  const DEV = { ...ADA, id: "dev", name: "Dev", work_role: "developer" } as Agent;
  const REV = { ...ADA, id: "rev", name: "Rev", work_role: "reviewer" } as Agent;
  const going = (number: number, step: string, patch: Partial<WorkAutoIssue> = {}): WorkAutoIssue => ({
    issue_id: `i${number}`, root_issue_id: `i${number}`, enabled_by: "me", developer_id: "dev", reviewer_id: "rev",
    step, reason: "", fix_rounds: 0, runs: 1, merges: false, merges_without_checks: false, ...patch,
  });
  const show = (...issues: WorkAutoIssue[]) => {
    h.tree.auto = { issues, projects: [], tasks_at_once: 2, run_limit: 6, fix_limit: 2, merging: "ready" } satisfies WorkAuto;
  };
  const sign = (number = 1) => screen.queryByRole("button", { name: `Without a person: Task ${number}` });
  const todo = { status: "todo", assignee_type: null, assignee_id: null } as const;
  beforeEach(() => void (h.role = "owner"));

  it("is switched on for one task with its developer and reviewer", async () => {
    h.tree.nodes = [node(1, {}, todo)];
    show();
    h.api.setWorkAuto.mockResolvedValue(undefined);
    await renderPage([ADA, DEV, REV]);
    expect(sign()).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "Stop everything" })).toBeNull();
    fireEvent.click(sign()!);
    const dialog = await screen.findByRole("dialog", { name: "Without a person" });
    expect(dialog).toHaveTextContent("at most 2 times");
    expect(within(dialog).getByRole("switch", { name: "Merge by itself" })).not.toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(h.api.setWorkAuto).toHaveBeenCalledWith("i1", { developer_id: "dev", reviewer_id: "rev" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says which roles are missing", async () => {
    h.tree.nodes = [node(1, {}, todo)];
    show();
    await renderPage([ADA, DEV]);
    fireEvent.click(sign()!);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("another the reviewer role");
    expect(within(dialog).queryByRole("button", { name: "Turn on" })).toBeNull();
    expect(within(dialog).getByRole("link", { name: "Open agents" })).toBeInTheDocument();
  });

  it("is offered only to who manages the work, and only where the server can do it", async () => {
    h.tree.nodes = [node(1, {}, todo)];
    const { unmount } = await renderPage([DEV, REV]);
    expect(sign()).toBeNull();
    unmount();
    h.role = "member";
    show();
    await renderPage([DEV, REV]);
    expect(sign()).toBeNull();
  });

  it("says what happens next, and takes the buttons for it away", async () => {
    const blocked_by = [{ id: "i9", identifier: "MUL-9", closed: false, via: "manual" }] as unknown as Issue["blocked_by"];
    h.tree.nodes = [
      node(1, { auto: going(1, "fix", { fix_rounds: 1 }), state: { kind: "fix_first", tone: "bad" } }),
      node(2, { auto: going(2, "blocked") }, { ...todo, blocked_by }),
      node(3, { auto: going(3, "ready", { reason: "no_checks" }) }),
      node(4, { auto: going(4, "person", { reason: "rounds" }), state: { kind: "fix_first", tone: "bad" } }),
      node(5, { auto: going(5, "something new") }),
    ];
    show(...h.tree.nodes.map((one) => (one as WorkNode).auto!));
    await renderPage([DEV, REV]);
    expect(within(card(1)).getByRole("button", { name: "Developer fixes, 1 of 2" })).toBeInTheDocument();
    expect(within(card(1)).queryByRole("button", { name: "Give to the agent" })).toBeNull();
    expect(within(card(2)).getByText("Waits for the merge of MUL-9")).toBeInTheDocument();
    expect(within(card(2)).queryByRole("button", { name: /^Start work/ })).toBeNull();
    expect(within(card(3)).getByText("Ready, but there are no checks")).toBeInTheDocument();
    expect(within(card(4)).getByText("Needs you: still not fixed after all rounds")).toBeInTheDocument();
    expect(within(card(4)).getByRole("button", { name: "Give to the agent" })).toBeInTheDocument();
    expect(within(card(5)).getByText("Starts in a moment")).toBeInTheDocument();
  });

  it("is turned off for one task, and begins again after a person helped", async () => {
    h.tree.nodes = [node(1, { auto: going(1, "person", { reason: "failed", root_issue_id: "i7", runs: 3 }) })];
    show((h.tree.nodes[0] as WorkNode).auto!);
    h.api.setWorkAuto.mockResolvedValue(undefined);
    await renderPage([DEV, REV]);
    fireEvent.click(sign()!);
    let dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Runs: 3 of 6");
    expect(dialog).toHaveTextContent("It is on because the issue above it is");
    fireEvent.click(within(dialog).getByRole("button", { name: "Start again" }));
    await waitFor(() => expect(h.api.setWorkAuto).toHaveBeenCalledWith("i1", { developer_id: "dev", reviewer_id: "rev" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(sign()!);
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(h.api.setWorkAuto).toHaveBeenLastCalledWith("i1", null));
  });

  describe("merging by itself", () => {
    const mergeSwitch = (dialog: HTMLElement) => within(dialog).getByRole("switch", { name: "Merge by itself" });
    beforeEach(() => {
      h.api.setWorkAuto.mockResolvedValue(undefined);
      h.api.setWorkAutoMerges.mockResolvedValue(undefined);
    });

    it("is a choice of its own when it is turned on", async () => {
      h.tree.nodes = [node(1, {}, todo)];
      show();
      await renderPage([DEV, REV]);
      fireEvent.click(sign()!);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("switch", { name: "Also when there are no checks" })).toBeNull();
      fireEvent.click(mergeSwitch(dialog));
      expect(within(dialog).getByRole("switch", { name: "Also when there are no checks" })).not.toBeChecked();
      fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
      await waitFor(() =>
        expect(h.api.setWorkAuto).toHaveBeenCalledWith("i1", { developer_id: "dev", reviewer_id: "rev", merges: true, merges_without_checks: false }),
      );
    });

    it("changes at once for what is on already, and the card says why it did not merge", async () => {
      h.tree.nodes = [node(1, { auto: going(1, "ready", { reason: "rules", merges: true }) })];
      show((h.tree.nodes[0] as WorkNode).auto!);
      await renderPage([DEV, REV]);
      fireEvent.click(within(card(1)).getByRole("button", { name: "Not merged: repository rules" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(mergeSwitch(dialog));
      await waitFor(() => expect(h.api.setWorkAutoMerges).toHaveBeenCalledWith("i1", false, { merges: false, merges_without_checks: false }));
    });

    it("says plainly that GitHub is not connected", async () => {
      h.tree.nodes = [node(1, {}, todo)];
      show();
      (h.tree.auto as WorkAuto).merging = "no_github";
      await renderPage([DEV, REV]);
      fireEvent.click(sign()!);
      const dialog = await screen.findByRole("dialog");
      expect(mergeSwitch(dialog)).toHaveAttribute("aria-disabled", "true");
      expect(dialog).toHaveTextContent("GitHub is not connected to this workspace");
    });
  });

  describe("for a whole project", () => {
    const inProject = { ...todo, project_id: "p1" } as const;
    const on = (patch: Partial<WorkAutoProject> = {}) => {
      const project = { project_id: "p1", enabled_by: "me", developer_id: "dev", reviewer_id: "rev", merges: false, merges_without_checks: false, out_issue_ids: [], ...patch };
      h.tree.auto = { issues: [], projects: [project], tasks_at_once: 2, run_limit: 6, fix_limit: 2, merging: "ready" } satisfies WorkAuto;
    };
    beforeEach(() => {
      h.api.listProjects.mockResolvedValue({ projects: [{ id: "p1", title: "Notes", archived_at: null }], total: 1 });
      h.api.setWorkAuto.mockResolvedValue(undefined);
      h.api.setWorkAutoProject.mockResolvedValue(undefined);
    });

    it("is switched on from any of its issues", async () => {
      h.tree.nodes = [node(1, {}, inProject)];
      show();
      await renderPage([DEV, REV]);
      fireEvent.click(sign()!);
      const dialog = await screen.findByRole("dialog");
      await userEvent.click(await within(dialog).findByRole("combobox", { name: "Where" }));
      await userEvent.click(await screen.findByRole("option", { name: "The whole project Notes" }));
      expect(dialog).toHaveTextContent("once a person starts it");
      fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
      await waitFor(() => expect(h.api.setWorkAutoProject).toHaveBeenCalledWith("p1", { developer_id: "dev", reviewer_id: "rev" }));
      expect(h.api.setWorkAuto).not.toHaveBeenCalled();
    });

    it("says so on the tree and lets one issue stay out", async () => {
      h.tree.nodes = [node(1, {}, inProject)];
      on();
      await renderPage([DEV, REV]);
      expect(await screen.findByText("Projects: Notes")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop everything" })).toBeInTheDocument();
      expect(sign()).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(sign()!);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("button", { name: "Turn on" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Leave this issue out" }));
      await waitFor(() => expect(h.api.setWorkAuto).toHaveBeenCalledWith("i1", null));
    });

    it("is switched off, and an issue that stays out can still be switched on", async () => {
      h.tree.nodes = [node(1, {}, inProject)];
      on({ out_issue_ids: ["i1"] });
      await renderPage([DEV, REV]);
      expect(sign()).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(sign()!);
      const dialog = await screen.findByRole("dialog");
      expect(await within(dialog).findByText("This issue stays out of it.")).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Turn on" })).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Turn off for the project" }));
      await waitFor(() => expect(h.api.setWorkAutoProject).toHaveBeenCalledWith("p1", null));
    });

    it("is not offered where the server can only switch issues", async () => {
      h.tree.nodes = [node(1, {}, inProject)];
      h.tree.auto = { issues: [], projects: null, tasks_at_once: 2, run_limit: 6, fix_limit: 2, merging: "ready" } satisfies WorkAuto;
      await renderPage([DEV, REV]);
      fireEvent.click(sign()!);
      const dialog = await screen.findByRole("dialog");
      await waitFor(() => expect(h.api.listProjects).toHaveBeenCalled());
      expect(within(dialog).queryByRole("combobox", { name: "Where" })).toBeNull();
    });
  });

  it("stops everything with one button", async () => {
    show(going(1, "develop"), going(2, "parts"), going(3, "review"));
    h.api.stopWorkAuto.mockResolvedValue(undefined);
    await renderPage([DEV, REV]);
    expect(screen.getByText("Without a person: 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop everything" }));
    await waitFor(() => expect(h.api.stopWorkAuto).toHaveBeenCalledOnce());
  });
});

describe("a review that does not say yes", () => {
  const withReview = (kind: WorkNode["state"]["kind"], review: WorkNode["review"]) =>
    node(1, { state: { kind, tone: "ask" }, pullRequests: [summary(7, 1)], review });

  it("makes the next step the main button, and still lets a person merge", async () => {
    h.tree.nodes = [withReview("fix_first", { kind: "fix", findings: 2 })];
    h.comment.mockResolvedValue({});
    await renderPage();
    expect(within(card(1)).getByText("Fix first")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Merge" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Give to the agent" }));
    await waitFor(() => expect(h.comment).toHaveBeenCalledWith("i1", expect.stringContaining("found things to fix first")));
  });

  it.each([
    ["review_outdated", { kind: "outdated" }, "Review is outdated"],
    ["tests_unchecked", { kind: "unchecked" }, "Tests not checked"],
  ] as const)("does not call %s ready", async (kind, review, text) => {
    h.tree.nodes = [withReview(kind, review)];
    await renderPage([ADA, { ...ADA, id: "rev", name: "Rev", work_role: "reviewer" } as Agent]);
    expect(within(card(1)).getByText(text)).toBeInTheDocument();
    expect(within(card(1)).queryByText("Ready to merge")).toBeNull();
    expect(screen.getByRole("button", { name: "Review: Task 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Merge" })).toBeInTheDocument();
  });
});

describe("starting a developer and a reviewer", () => {
  const agent = (id: string, work_role: string, patch: Partial<Agent> = {}) => ({ ...ADA, id, name: id, work_role, ...patch }) as Agent;
  const DEV = agent("dev", "developer");
  const REV = agent("rev", "reviewer");
  const todo = { status: "todo", assignee_type: null, assignee_id: null } as const;
  const start = () => screen.queryByRole("button", { name: "Start work: Task 1" });
  const review = () => screen.queryByRole("button", { name: "Review: Task 1" });
  const withPullRequest = (patch: Partial<WorkNode> = {}) =>
    node(1, { state: { kind: "ready_for_review", tone: "ok" }, pullRequests: [summary(7, 1)], ...patch });

  it("gives a task nobody has begun to the developer, once", async () => {
    h.tree.nodes = [node(1, { state: { kind: "no_agent", tone: "muted" } }, { ...todo, status: "backlog" }), node(2)];
    let assigned = () => {};
    h.update.mockReturnValue(new Promise<void>((resolve) => (assigned = resolve)));
    await renderPage([ADA, DEV, REV]);
    fireEvent.click(start()!);
    expect(start()).toBeDisabled();
    fireEvent.click(start()!);
    await waitFor(() => expect(h.update).toHaveBeenCalledWith({ id: "i1", status: "todo", assignee_type: "agent", assignee_id: "dev" }));
    assigned();
    await waitFor(() => expect(start()).toBeEnabled());
    expect(h.update).toHaveBeenCalledOnce();
    // Work that is under way is not started again.
    expect(screen.queryByRole("button", { name: "Start work: Task 2" })).toBeNull();
  });

  it("starts the developer that already has the task without assigning it again", async () => {
    h.tree.nodes = [node(1, {}, { status: "todo", assignee_type: "agent", assignee_id: "dev" })];
    h.retry.mockResolvedValue({});
    await renderPage([DEV, agent("dev-2", "developer")]);
    fireEvent.click(start()!);
    await waitFor(() => expect(h.retry).toHaveBeenCalledWith(undefined));
    expect(h.update).not.toHaveBeenCalled();
  });

  it("starts nothing when a run began in the meantime", async () => {
    h.tree.nodes = [node(1, {}, todo)];
    h.api.getAgentTaskSnapshot.mockResolvedValue([{ id: "t1", issue_id: "i1", status: "queued" }]);
    await renderPage([DEV]);
    fireEvent.click(start()!);
    await waitFor(() => expect(start()).toBeEnabled());
    expect(h.update).not.toHaveBeenCalled();
  });

  it("says what a blocked task waits for", async () => {
    const blocker = (number: number, closed: boolean) => ({ id: `i${number}`, identifier: `MUL-${number}`, closed, via: "manual" });
    h.tree.nodes = [node(1, {}, { ...todo, blocked_by: [blocker(8, true), blocker(9, false)] as Issue["blocked_by"] })];
    await renderPage([DEV]);
    expect(within(card(1)).getByText("Waits for MUL-9")).toBeInTheDocument();
    expect(start()).toBeNull();
  });

  it("asks which one when there are several, and says where to set the role when there is none", async () => {
    h.tree.nodes = [node(1, {}, todo)];
    const { unmount } = await renderPage([DEV, agent("dev-2", "developer")]);
    fireEvent.click(start()!);
    const choice = await screen.findByRole("dialog", { name: "Start work" });
    expect(h.update).not.toHaveBeenCalled();
    fireEvent.click(within(choice).getByRole("button", { name: "Start work" }));
    await waitFor(() => expect(h.update).toHaveBeenCalledWith({ id: "i1", assignee_type: "agent", assignee_id: "dev" }));
    unmount();

    await renderPage();
    fireEvent.click(start()!);
    const none = await screen.findByRole("dialog", { name: "No agent is a developer yet" });
    expect(within(none).getByRole("link", { name: "Open agents" })).toHaveAttribute("href", "/acme/agents");
  });

  it("is not offered where the viewer may not run that agent, or a colleague has the task", async () => {
    h.tree.nodes = [node(1, {}, todo)];
    const { unmount } = await renderPage([ADA, agent("dev", "developer", { owner_id: "other", permission_mode: "private", visibility: "private" })]);
    expect(start()).toBeNull();
    unmount();
    h.tree.nodes = [node(1, {}, { ...todo, assignee_type: "member", assignee_id: "other" })];
    await renderPage([DEV]);
    expect(start()).toBeNull();
  });

  it("starts the parts of a task, not the task itself", async () => {
    h.tree.nodes = [node(1, {}, todo), node(2, {}, { ...todo, parent_issue_id: "i1" })];
    await renderPage([DEV]);
    expect(start()).toBeNull();
    await openInPlace(title(1), 2);
    expect(start()).toBeNull();
    expect(screen.getByRole("button", { name: "Start work: Task 2" })).toBeInTheDocument();
  });

  it("asks the reviewer in the chat of the task and leaves the assignee alone", async () => {
    h.tree.nodes = [withPullRequest()];
    h.comment.mockResolvedValue({});
    await renderPage([ADA, REV]);
    fireEvent.click(review()!);
    await waitFor(() => expect(h.comment).toHaveBeenCalledOnce());
    const [issueId, text] = h.comment.mock.calls[0]!;
    expect(issueId).toBe("i1");
    expect(text).toContain("mention://agent/rev");
    expect(text).toContain("(`review.pr-7`)");
    expect(h.update).not.toHaveBeenCalled();
  });

  it("shows what the review says, and offers another one only for newer commits", async () => {
    h.tree.nodes = [withPullRequest({ review: { kind: "fix", findings: 2 } })];
    const { update } = await renderPage([REV]);
    expect(within(card(1)).getByText("Review: fix first, 2")).toBeInTheDocument();
    expect(review()).toBeNull();
    h.tree.nodes = [withPullRequest({ review: { kind: "merge" } })];
    update();
    expect(within(card(1)).getByText("Review: can merge")).toBeInTheDocument();
    h.tree.nodes = [withPullRequest({ review: { kind: "unchecked" } })];
    update();
    expect(within(card(1)).getByText("Tests not run")).toBeInTheDocument();
    expect(review()).toBeInTheDocument();
    h.tree.nodes = [withPullRequest({ review: { kind: "outdated" } })];
    update();
    expect(within(card(1)).getByText("Outdated")).toBeInTheDocument();
    expect(review()).toBeInTheDocument();
    h.tree.nodes = [withPullRequest({ state: { kind: "working", tone: "line", run: { id: "t1", issue_id: "i1", status: "running", agent_id: "rev" } as AgentTask } })];
    update();
    expect(review()).toBeNull();
    expect(within(card(1)).getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });
});

describe("shared pull requests", () => {
  const sharedNode = (patch: Partial<WorkShared> = {}, state: object = { kind: "ready_to_merge", tone: "ok" }) => ({
    shared: {
      id: "s-20",
      pull_request: { ...summary(20, 0), id: "pr-20", additions: 40 },
      base: "main",
      sources: [7, 8].map((n) => ({ pull_request_id: `pr-${n}`, number: n, title: "", state: "open", html_url: "", outdated: false, issue_ids: [`i${n - 6}`] })),
      hidden_count: 1,
      ...patch,
    },
    state,
    cardIds: ["i1", "i2"],
    names: ["Task 1", "Task 2"],
    issueIds: new Set(["i1", "i2"]),
    inside: false,
    holder: h.tree.nodes[0] as WorkNode,
    review: { kind: "none" as const },
  });
  const pullOnto = async (from: HTMLElement, onto: HTMLElement) => {
    document.elementFromPoint = () => onto;
    const port = from.querySelector<HTMLElement>("[data-work-port]")!;
    fireEvent.pointerDown(port, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(port, { pointerId: 1, clientX: 60, clientY: 90 });
    const text = document.querySelector("[data-slot=work-canvas] > [role=status]")?.textContent ?? null;
    fireEvent.pointerUp(port, { pointerId: 1, clientX: 60, clientY: 90 });
    return text;
  };

  it("can be reviewed as a whole, in the first task inside it", async () => {
    h.tree.nodes = [node(1, { shared: true }), node(2, { shared: true })];
    h.tree.shared = [sharedNode()];
    h.comment.mockResolvedValue({});
    const reviewer = { ...ADA, id: "rev", name: "Rev", work_role: "reviewer" } as Agent;
    const { update } = await renderPage([ADA, reviewer]);
    const shared = document.querySelector<HTMLElement>('[data-work-card="s-20"]')!;
    fireEvent.click(within(shared).getByRole("button", { name: /^Review/ }));
    await waitFor(() => expect(h.comment).toHaveBeenCalledWith("i1", expect.stringContaining("review.pr-20")));

    const run = { id: "t1", issue_id: "i1", status: "queued", agent_id: "rev" } as AgentTask;
    h.tree.nodes = [node(1, { shared: true, state: { kind: "queued", tone: "line", run } }), node(2, { shared: true })];
    h.tree.shared = [sharedNode()];
    update();
    const now = document.querySelector<HTMLElement>('[data-work-card="s-20"]')!;
    expect(within(now).getByText("Rev: Starting soon")).toBeInTheDocument();
    expect(within(now).getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(within(now).queryByRole("button", { name: /^Review/ })).toBeNull();
  });
  const sharedCard = () => document.querySelector<HTMLElement>(`[data-work-card="s-20"]`)!;
  afterEach(() => void Reflect.deleteProperty(document, "elementFromPoint"));
  beforeEach(() => {
    h.tree.sharedOf = new Map();
    h.tree.nodes = [node(1, { pullRequests: [summary(7, 1)] }), node(2, { pullRequests: [summary(8, 2)] }), node(3)];
  });

  it("combines two cards after saying what will happen", async () => {
    h.api.combineWork.mockResolvedValue({ id: "s-20", number: 20 });
    await renderPage();
    expect(await pullOnto(card(1), card(2))).toBe("Let go to combine MUL-1 and MUL-2 into one shared PR");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("their branches are not changed");
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["#7 Change 7", "#8 Change 8"]);
    expect(h.api.combineWork).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Combine" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(h.api.combineWork).toHaveBeenCalledExactlyOnceWith(["pr-7", "pr-8"]);
  });

  it("says why a card takes no line, and adds no sub-issue there", async () => {
    await renderPage();
    expect(await pullOnto(card(1), card(3))).toBe("MUL-3 has no open pull request to combine");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the pull request that conflicts", async () => {
    h.api.combineWork.mockRejectedValue(refusal("conflict", { details: ["#8"] }));
    await renderPage();
    await pullOnto(card(1), card(2));
    fireEvent.click(await screen.findByRole("button", { name: "Combine" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("#8 conflicts with the others");
  });

  it("shows what is inside, and merges or splits it only as a whole", async () => {
    const shared = sharedNode();
    h.tree.shared = [shared];
    h.tree.sharedOf = new Map([["pr-7", shared.shared], ["pr-8", shared.shared]]);
    h.tree.nodes = [
      node(1, { pullRequests: [summary(7, 1)], shared: true, state: { kind: "ready_to_merge", tone: "ok" } }),
      node(2, { pullRequests: [summary(8, 2)], shared: true }),
      node(3, { pullRequests: [summary(9, 3)] }),
    ];
    h.api.getWorkMerge.mockResolvedValue(preview({ blockers: [{ code: "outdated", details: ["#7"] }] }));
    h.api.changeWorkShared.mockResolvedValue(undefined);
    await renderPage();
    expect(sharedCard()).toHaveTextContent("Inside: Task 1, Task 2 · you cannot see: 1");
    expect(card(1)).toHaveAttribute("inert");
    await openInPlace(screen.getByRole("button", { name: "Shared PR #20" }), 1, 1);
    expect(sharedCard()).toHaveAttribute("data-work-frame");
    expect(card(1)).not.toHaveAttribute("inert");
    // Not all of it is known, so it can only be split as a whole.
    expect(within(card(1)).queryByRole("button", { name: "Take out" })).toBeNull();
    expect(within(card(1)).queryByRole("button", { name: "Merge" })).toBeNull();

    // A line from a card inside stands for the whole.
    expect(await pullOnto(card(1), card(2))).toBe("They are already in one shared PR");
    await pullOnto(card(1), card(3));
    expect((await screen.findAllByRole("listitem")).map((item) => item.textContent)).toEqual(["#9 Change 9", "#20 Change 20"]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(sharedCard()).getByRole("button", { name: "Merge" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/New commits are missing in it: #7/)).toBeVisible();
    expect(h.api.getWorkMerge).toHaveBeenCalledWith("pr-20");
    fireEvent.click(within(dialog).getByRole("button", { name: "Bring in new commits" }));
    await waitFor(() => expect(h.api.changeWorkShared).toHaveBeenCalledWith("s-20", "update"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(sharedCard()).getByRole("button", { name: "Split" }));
    const split = await screen.findByRole("dialog");
    expect(split).toHaveTextContent("no commit is lost");
    fireEvent.click(within(split).getByRole("button", { name: "Split" }));
    await waitFor(() => expect(h.api.changeWorkShared).toHaveBeenLastCalledWith("s-20", "split"));
  });

  describe("taking a part out", () => {
    const openShared = async (count: number) => {
      const made = sharedNode({ hidden_count: 0 });
      made.shared.sources = [7, 8, 9].slice(0, count).map((n) => ({ ...made.shared.sources[0]!, pull_request_id: `pr-${n}`, number: n, issue_ids: [`i${n - 6}`] }));
      made.cardIds = ["i1", "i2", "i3"].slice(0, count);
      h.tree.shared = [made];
      h.api.changeWorkShared.mockResolvedValue(undefined);
      await renderPage();
      await openInPlace(screen.getByRole("button", { name: "Shared PR #20" }), 2, 1);
      fireEvent.click(within(card(2)).getByRole("button", { name: "Take out" }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Take MUL-2 out of shared PR #20?");
      expect(h.api.changeWorkShared).not.toHaveBeenCalled();
      return dialog;
    };

    it("combines the rest again", async () => {
      h.api.combineWork.mockResolvedValue({ id: "s-21", number: 21 });
      const dialog = await openShared(3);
      expect(dialog).toHaveTextContent("Stays together: #7, #9");
      fireEvent.click(within(dialog).getByRole("button", { name: "Take out" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(h.api.changeWorkShared).toHaveBeenCalledExactlyOnceWith("s-20", "split");
      expect(h.api.combineWork).toHaveBeenCalledExactlyOnceWith(["pr-7", "pr-9"]);
    });

    it("only splits it when one pull request would be left", async () => {
      const dialog = await openShared(2);
      fireEvent.click(within(dialog).getByRole("button", { name: "Take out" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(h.api.combineWork).not.toHaveBeenCalled();
    });

    it("says that it is split when the rest does not go together, and does not split twice", async () => {
      h.api.combineWork.mockRejectedValueOnce(refusal("conflict", { details: ["#9"] })).mockResolvedValue({ id: "s-21", number: 21 });
      const dialog = await openShared(3);
      fireEvent.click(within(dialog).getByRole("button", { name: "Take out" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("Shared PR #20 is split, but the rest could not be combined again. #9 conflicts");
      fireEvent.click(within(dialog).getByRole("button", { name: "Combine" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(h.api.changeWorkShared).toHaveBeenCalledOnce();
      expect(h.api.combineWork).toHaveBeenCalledTimes(2);
    });
  });

  it("assembles a task with its sub-issues", async () => {
    const child = node(2, { pullRequests: [summary(8, 2)] });
    child.issue.parent_issue_id = "i1";
    h.tree.nodes = [node(1, { pullRequests: [summary(7, 1)] }), child, node(3)];
    await renderPage();
    expect(within(card(3)).queryByRole("button", { name: "Assemble" })).toBeNull();
    await openInPlace(title(1), 2);
    fireEvent.click(within(card(1)).getByRole("button", { name: "Assemble" }));
    expect((await screen.findAllByRole("listitem")).map((item) => item.textContent)).toEqual(["#7 Change 7", "#8 Change 8"]);
  });
});

describe("clashes", () => {
  const clash = (patch: object = {}) => ({
    id: "i1:i2",
    kind: "lines",
    files: [{ path: "src/editor/theme.ts", kind: "lines", line: 40 }, { path: "logo.png", kind: "file", line: 0 }],
    file_count: 3,
    sides: [{ cardId: "i1", pullRequestId: "pr-7" }, { cardId: "i2", pullRequestId: "pr-9" }],
    ...patch,
  });
  const label = () => document.querySelector<HTMLElement>("[data-work-clash]")!;
  beforeEach(() => {
    h.tree.sharedOf = new Map();
    h.tree.clashes = [clash()];
    h.tree.nodes = [
      node(1, { pullRequests: [summary(7, 1)], changed: 900 }),
      node(2, { pullRequests: [summary(8, 2), summary(9, 2)], changed: 20 }),
      node(3),
    ];
  });

  it("names the place, and merges the smaller one first", async () => {
    h.api.getWorkMerge.mockResolvedValue(preview());
    await renderPage();
    expect(label()).toHaveTextContent("Same lines: theme.ts +2");
    fireEvent.click(label());
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("MUL-2 and MUL-1 change the same lines");
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "src/editor/theme.tsAround line 40",
      "logo.pngOnly the file is known to be the same, not the lines.",
      "More files: 1",
    ]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Merge MUL-2 first" }));
    // The pull request that is meant, not the oldest of that issue.
    await waitFor(() => expect(h.api.getWorkMerge).toHaveBeenCalledWith("pr-9"));
    expect(h.api.mergeWork).not.toHaveBeenCalled();
  });

  it("combines just the two that overlap", async () => {
    h.tree.clashes = [clash({ kind: "file", file_count: 1 })];
    await renderPage();
    expect(label()).toHaveTextContent("Same file: theme.ts");
    fireEvent.click(label());
    fireEvent.click(await screen.findByRole("button", { name: "Combine" }));
    await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["#7 Change 7", "#9 Change 9"]));
  });

  it("shows no line inside a closed card, and says what was not checked", async () => {
    h.tree.nodes = [node(1, { pullRequests: [summary(7, 1)] }), node(2, { pullRequests: [summary(9, 2)] }, { parent_issue_id: "i1" })];
    h.tree.unchecked = 4;
    await renderPage();
    expect(label()).not.toBeVisible();
    expect(screen.getByText("Not checked for overlaps: 4")).toBeVisible();
  });
});

describe("splitting a task", () => {
  it("asks an agent for a proposal only after a confirmation", async () => {
    h.comment.mockResolvedValue({});
    await renderPage();
    fireEvent.click(within(card(3)).getByRole("button", { name: "Split" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("None of them starts before you accept it.");
    expect(h.comment).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Ask the agent" }));
    await waitFor(() => expect(h.comment).toHaveBeenCalledOnce());
    expect(h.comment.mock.calls[0]).toEqual(["i3", expect.stringContaining("--key proposal --value true")]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("starts or removes proposals when a person decides", async () => {
    const proposed = (number: number, fields = {}) =>
      node(number, { proposed: true }, { parent_issue_id: "i1", assignee_id: null, assignee_type: null, creator_type: "agent", creator_id: "agent-1", ...fields });
    h.tree.nodes = [node(1), proposed(2), proposed(3, { assignee_type: "member", assignee_id: "me" }), proposed(4)];
    h.update.mockImplementation(async ({ id }: { id: string }) => {
      if (id === "i2") throw new Error("no");
    });
    await renderPage();
    await openInPlace(title(1), 4);
    expect(within(card(1)).queryByRole("button", { name: "Split" })).toBeNull();
    expect(card(4).querySelector("[data-work-port]")).toBeNull();
    fireEvent.click(within(card(4)).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(h.update).toHaveBeenCalledExactlyOnceWith({ id: "i4", status: "cancelled" }));

    h.update.mockClear();
    fireEvent.click(within(card(1)).getByRole("button", { name: "Accept all: 3" }));
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(3));
    expect(h.update.mock.calls.slice(0, 2).map(([input]) => input)).toEqual([
      { id: "i2", status: "todo", assignee_type: "agent", assignee_id: "agent-1" },
      { id: "i3", status: "todo" },
    ]);
    await waitFor(() => expect(within(card(1)).getByRole("button", { name: "Accept all: 3" })).toBeEnabled());
  });
});

describe("variant selection", () => {
  it("only cancels the named alternative after a second click", async () => {
    h.tree.nodes = [
      node(1),
      node(2, { pullRequests: [summary(2, 2)] }, { parent_issue_id: "i1" }),
      node(3, { pullRequests: [summary(3, 3)] }, { parent_issue_id: "i1", assignee_id: "agent-2" }),
    ];
    h.api.listWorkRuns.mockResolvedValue({
      computers: [],
      runs: [2, 3].map((n) => ({
        id: "run-" + n, pull_request_id: "pr-" + n, computer_name: "Studio", head_sha: "head-" + n,
        branch: "topic-" + n, status: "running", picture_at: "2026-01-01T10:00:00Z",
      })),
    });
    h.api.workRunPicture.mockResolvedValue({ arrayBuffer: async () => Uint8Array.of(255, 216, 255).buffer });
    await renderPage();
    fireEvent.click(title(1), { detail: 0 });
    fireEvent.click(within(card(1)).getByRole("button", { name: "Split" }));
    fireEvent.click(await screen.findByRole("button", { name: "Two variants" }));
    fireEvent.click(await screen.findByRole("button", { name: "MUL-2" }));
    fireEvent.click(await screen.findByRole("button", { name: "MUL-3" }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep MUL-2" }));
    expect(h.update).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel MUL-3" }));
    await waitFor(() => expect(h.update).toHaveBeenCalledExactlyOnceWith({ id: "i3", status: "cancelled" }));
    expect(h.api.mergeWork).not.toHaveBeenCalled();
  });
});
