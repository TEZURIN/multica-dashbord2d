import { useCallback, useMemo } from "react";
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { agentTaskSnapshotOptions } from "@multica/core/agents";
import { issuePullRequestSummariesOptions, issuePullRequestsOptions } from "@multica/core/github/queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { inboxListOptions } from "@multica/core/inbox/queries";
import { useIssueStatuses } from "@multica/core/issue-statuses/hooks";
import { issueTasksOptions, issueTimelineOptions, sidebarIssuesOptions } from "@multica/core/issues/queries";
import { issueStatusCategory } from "@multica/core/issues";
import { issueUnreadOptions } from "@multica/core/issues/unread";
import { useCurrentMember } from "@multica/core/permissions";
import type {
  AgentTask,
  InboxItem,
  Issue,
  IssuePullRequestSummary,
  IssueStatusCategory,
  IssueTableQuerySpec,
  TimelineEntry,
  WorkReleaseItem,
} from "@multica/core/types";
import {
  addedLines,
  changedLines,
  lastMessage,
  waitsForViewer,
  workCardState,
  workReleasesOptions,
  type WorkCardState,
} from "@multica/core/work-tree";
import { agentListOptions } from "@multica/core/workspace/queries";

/** Open tasks the tree shows at most; the page says so when there are more. */
const OPEN_LIMIT = 300;
const FINISHED_LIMIT = 50;
/** Finished work that no release has taken stays on the tree this long. */
const FINISHED_DAYS = 14;
/** Open pull requests whose checks are read. */
const PULL_REQUEST_LIMIT = 30;

const ACTIVE_RUN = new Set(["queued", "dispatched", "waiting_local_directory", "deferred", "running"]);

export interface WorkNode {
  issue: Issue;
  state: WorkCardState;
  /** It stands still until the viewer does something. */
  waits: boolean;
  finished: boolean;
  /** Agents holding or running it, for the filter. */
  agentIds: string[];
  /** Added plus removed lines of its pull requests, when known. */
  changed: number | null;
  /** The added ones alone, when known. */
  added: number | null;
  /** Names of the checks that fail on its open pull requests. */
  failedChecks: readonly string[];
  /** Its linked pull requests, newest first. */
  pullRequests: readonly IssuePullRequestSummary[];
  /** Its merged work that the next release will hold. */
  inNext: readonly WorkReleaseItem[];
  /** The last comment; undefined until the card has been looked at up close. */
  last?: TimelineEntry;
  /** Its comments have been read, so no `last` means there are none. */
  read: boolean;
}

const EMPTY: never[] = [];

/** The pull requests a merge can still take, oldest first. */
export const openPullRequests = (node: Pick<WorkNode, "pullRequests">) =>
  node.pullRequests.filter((pr) => pr.state !== "merged" && pr.state !== "closed").sort((a, b) => a.number - b.number);

function groupByIssue<T>(items: readonly T[], issueId: (item: T) => string | null | undefined): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = issueId(item);
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

const dataOf = <T,>(results: UseQueryResult<T>[]) => results.map((result) => result.data);

/**
 * The tasks of the Work tree and what each of them is doing, from the same
 * queries the rest of the product uses, so realtime keeps them current.
 *
 * Comments and run lists exist per issue only. `closeUp` names the cards near
 * enough to read; just those load theirs, and `seen` keeps what was read
 * before in use without refreshing it.
 */
