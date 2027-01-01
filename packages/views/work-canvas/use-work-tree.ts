import { useCallback, useMemo } from "react";
import { useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { agentTaskSnapshotOptions } from "@multica/core/agents";
import { issuePullRequestSummariesOptions, issuePullRequestsOptions } from "@multica/core/github/queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { inboxListOptions } from "@multica/core/inbox/queries";
import { useIssueStatuses } from "@multica/core/issue-statuses/hooks";
import {
  childIssueProgressOptions,
  childrenByParentsOptions,
  issueTasksOptions,
  issueTimelineOptions,
  sidebarIssuesOptions,
} from "@multica/core/issues/queries";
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
  WorkAutoIssue,
  WorkReleaseItem,
  WorkShared,
} from "@multica/core/types";
import {
  addedLines,
  changedLines,
  clashesOfCards,
  isAutoWithPerson,
  isProposal,
  lastMessage,
  openSharedOf,
  partOrder,
  reviewedState,
  waitsForViewer,
  workAutoOptions,
  workCardState,
  workClashesOptions,
  workReview,
  workReleasesOptions,
  workSharedOptions,
  workSharedState,
  type CardClash,
  type TreeCardInput,
  type WorkReview,
  type WorkCardState,
  type WorkCardTone,
  type WorkSharedStateKind,
} from "@multica/core/work-tree";
import { agentListOptions } from "@multica/core/workspace/queries";

/** Open tasks the tree shows at most; the page says so when there are more. */
const OPEN_LIMIT = 300;
const FINISHED_LIMIT = 50;
/** Finished work that no release has taken stays on the tree this long. */
const FINISHED_DAYS = 14;
/** Open pull requests whose checks are read. */
const PULL_REQUEST_LIMIT = 30;

export const ACTIVE_RUN = new Set(["queued", "dispatched", "waiting_local_directory", "deferred", "running"]);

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
  /** All its open pull requests are in a shared one, which is what moves on. */
  shared: boolean;
  /** An agent proposed it as a part of its parent; a person has yet to accept it. */
  proposed: boolean;
  /** What a review says about its open pull requests; null while that is not known. */
  review: WorkReview | null;
  /** It goes on without a person. */
  auto: WorkAutoIssue | null;
  /** Its merged work that the next release will hold. */
  inNext: readonly WorkReleaseItem[];
  /** The last comment; undefined until the card has been looked at up close. */
  last?: TimelineEntry;
  /** Its comments have been read, so no `last` means there are none. */
  read: boolean;
}

