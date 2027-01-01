"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useReducedMotion } from "@multica/core/appearance";
import { useWorkspaceId } from "@multica/core/hooks";
import { useInboxUnreadCount } from "@multica/core/inbox/queries";
import { useCanonicalIssue } from "@multica/core/issues/canonical-id";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type { Issue, WorkReleaseItem } from "@multica/core/types";
import { isImeComposing } from "@multica/core/utils";
import {
  MAX_SHARED_SOURCES,
  TREE_ZOOM_STEP,
  mergeFirst,
  planCombine,
  resolveContainers,
  useChangeWorkShared,
  useWorkTreeStore,
  type CardClash,
  type CombinePart,
} from "@multica/core/work-tree";
import { useActorName } from "@multica/core/workspace/hooks";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { TooltipHint } from "@multica/ui/components/common/tooltip-hint";
import { Button, buttonVariants } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { useIsCompact } from "@multica/ui/hooks/use-mobile";
import { FolderKanban, Inbox, ListTodo, MessagesSquare, Minus, Plus, Scan, type IconComponent } from "@multica/ui/icons";
import { useSuppressChatFab } from "../chat/floating-chat-visibility";
import { useT } from "../i18n";
import { PageHeader } from "../layout/page-header";
import { AppLink, useNavigation } from "../navigation";
import { ClashDialog } from "./clash";
import { CommandBar, SubTaskForm } from "./create-work";
import { MergeDialog, type MergeTarget } from "./merge-dialog";
import { PastTree, ReleaseSwitcher, type TreeLanding } from "./past-tree";
import { NextReleaseDialog, NoReleasesDialog, TakeOutDialog } from "./release-dialogs";
import { CombineDialog, SplitSharedDialog, TakePartDialog, canLeaveShared, useSharedProblem } from "./shared-dialogs";
import { SplitWorkDialog, useDecideProposals } from "./split-work";
import { TreeChat } from "./tree-chat";
import { TreeStage } from "./tree-stage";
import { openPullRequests, treeInputs, useWorkTree, type SharedNode, type WorkNode } from "./use-work-tree";
import { CLOSE_UP_LIMIT, WorkCanvas, type PullEnd } from "./work-canvas";
import { WorkReplay } from "./work-replay";
import { WorkChat, useEscape } from "./work-chat";

const ANYONE = "anyone";

/** The one dialog over the tree. */
type WorkDialog =
  | { kind: "merge"; target: MergeTarget }
  | { kind: "combine"; parts: readonly CombinePart[] }
  | { kind: "split"; node: SharedNode }
  | { kind: "take-part"; node: SharedNode; part: readonly string[]; name: string }
  | { kind: "split-work"; node: WorkNode }
  | { kind: "clash"; clash: CardClash }
  | { kind: "next" }
  | { kind: "no-releases" }
  | { kind: "take-out"; item: WorkReleaseItem };

/**
 * The Work page: every open task of the workspace as one tree, from the last
 * release down to the next. The task chat opens over it, named by the URL
 * (`?issue=MUL-1`, and `&view=full` over the whole page), so Back closes it.
 * `?chat=tree` opens the chat about the whole tree in the same place; an issue
 * opened from there covers it and leads back to it.
 * `?release=` shows the tree an earlier release grew from instead.
 */
export function WorkPage() {
  // Nothing of one workspace's tree may show in another.
  return <WorkTreePage key={useWorkspaceId()} />;
}