export function useWorkTree(closeUp: ReadonlySet<string>, seen: readonly string[]) {
  const wsId = useWorkspaceId();
  const catalog = useIssueStatuses(wsId);
  const { userId, role } = useCurrentMember(wsId);

  const request = (categories: IssueStatusCategory[], sort: IssueTableQuerySpec["sort"]) => ({
    table: {
      scope: { kind: "workspace" as const },
      filters: {
        statuses: catalog.statuses.filter((status) => categories.includes(catalog.categoryOf(status.key))).map((status) => status.key),
        include_sub_issues: true,
      },
      sort,
    },
  });
  const statusesReady = catalog.statuses.length > 0;
  // The `view:` prefix makes realtime refresh these lists on any issue change.
  const open = useQuery({
    ...sidebarIssuesOptions(
      wsId,
      "view:work-tree-open",
      request(["unstarted", "started"], { field: "created_at", direction: "desc" }),
      OPEN_LIMIT,
    ),
    enabled: statusesReady,
    placeholderData: (previous) => previous,
  });
  const finished = useQuery({
    ...sidebarIssuesOptions(
      wsId,
      "view:work-tree-finished",
      request(["done"], { field: "updated_at", direction: "desc" }),
      FINISHED_LIMIT,
    ),
    enabled: statusesReady,
    placeholderData: (previous) => previous,
  });

  const { data: snapshot = EMPTY as AgentTask[] } = useQuery(agentTaskSnapshotOptions(wsId));
  const { data: inbox = EMPTY as InboxItem[] } = useQuery(inboxListOptions(wsId));
  const { data: unread = EMPTY } = useQuery(issueUnreadOptions(wsId));
  const { data: agents = EMPTY } = useQuery(agentListOptions(wsId));
  const { data: summaries } = useQuery(issuePullRequestSummariesOptions(wsId));
  const { data: releases } = useQuery({ ...workReleasesOptions(wsId), enabled: role !== "guest" });

  /** Pull requests that are out; an issue whose merged ones all are has left the tree. */
  const released = useMemo(
    () => new Set((releases?.releases ?? EMPTY).flatMap((release) => release.items.map((item) => item.pull_request_id))),
    [releases],
  );

  const issues = useMemo(() => {
    const openIssues = open.data?.issues ?? EMPTY;
    const parents = new Set(openIssues.map((issue) => issue.parent_issue_id));
    const since = Date.now() - FINISHED_DAYS * 86_400_000;
    const isOut = (id: string) => {
      const merged = summaries?.[id]?.filter((pr) => pr.state === "merged") ?? EMPTY;
      return merged.length > 0 && merged.every((pr) => released.has(pr.id));
    };
    const recent = (finished.data?.issues ?? EMPTY).filter(
      (issue) => parents.has(issue.id) || (Date.parse(issue.updated_at) > since && !isOut(issue.id)),
    );
    const byId = new Map([...recent, ...openIssues].map((issue) => [issue.id, issue]));
    // Oldest first, so a new task joins at the end and nothing else moves.
    return [...byId.values()].sort((a, b) => a.number - b.number);
  }, [open.data, finished.data, summaries, released]);

  const withOpenPullRequest = useMemo(
    () =>
      issues
        .filter((issue) => summaries?.[issue.id]?.some((pr) => pr.state !== "merged" && pr.state !== "closed"))
        .slice(-PULL_REQUEST_LIMIT)
        .map((issue) => issue.id),
    [issues, summaries],
  );
  const pullRequests = useQueries({
    queries: withOpenPullRequest.map((id) => issuePullRequestsOptions(id)),
    combine: dataOf,
  });
  const timelines = useQueries({
    queries: seen.map((id) => ({
      ...issueTimelineOptions(id),
      enabled: closeUp.has(id),
      refetchOnWindowFocus: false,
    })),
    combine: dataOf,
  });
  const runs = useQueries({
    queries: seen.map((id) => ({ ...issueTasksOptions(id), enabled: closeUp.has(id), refetchOnWindowFocus: false })),
    combine: dataOf,
  });

  const nodes = useMemo(() => {
    const tasks = groupByIssue(snapshot, (task) => task.issue_id);
    const notices = groupByIssue(inbox, (item) => item.issue_id);
    const unreadById = new Map(unread.map((item) => [item.issue_id, item]));
    const detailAt = new Map(withOpenPullRequest.map((id, index) => [id, index]));
    const seenAt = new Map(seen.map((id, index) => [id, index]));
    const inNext = new Map<string, WorkReleaseItem[]>();
    for (const item of releases?.next.items ?? EMPTY) {
      for (const { id } of item.issues) inNext.set(id, [...(inNext.get(id) ?? EMPTY), item]);
    }
    const ownAgentIds = new Set(agents.filter((agent) => agent.owner_id === userId).map((agent) => agent.id));

    return issues.map((issue): WorkNode => {
      const own = tasks.get(issue.id) ?? EMPTY;
      const activeRuns = own.filter((task) => ACTIVE_RUN.has(task.status));
      const at = seenAt.get(issue.id);
      const timeline = at === undefined ? undefined : timelines[at];
      const details = pullRequests[detailAt.get(issue.id) ?? -1]?.pull_requests;
      const issueInbox = notices.get(issue.id) ?? EMPTY;
      const summary = summaries?.[issue.id];
      const state = workCardState(issue, {
        activeRuns,
        runs: at === undefined ? undefined : runs[at],
        lastOutcome: own
          .filter((task) => task.status === "completed" || task.status === "failed")
          .sort((a, b) => Date.parse(b.completed_at ?? b.created_at) - Date.parse(a.completed_at ?? a.created_at))[0],
        timeline,
        inbox: issueInbox,
        unread: unreadById.get(issue.id),
        pullRequests: summary,
        pullRequestDetails: details,
      });
      const category = issueStatusCategory(issue);
      const agentIds = new Set(activeRuns.map((task) => task.agent_id));
      if (issue.assignee_type === "agent" && issue.assignee_id) agentIds.add(issue.assignee_id);
      return {
        issue,
        state,
        waits: waitsForViewer(issue, state, {
          userId: userId ?? undefined,
          ownAgentIds,
          notified: issueInbox.some((item) => item.type === "agent_question" || item.type === "task_failed"),
        }),
        finished: category === "done" || category === "closed",
        agentIds: [...agentIds],
        changed: changedLines(details),
        added: addedLines(details),
        failedChecks:
          state.kind === "checks_failed" ? [...new Set((details ?? []).flatMap((pr) => pr.failed_check_names ?? []))] : EMPTY,
        pullRequests: summary ?? EMPTY,
        inNext: inNext.get(issue.id) ?? EMPTY,
        last: lastMessage(timeline),
        read: timeline !== undefined,
      };
    });
  }, [issues, snapshot, inbox, unread, agents, summaries, releases, withOpenPullRequest, pullRequests, seen, timelines, runs, userId]);

  const { refetch: refetchOpen } = open;
  const { refetch: refetchFinished } = finished;
  const { retry: retryStatuses } = catalog;
  const retry = useCallback(() => {
    retryStatuses();
    void refetchOpen();
    void refetchFinished();
  }, [refetchOpen, refetchFinished, retryStatuses]);

  const failed = !open.data && (open.isError || (catalog.isError && !statusesReady));
  const shownOpen = open.data?.issues.length ?? 0;
  return {
    nodes,
    /** Undefined until read, and on a server that keeps no releases. */
    releases,
    /** Every open task, and how many of them the tree leaves out. */
    total: open.data?.total ?? 0,
    hidden: Math.max(0, (open.data?.total ?? 0) - shownOpen),
    // Finished cards arriving after the open ones would make the tree jump.
    isLoading: !failed && (!open.data || (!finished.data && !finished.isError)),
    isError: failed,
    retry,
  };
}