/** A shared pull request on the tree. */
export interface SharedNode {
  shared: WorkShared;
  state: { kind: WorkSharedStateKind; tone: WorkCardTone };
  /** The cards it was made from. */
  cardIds: readonly string[];
  /** What is directly in it: issues, else pull requests by number. */
  names: readonly string[];
  /** The issues in it, to any depth. */
  issueIds: ReadonlySet<string>;
  /** It is part of another open one. */
  inside: boolean;
  /** The task a review of it is asked for and kept in. */
  holder: WorkNode | null;
  review: WorkReview | null;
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

/** The cards as the layout takes them: what each is inside, and what it comes after. */
export function treeInputs(nodes: readonly Pick<WorkNode, "issue">[], shared: readonly SharedNode[]): TreeCardInput[] {
  const after = new Map(
    [...groupByIssue(nodes, ({ issue }) => issue.parent_issue_id).values()].flatMap((parts) => [
      ...partOrder(parts.map(({ issue }) => issue)),
    ]),
  );
  return [
    ...nodes.map(({ issue: { id, parent_issue_id: parentId } }) => ({ id, parentId, after: after.get(id) })),
    ...shared.map(({ shared: { id }, cardIds }) => ({ id, parentId: null, sourceIds: cardIds, after: cardIds })),
  ];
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

  // A server without shared pull requests answers 404: nothing can be combined there.
  const { data: sharedList } = useQuery({ ...workSharedOptions(wsId), enabled: role !== "guest" });
  const sharedOf = useMemo(() => openSharedOf(sharedList ?? EMPTY), [sharedList]);
  const { data: compared } = useQuery({ ...workClashesOptions(wsId), enabled: role !== "guest" });
  // A server without it answers 404: then nothing goes on without a person.
  const { data: auto } = useQuery({ ...workAutoOptions(wsId), enabled: role !== "guest" });
  const autoOf = useMemo(() => new Map((auto?.issues ?? EMPTY).map((one) => [one.issue_id, one])), [auto]);

  /** Pull requests that are out; an issue whose merged ones all are has left the tree. */
  const released = useMemo(
    () => new Set((releases?.releases ?? EMPTY).flatMap((release) => release.items.map((item) => item.pull_request_id))),
    [releases],
  );

  const onTree = useMemo(() => {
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
    return [...byId.values()];
  }, [open.data, finished.data, summaries, released]);

  // A task is shown with every part it has, also those finished long ago.
  const client = useQueryClient();
  const { data: progress } = useQuery(childIssueProgressOptions(wsId));
  const partial = useMemo(() => {
    const here = new Map<string, number>();
    for (const { parent_issue_id: id } of onTree) if (id) here.set(id, (here.get(id) ?? 0) + 1);
    return onTree.flatMap(({ id }) => ((progress?.get(id)?.total ?? 0) > (here.get(id) ?? 0) ? [id] : [])).sort();
  }, [onTree, progress]);
  const { data: parts } = useQuery({
    ...childrenByParentsOptions(wsId, partial, client),
    placeholderData: (previous) => previous,
  });
  const issues = useMemo(() => {
    const byId = new Map(onTree.map((issue) => [issue.id, issue]));
    for (const id of partial) {
      for (const part of parts?.get(id) ?? EMPTY) {
        if (!byId.has(part.id) && issueStatusCategory(part) !== "closed") byId.set(part.id, part);
      }
    }
    // Oldest first, so a new task joins at the end and nothing else moves.
    return [...byId.values()].sort((a, b) => a.number - b.number);
  }, [onTree, partial, parts]);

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
      const summary = summaries?.[issue.id] ?? (EMPTY as IssuePullRequestSummary[]);
      const openSummary = openPullRequests({ pullRequests: summary });
      const shared = openSummary.length > 0 && openSummary.every((pr) => sharedOf.has(pr.id));
      const review = workReview(issue.metadata, openSummary.map((pr) => pr.id), details);
      const ownState = workCardState(issue, {
        activeRuns,
        runs: at === undefined ? undefined : runs[at],
        lastOutcome: own
          .filter((task) => task.status === "completed" || task.status === "failed")
          .sort((a, b) => Date.parse(b.completed_at ?? b.created_at) - Date.parse(a.completed_at ?? a.created_at))[0],
        timeline,
        inbox: issueInbox,
        unread: unreadById.get(issue.id),
        pullRequests: summaries && summary,
        pullRequestDetails: details,
      });
      const state: WorkCardState = shared ? ownState : reviewedState(ownState, review, details);
      const going = autoOf.get(issue.id) ?? null;
      const needsViewer = waitsForViewer(issue, state, {
        userId: userId ?? undefined,
        ownAgentIds,
        notified: issueInbox.some((item) => item.type === "agent_question" || item.type === "task_failed"),
      });
      const category = issueStatusCategory(issue);
      const agentIds = new Set(activeRuns.map((task) => task.agent_id));
      if (issue.assignee_type === "agent" && issue.assignee_id) agentIds.add(issue.assignee_id);
      return {
        issue,
        state,
        // Merging is up to the shared card then.
        waits: going
          ? // Agents take the next step, unless it is a person's.
            isAutoWithPerson(going) ? needsViewer || going.enabled_by === userId : state.kind === "question" && needsViewer
          : !(shared && (state.kind === "ready_to_merge" || state.kind === "ready_for_review")) && needsViewer,
        finished: category === "done" || category === "closed",
        agentIds: [...agentIds],
        changed: changedLines(details),
        added: addedLines(details),
        failedChecks:
          state.kind === "checks_failed" ? [...new Set((details ?? []).flatMap((pr) => pr.failed_check_names ?? []))] : EMPTY,
        pullRequests: summary,
        shared,
        proposed: isProposal(issue),
        review,
        auto: going,
        inNext: inNext.get(issue.id) ?? EMPTY,
        last: lastMessage(timeline),
        read: timeline !== undefined,
      };
    });
  }, [issues, snapshot, inbox, unread, agents, summaries, releases, sharedOf, autoOf, withOpenPullRequest, pullRequests, seen, timelines, runs, userId]);

  const shared = useMemo(() => {
    const list = sharedList ?? EMPTY;
    const byIssue = new Map(nodes.map((node) => [node.issue.id, node]));
    const byPullRequest = new Map(list.map((one) => [one.pull_request.id, one]));
    const issuesIn = (one: WorkShared, seen = new Set<string>()): string[] => {
      if (seen.has(one.id)) return [];
      seen.add(one.id);
      return one.sources.flatMap((source) => {
        const inner = byPullRequest.get(source.pull_request_id);
        return inner ? issuesIn(inner, seen) : source.issue_ids;
      });
    };
    const found = list.map((one): SharedNode => {
      const issueIds = new Set(issuesIn(one));
      const holder = nodes.find((node) => issueIds.has(node.issue.id)) ?? null;
      const review = workReview(holder?.issue.metadata, [one.pull_request.id], [one.pull_request]);
      return {
        shared: one,
        state: reviewedState(workSharedState(one), review, [one.pull_request]),
        cardIds: [],
        names: one.sources.map((source) => {
          const own = source.issue_ids.flatMap((id) => byIssue.get(id)?.issue.title ?? []);
          return own.length > 0 ? own.join(", ") : `#${source.number}`;
        }),
        issueIds,
        inside: sharedOf.has(one.pull_request.id),
        holder,
        review,
      };
    });
    // A merged one goes when what is in it is released.
    const shown = found.filter(
      ({ state, issueIds }) => state.kind !== "merged" || [...issueIds].some((id) => (byIssue.get(id)?.inNext.length ?? 0) > 0),
    );
    const cards = new Set([...byIssue.keys(), ...shown.map((node) => node.shared.id)]);
    return shown.map((node) => ({
      ...node,
      cardIds: node.shared.sources.flatMap((source) => {
        const inner = byPullRequest.get(source.pull_request_id);
        return (inner ? [inner.id] : source.issue_ids).filter((id) => cards.has(id));
      }),
    }));
  }, [sharedList, sharedOf, nodes]);

  const clashes = useMemo((): CardClash[] => {
    const cards = new Map<string, string[]>();
    for (const { issue, pullRequests } of nodes) {
      for (const pr of openPullRequests({ pullRequests })) cards.set(pr.id, [...(cards.get(pr.id) ?? EMPTY), issue.id]);
    }
    // A shared one may be linked to an issue too, but it has a card of its own.
    for (const { shared: one } of shared) cards.set(one.pull_request.id, [one.id]);
    return clashesOfCards(compared?.clashes ?? EMPTY, cards);
  }, [nodes, shared, compared]);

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
    shared,
    clashes,
    /** Open pull requests nobody could compare, so nothing is known about them. */
    unchecked: compared?.unchecked ?? 0,
    /** The outermost open shared pull request of a pull request; undefined where nothing can be combined. */
    sharedOf: sharedList && sharedOf,
    /** What goes on without a person, with its limits; undefined where that is not possible. */
    auto: auto ?? undefined,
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