function WorkTreePage() {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const p = useWorkspacePaths();
  const navigation = useNavigation();
  const still = useReducedMotion();
  const compact = useIsCompact();
  const { getActorName } = useActorName();
  const [stage] = useState(() => new TreeStage());
  // The line at the bottom and the chat composer both reach its corner.
  useSuppressChatFab(true);

  // ---- Data. Only cards near enough to read load their comments and runs.
  const [closeUp, setCloseUp] = useState<ReadonlySet<string>>(() => new Set());
  const [seen, setSeen] = useState<readonly string[]>([]);
  const onLook = useCallback((ids: readonly string[]) => {
    const near = ids.slice(0, CLOSE_UP_LIMIT);
    setCloseUp((current) => (current.size === near.length && near.every((id) => current.has(id)) ? current : new Set(near)));
    setSeen((current) => {
      const added = near.filter((id) => !current.includes(id));
      return added.length > 0 ? [...current, ...added] : current;
    });
  }, []);
  const { nodes, shared, clashes, unchecked, sharedOf, releases, total, hidden, isLoading, isError, retry } = useWorkTree(closeUp, seen);
  const byId = useMemo(() => new Map(nodes.map((node) => [node.issue.id, node])), [nodes]);
  const sharedById = useMemo(() => new Map(shared.map((node) => [node.shared.id, node])), [shared]);

  // ---- The open task, from the URL.
  const ref = navigation.searchParams.get("issue") ?? "";
  const { issue: resolved } = useCanonicalIssue(wsId, ref, { enabled: !!ref });
  // A card's own issue opens at once; only a link to a task off the tree waits.
  const openIssue = ref
    ? (resolved ?? nodes.find(({ issue }) => issue.identifier === ref || issue.id === ref)?.issue)
    : undefined;
  const openId = openIssue?.id ?? null;
  const full = compact || navigation.searchParams.get("view") === "full";
  const treeChat = navigation.searchParams.get("chat") === "tree";
  const tree = treeChat ? p.workTreeChat() : p.work();
  const open = useCallback(
    (issue: Pick<Issue, "id" | "identifier">, wantsFull: boolean) => {
      const path = p.workIssue(issueRouteRef(issue), wantsFull, treeChat);
      // One history entry for the chat, however many tasks it walks through.
      if (!ref) (navigation.pushWithReturnPath ?? navigation.push)(path);
      else if (!navigation.replaceReturnEntry?.(path)) navigation.replace(path);
    },
    [navigation, p, ref, treeChat],
  );
  const close = () => {
    // A return path is the page alone, without what was open on it.
    if (!navigation.backToReturnPath?.(p.work())) navigation.replace(tree);
    // The page under a full-screen chat takes focus only once it is no longer inert.
    if (openId) requestAnimationFrame(() => stage.focusCard(openId));
  };
  const openById = useCallback(
    (id: string, wantsFull: boolean) => {
      const node = byId.get(id);
      if (node) open(node.issue, wantsFull);
    },
    [byId, open],
  );

  const treeChatButton = useRef<HTMLButtonElement>(null);
  const toggleTreeChat = () => {
    if (!treeChat || ref) return (navigation.pushWithReturnPath ?? navigation.push)(p.workTreeChat());
    if (!navigation.backToReturnPath?.(p.work())) navigation.replace(p.work());
    requestAnimationFrame(() => treeChatButton.current?.focus());
  };

  // ---- A past release, from the URL too. One that is not known shows the current tree.
  const [pastStage] = useState(() => new TreeStage());
  const pastId = navigation.searchParams.get("release");
  const past = pastId ? releases?.releases.find((release) => release.id === pastId) : undefined;
  const landing = useRef<TreeLanding | null>(null);
  const goTo = useCallback(
    (id: string | null, land?: TreeLanding) => {
      landing.current = land ?? null;
      navigation.push(id ? p.workRelease(id) : p.work());
    },
    [navigation, p],
  );
  const pageRef = useRef<HTMLDivElement>(null);
  const shownPast = past?.id ?? null;
  useEffect(() => {
    // Whoever went through a release stands on its other side.
    if (landing.current) pageRef.current?.querySelector<HTMLElement>(`[data-work-release=${landing.current}]`)?.focus({ preventScroll: true });
    landing.current = null;
  }, [shownPast]);

  // ---- Moving to a card, into the one it is a part of.
  const [openFrame, setOpenFrame] = useState<string | null>(null);
  const show = useCallback(
    (id: string) => {
      if (!stage.shows(id)) {
        const containers = resolveContainers(treeInputs(nodes, shared));
        let top = id;
        for (let next = containers.get(id) ?? null; next !== null; next = containers.get(next) ?? null) top = next;
        setOpenFrame(top === id ? null : top);
      }
      // After the new layout and the chat's column have taken their room.
      requestAnimationFrame(() => requestAnimationFrame(() => stage.reveal(id)));
    },
    [nodes, shared, stage],
  );
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!openId) shownFor.current = null;
    if (!openId || shownFor.current === openId || !byId.has(openId)) return;
    shownFor.current = openId;
    show(openId);
  }, [openId, byId, show]);

  // New tasks are not on the tree until the server lists them.
  const [arriving, setArriving] = useState<string | null>(null);
  useEffect(() => {
    if (!arriving || !(byId.has(arriving) || sharedById.has(arriving))) return;
    setArriving(null);
    show(arriving);
  }, [arriving, byId, sharedById, show]);
  const onCreated = (issues: Issue[]) => setArriving(issues.at(-1)?.id ?? null);

  // ---- Waiting for me: one after the other, oldest first.
  const waiting = nodes.filter((node) => node.waits);
  const waitingElsewhere = waiting.filter((node) => node.issue.id !== openId);
  const lastWaiting = useRef(0);
  const nextWaiting = () => {
    const after = openIssue?.number ?? lastWaiting.current;
    const next = waitingElsewhere.find((node) => node.issue.number > after) ?? waitingElsewhere[0];
    if (!next) return;
    lastWaiting.current = next.issue.number;
    open(next.issue, full && !!ref);
  };

  // ---- Search and filter dim what does not match.
  const [query, setQuery] = useState("");
  const [agentId, setAgentId] = useState(ANYONE);
  const needle = query.trim().toLowerCase();
  const matches = useCallback(
    (node: WorkNode) =>
      (agentId === ANYONE || node.agentIds.includes(agentId)) &&
      (!needle || `${node.issue.identifier} ${node.issue.title}`.toLowerCase().includes(needle)),
    [agentId, needle],
  );
  const agentItems = useMemo(() => {
    const ids = [...new Set(nodes.flatMap((node) => node.agentIds))];
    return [
      { value: ANYONE, label: t(($) => $.toolbar.all_agents) },
      ...ids.map((id) => ({ value: id, label: getActorName("agent", id) })).sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [nodes, getActorName, t]);
  const lastFound = useRef<string | null>(null);
  const findNext = () => {
    const found = nodes.filter(matches);
    const at = found.findIndex((node) => node.issue.id === lastFound.current);
    const next = found[(at + 1) % found.length];
    if (!needle || !next) return;
    lastFound.current = next.issue.id;
    show(next.issue.id);
  };

  // ---- The form at the end of a pulled line.
  const [parentId, setParentId] = useState<string | null>(null);
  const parent = parentId ? byId.get(parentId)?.issue : undefined;
  const closeForm = useCallback(() => {
    setParentId(null);
    stage.setPull(null);
  }, [stage]);

  // ---- Merging, releasing and taking back out are confirmed in a dialog.
  const [dialog, setDialog] = useState<WorkDialog | null>(null);
  const closeDialog = () => setDialog(null);
  const takeOut = (item: WorkReleaseItem) => setDialog({ kind: "take-out", item });
  const askMerge = useCallback(
    (id: string, pullRequestId?: string) => {
      const one = sharedById.get(id);
      if (one) {
        // Someone who holds one of its issues can mend it.
        const holder = [...one.issueIds].map((issueId) => byId.get(issueId)).find((node) => node && node.agentIds.length > 0);
        setDialog({
          kind: "merge",
          target: {
            pullRequest: one.shared.pull_request,
            issueId: holder?.issue.id ?? "",
            agentId: holder?.agentIds[0],
            others: 0,
            sharedId: id,
          },
        });
        return;
      }
      const node = byId.get(id);
      const own = node ? openPullRequests(node) : [];
      const pullRequest = own.find((pr) => pr.id === pullRequestId) ?? own[0];
      if (!node || !pullRequest) return;
      setDialog({
        kind: "merge",
        target: { pullRequest, issueId: node.issue.id, agentId: node.agentIds[0], others: own.length - 1 },
      });
    },
    [byId, sharedById],
  );
  const askTakeOut = useCallback(
    (id: string) => {
      const host = openFrame ? sharedById.get(openFrame) : undefined;
      if (host && canLeaveShared(host) && host.cardIds.includes(id)) {
        const inner = sharedById.get(id)?.shared.pull_request;
        const part = host.shared.sources
          .filter((source) => (inner ? source.pull_request_id === inner.id : source.issue_ids.includes(id)))
          .map((source) => source.pull_request_id);
        setDialog({ kind: "take-part", node: host, part, name: inner ? `#${inner.number}` : (byId.get(id)?.issue.identifier ?? "") });
        return;
      }
      const item = byId.get(id)?.inNext[0];
      if (item) setDialog({ kind: "take-out", item });
    },
    [byId, sharedById, openFrame],
  );

  // ---- Combining: what a card brings along is its open pull requests, each as
  // the shared one it is already in.
  const partsOf = useCallback(
    (id: string): CombinePart[] => {
      const one = sharedById.get(id);
      const own = one ? [one.shared.pull_request] : openPullRequests(byId.get(id) ?? { pullRequests: [] });
      return own.map((pr) => {
        const { id: prId, number, title, provider = "github", repo_owner, repo_name } = sharedOf?.get(pr.id)?.pull_request ?? pr;
        return { id: prId, number, title, provider, repo_owner, repo_name };
      });
    },
    [byId, sharedById, sharedOf],
  );
  const nameOf = (id: string) => {
    const one = sharedById.get(id);
    return one ? t(($) => $.shared.title, { number: one.shared.pull_request.number }) : (byId.get(id)?.issue.identifier ?? "");
  };
  const toCard = (from: string, onto: string): PullEnd | null => {
    if (!sharedOf) return null;
    const [mine, theirs] = [partsOf(from), partsOf(onto)];
    const { parts, problem } = planCombine(mine, theirs);
    switch (problem) {
      case undefined:
        return {
          text: t(($) => $.shared.drop, { from: nameOf(from), onto: nameOf(onto) }),
          act: () => setDialog({ kind: "combine", parts }),
        };
      case "nothing_open":
        return { text: t(($) => $.shared.drop_nothing, { name: nameOf(mine.length === 0 ? from : onto) }) };
      case "together":
        return { text: t(($) => $.shared.drop_together) };
      case "provider":
        return { text: t(($) => $.shared.problem.provider) };
      case "repository":
        return { text: t(($) => $.shared.problem.repository) };
      case "too_many":
        return { text: t(($) => $.shared.problem.over_limit, { max: MAX_SHARED_SOURCES }) };
    }
  };
  /** A task with its direct sub-issues, where that makes more than one pull request. */
  const branchParts = useMemo(() => {
    const branches = new Map<string, CombinePart[]>();
    if (!sharedOf) return branches;
    for (const { issue } of nodes) {
      const parent = issue.parent_issue_id;
      if (parent && byId.has(parent)) branches.set(parent, [...(branches.get(parent) ?? partsOf(parent)), ...partsOf(issue.id)]);
    }
    for (const [id, all] of branches) {
      const { parts, problem } = planCombine(all, all);
      if (problem) branches.delete(id);
      else branches.set(id, parts);
    }
    return branches;
  }, [nodes, byId, partsOf, sharedOf]);
  const assemblable = useMemo(() => new Set(branchParts.keys()), [branchParts]);
  const assemble = useCallback(
    (id: string) => {
      const parts = branchParts.get(id);
      if (parts) setDialog({ kind: "combine", parts });
    },
    [branchParts],
  );
  const askSplit = useCallback(
    (id: string) => {
      const node = sharedById.get(id);
      if (node) setDialog({ kind: "split", node });
    },
    [sharedById],
  );

  // ---- Two cards that change the same place.
  const askClash = (id: string) => {
    const clash = clashes.find((one) => one.id === id);
    if (clash) setDialog({ kind: "clash", clash });
  };
  const clashDialog = ({ sides, ...clash }: CardClash) => {
    const [a, b] = sides.map((side) => {
      const one = sharedById.get(side.cardId);
      const pr = one?.shared.pull_request;
      return {
        ...side,
        name: nameOf(side.cardId),
        ready: (one ?? byId.get(side.cardId))?.state.kind === "ready_to_merge",
        changed: pr ? (pr.additions ?? 0) + (pr.deletions ?? 0) : (byId.get(side.cardId)?.changed ?? null),
        parts: partsOf(side.cardId).filter((part) => part.id === side.pullRequestId),
      };
    });
    if (!a || !b) return null;
    const first = mergeFirst(a, b);
    const { parts, problem } = planCombine(a.parts, b.parts);
    return (
      <ClashDialog
        clash={clash}
        first={first.name}
        second={(first === a ? b : a).name}
        onMergeFirst={() => askMerge(first.cardId, first.pullRequestId)}
        onCombine={sharedOf && !problem ? () => setDialog({ kind: "combine", parts }) : undefined}
        onClose={closeDialog}
      />
    );
  };

  // ---- Splitting a task: an agent proposes, a person accepts.
  const askSplitWork = useCallback(
    (id: string) => {
      const node = byId.get(id);
      if (node) setDialog({ kind: "split-work", node });
    },
    [byId],
  );
  const decideProposals = useDecideProposals();
  const [deciding, setDeciding] = useState<ReadonlySet<string>>(() => new Set());
  const decide = async (id: string, accept: boolean) => {
    const node = byId.get(id);
    const meant = node?.proposed ? [node] : nodes.filter((other) => other.proposed && other.issue.parent_issue_id === id);
    const ids = [id, ...meant.map(({ issue }) => issue.id)];
    setDeciding((current) => new Set([...current, ...ids]));
    await decideProposals(meant, accept);
    setDeciding((current) => new Set([...current].filter((other) => !ids.includes(other))));
  };

  const updateShared = useChangeWorkShared(wsId);
  const explainShared = useSharedProblem();
  const bringIn = (id: string) => {
    const pr = sharedById.get(id)?.shared.pull_request;
    updateShared
      .mutateAsync({ id, action: "update" })
      .catch((error: unknown) => toast.error(explainShared(error, `${pr?.repo_owner}/${pr?.repo_name}`)));
  };

  const toNextRelease = (id: string): PullEnd => {
    const node = byId.get(id);
    const issue = nameOf(id);
    const own = sharedById.get(id)?.shared.pull_request ?? (node && openPullRequests(node)[0]);
    // What is in a shared pull request goes with it.
    const whole = own && sharedOf?.get(own.id);
    const pr = whole?.pull_request ?? own;
    if (pr) {
      return { release: true, text: t(($) => $.merge.drop, { issue, number: pr.number }), act: () => askMerge(whole?.id ?? id) };
    }
    return {
      release: true,
      text: node?.state.kind === "merged" ? t(($) => $.merge.drop_merged, { issue }) : t(($) => $.merge.drop_nothing, { issue }),
    };
  };

  const moved = useWorkTreeStore((s) => Object.keys(s.offsets).length > 0);
  const tidyUp = useWorkTreeStore((s) => s.tidyUp);

  useEscape(dialog || past ? null : parent ? closeForm : ref ? close : openFrame ? () => setOpenFrame(null) : treeChat ? toggleTreeChat : null);

  let body: ReactNode;
  if (isError) {
    body = (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-body text-muted-foreground">
        <p>{t(($) => $.page.load_failed)}</p>
        <Button variant="outline" onClick={retry}>
          {t(($) => $.page.retry)}
        </Button>
      </div>
    );
  } else if (isLoading) {
    body = (
      <div className="flex h-full items-center justify-center" role="status" aria-label={t(($) => $.page.loading)}>
        <Spinner />
      </div>
    );
  } else {
    body = (
      <>
        <WorkCanvas
          nodes={nodes}
          shared={shared}
          clashes={clashes}
          nameOf={nameOf}
          onClash={askClash}
          updatingShared={updateShared.isPending ? (updateShared.variables?.id ?? null) : null}
          releases={releases}
          stage={stage}
          still={still}
          selectedId={openId}
          openFrame={openFrame}
          onFrame={setOpenFrame}
          columns={compact ? 1 : 3}
          matches={matches}
          closeUp={closeUp}
          onLook={onLook}
          onOpen={openById}
          onPull={setParentId}
          onPullStart={closeForm}
          toNextRelease={toNextRelease}
          toCard={toCard}
          assemblable={assemblable}
          onAssemble={assemble}
          onSplit={askSplitWork}
          onDecide={(id, accept) => void decide(id, accept)}
          deciding={deciding}
          onSplitShared={askSplit}
          onUpdateShared={bringIn}
          onNextRelease={() => setDialog({ kind: "next" })}
          onPastReleases={() => {
            const newest = releases?.releases[0];
            if (newest) goTo(newest.id, "next");
            else setDialog({ kind: "no-releases" });
          }}
          onMerge={askMerge}
          onTakeOut={askTakeOut}
        >
          {parent && (
            <SubTaskForm
              key={parent.id}
              parent={parent}
              stage={stage}
              onClose={closeForm}
              onCreated={(issues) => {
                const created = issues[0];
                if (created) stage.growFromPull(created.id);
                closeForm();
                onCreated(issues);
              }}
            />
          )}
        </WorkCanvas>
        <div className="pointer-events-none absolute inset-x-3 bottom-3 flex flex-col items-center gap-2">
          {nodes.length === 0 && <Note>{t(($) => $.page.empty)}</Note>}
          {hidden > 0 && <Note>{t(($) => $.page.partial, { shown: total - hidden, total })}</Note>}
          {unchecked > 0 && <Note>{t(($) => $.clash.unchecked, { count: unchecked })}</Note>}
          {compact && (
            <Button ref={treeChatButton} size="sm" variant="outline" onClick={toggleTreeChat} className="pointer-events-auto self-end bg-popover shadow-floating">
              <MessagesSquare />
              {t(($) => $.tree_chat.label)}
            </Button>
          )}
          <CommandBar onCreated={onCreated} />
        </div>
      </>
    );
  }

  const treeChatPanel = treeChat && !ref && !past && !isLoading && !isError && (
    <TreeChat narrow={compact} projectIds={nodes.map(({ issue }) => issue.project_id)} total={total} onClose={toggleTreeChat} />
  );
  const shownStage = past ? pastStage : stage;
  return (
    <div ref={pageRef} className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex min-h-0 flex-1 flex-col" inert={(!!ref && full && !!openIssue) || (compact && !!treeChatPanel)}>
        <PageHeader className="gap-1.5">
          <h1 className="shrink-0 pr-1 text-body font-medium">{t(($) => $.page.title)}</h1>
          {!past && (
            <>
              <Button size="sm" variant={waiting.length > 0 ? "brand" : "outline"} disabled={waitingElsewhere.length === 0} onClick={nextWaiting}>
                {t(($) => $.toolbar.waiting, { count: waiting.length })}
              </Button>
              <Input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !isImeComposing(event)) findNext();
                }}
                placeholder={t(($) => $.toolbar.search)}
                aria-label={t(($) => $.toolbar.search)}
                className="h-7 w-24 min-w-0 flex-1 sm:max-w-60"
              />
              <Select items={agentItems} value={agentId} onValueChange={(value) => setAgentId(value ?? ANYONE)}>
                <SelectTrigger size="sm" aria-label={t(($) => $.toolbar.filter_agent)} className="max-w-36 max-md:hidden">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  {agentItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {!past && !compact && (
              <Button
                ref={treeChatButton}
                size="sm"
                variant={treeChat && !ref ? "brandSubtle" : "outline"}
                aria-pressed={treeChat && !ref}
                onClick={toggleTreeChat}
              >
                <MessagesSquare />
                <span className="max-lg:sr-only">{t(($) => $.tree_chat.label)}</span>
              </Button>
            )}
            {moved && !past && (
              <Button size="sm" variant="ghost" onClick={tidyUp}>
                {t(($) => $.toolbar.tidy_up)}
              </Button>
            )}
            <IconButton size="icon-sm" variant="ghost" tooltipSide="bottom" label={t(($) => $.toolbar.zoom_out)} onClick={() => shownStage.zoom(1 / TREE_ZOOM_STEP)} className="max-sm:hidden">
              <Minus />
            </IconButton>
            <IconButton size="icon-sm" variant="ghost" tooltipSide="bottom" label={t(($) => $.toolbar.zoom_in)} onClick={() => shownStage.zoom(TREE_ZOOM_STEP)} className="max-sm:hidden">
              <Plus />
            </IconButton>
            <IconButton size="icon-sm" variant="ghost" tooltipSide="bottom" label={t(($) => $.toolbar.fit)} onClick={() => shownStage.fit()}>
              <Scan />
            </IconButton>
            <InboxLink href={p.inbox()} />
            <ToolbarLink icon={FolderKanban} label={t(($) => $.toolbar.projects)} href={p.projects()} className="max-md:hidden" />
            <ToolbarLink icon={ListTodo} label={t(($) => $.toolbar.all_issues)} href={p.issues()} className="max-md:hidden" />
          </div>
        </PageHeader>
        {releases && releases.releases.length > 0 && <ReleaseSwitcher releases={releases.releases} current={shownPast} onGo={goTo} />}
        {past && releases ? (
          <PastTree
            key={past.id}
            release={past}
            releases={releases.releases}
            stage={pastStage}
            still={still}
            compact={compact}
            onGo={goTo}
            onCreated={(issues) => {
              goTo(null);
              onCreated(issues);
            }}
          />
        ) : (
          <div className="flex min-h-0 flex-1">
            <div className="relative min-w-0 flex-1 overflow-hidden">
              {body}
              {!isLoading && !isError && !ref && (
                <div className="pointer-events-none absolute inset-x-3 top-3 flex justify-center">
                  <WorkReplay nodes={nodes} releases={releases} stage={stage} />
                </div>
              )}
            </div>
            {openIssue && !full && (
              <WorkChat
                issue={openIssue}
                full={false}
                narrow={false}
                waiting={waitingElsewhere.length}
                onNext={nextWaiting}
                onFull={() => open(openIssue, true)}
                onTree={() => open(openIssue, false)}
                onClose={close}
              />
            )}
            {!compact && treeChatPanel}
          </div>
        )}
      </div>
      {compact && treeChatPanel}
      {openIssue && full && (
        <WorkChat
          issue={openIssue}
          full
          narrow={compact}
          waiting={waitingElsewhere.length}
          onNext={nextWaiting}
          onFull={() => open(openIssue, true)}
          onTree={() => open(openIssue, false)}
          onClose={close}
        />
      )}
      {dialog?.kind === "merge" && <MergeDialog key={dialog.target.pullRequest.id} target={dialog.target} onClose={closeDialog} />}
      {dialog?.kind === "combine" && <CombineDialog parts={dialog.parts} onCombined={setArriving} onClose={closeDialog} />}
      {dialog?.kind === "split" && <SplitSharedDialog node={dialog.node} onClose={closeDialog} />}
      {dialog?.kind === "take-part" && (
        <TakePartDialog node={dialog.node} part={dialog.part} name={dialog.name} onCombined={setArriving} onClose={closeDialog} />
      )}
      {dialog?.kind === "split-work" && <SplitWorkDialog childrenOfIssue={nodes.filter((n) => n.issue.parent_issue_id === dialog.node.issue.id)} node={dialog.node} onClose={closeDialog} />}
      {dialog?.kind === "clash" && clashDialog(dialog.clash)}
      {dialog?.kind === "next" && releases && (
        <NextReleaseDialog releases={releases} onTakeOut={takeOut} onClose={closeDialog} />
      )}
      {dialog?.kind === "no-releases" && <NoReleasesDialog onClose={closeDialog} />}
      {dialog?.kind === "take-out" && (
        <TakeOutDialog key={dialog.item.pull_request_id} item={dialog.item} onCreated={onCreated} onClose={closeDialog} />
      )}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="pointer-events-auto rounded-md border bg-popover px-3 py-1.5 text-label text-popover-foreground">
      {children}
    </p>
  );
}

function ToolbarLink({
  icon: Icon,
  label,
  href,
  className,
  children,
}: {
  icon: IconComponent;
  label: string;
  href: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <TooltipHint label={label} side="bottom">
      <AppLink href={href} aria-label={label} className={buttonVariants({ size: children ? "sm" : "icon-sm", variant: "ghost", className })}>
        <Icon />
        {children}
      </AppLink>
    </TooltipHint>
  );
}

function InboxLink({ href }: { href: string }) {
  const { t } = useT("work");
  const unread = useInboxUnreadCount(useWorkspaceId());
  return (
    <ToolbarLink
      icon={Inbox}
      href={href}
      label={unread > 0 ? t(($) => $.toolbar.inbox_unread, { count: unread }) : t(($) => $.toolbar.inbox)}
    >
      {unread > 0 && <span className="tabular-nums">{unread > 99 ? "99+" : unread}</span>}
    </ToolbarLink>
  );
}
