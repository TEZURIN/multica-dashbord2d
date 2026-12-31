"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "@multica/core/appearance";
import { useWorkspaceId } from "@multica/core/hooks";
import { useInboxUnreadCount } from "@multica/core/inbox/queries";
import { useCanonicalIssue } from "@multica/core/issues/canonical-id";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type { Issue, WorkReleaseItem } from "@multica/core/types";
import { isImeComposing } from "@multica/core/utils";
import { TREE_ZOOM_STEP, resolveContainers, useWorkTreeStore } from "@multica/core/work-tree";
import { useActorName } from "@multica/core/workspace/hooks";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { TooltipHint } from "@multica/ui/components/common/tooltip-hint";
import { Button, buttonVariants } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { useIsCompact } from "@multica/ui/hooks/use-mobile";
import { FolderKanban, Inbox, ListTodo, Minus, Plus, Scan, type IconComponent } from "@multica/ui/icons";
import { useSuppressChatFab } from "../chat/floating-chat-visibility";
import { useT } from "../i18n";
import { PageHeader } from "../layout/page-header";
import { AppLink, useNavigation } from "../navigation";
import { CommandBar, SubTaskForm } from "./create-work";
import { MergeDialog } from "./merge-dialog";
import { NextReleaseDialog, PastReleasesDialog, TakeOutDialog } from "./release-dialogs";
import { TreeStage } from "./tree-stage";
import { openPullRequests, useWorkTree, type WorkNode } from "./use-work-tree";
import { CLOSE_UP_LIMIT, WorkCanvas, type PullEnd } from "./work-canvas";
import { WorkChat, useEscape } from "./work-chat";

const ANYONE = "anyone";

/** The one dialog over the tree. */
type WorkDialog =
  | { kind: "merge"; node: WorkNode }
  | { kind: "next" }
  | { kind: "past" }
  | { kind: "take-out"; item: WorkReleaseItem };

/**
 * The Work page: every open task of the workspace as one tree, from the last
 * release down to the next. The task chat opens over it, named by the URL
 * (`?issue=MUL-1`, and `&view=full` over the whole page), so Back closes it.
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
  const { nodes, releases, total, hidden, isLoading, isError, retry } = useWorkTree(closeUp, seen);
  const byId = useMemo(() => new Map(nodes.map((node) => [node.issue.id, node])), [nodes]);

  // ---- The open task, from the URL.
  const ref = navigation.searchParams.get("issue") ?? "";
  const { issue: resolved } = useCanonicalIssue(wsId, ref, { enabled: !!ref });
  // A card's own issue opens at once; only a link to a task off the tree waits.
  const openIssue = ref
    ? (resolved ?? nodes.find(({ issue }) => issue.identifier === ref || issue.id === ref)?.issue)
    : undefined;
  const openId = openIssue?.id ?? null;
  const full = compact || navigation.searchParams.get("view") === "full";
  const tree = p.work();
  const open = useCallback(
    (issue: Pick<Issue, "id" | "identifier">, wantsFull: boolean) => {
      const path = p.workIssue(issueRouteRef(issue), wantsFull);
      // One history entry for the chat, however many tasks it walks through.
      if (!ref) (navigation.pushWithReturnPath ?? navigation.push)(path);
      else if (!navigation.replaceReturnEntry?.(path)) navigation.replace(path);
    },
    [navigation, p, ref],
  );
  const close = () => {
    if (!navigation.backToReturnPath?.(tree)) navigation.replace(tree);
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

  // ---- Moving to a card, through any fold that hides it.
  const unfold = useWorkTreeStore((s) => s.unfold);
  const show = useCallback(
    (id: string) => {
      const containers = resolveContainers(
        nodes.map(({ issue }) => ({ id: issue.id, parentId: issue.parent_issue_id })),
      );
      const above: string[] = [];
      for (let next = containers.get(id) ?? null; next !== null; next = containers.get(next) ?? null) above.push(next);
      unfold(above);
      // After the unfolded layout and the chat's column have taken their room.
      requestAnimationFrame(() => requestAnimationFrame(() => stage.reveal(id)));
    },
    [nodes, stage, unfold],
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
    if (!arriving || !byId.has(arriving)) return;
    setArriving(null);
    show(arriving);
  }, [arriving, byId, show]);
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
    (id: string) => {
      const node = byId.get(id);
      if (node) setDialog({ kind: "merge", node });
    },
    [byId],
  );
  const askTakeOut = useCallback(
    (id: string) => {
      const item = byId.get(id)?.inNext[0];
      if (item) setDialog({ kind: "take-out", item });
    },
    [byId],
  );
  const toNextRelease = (id: string): PullEnd => {
    const node = byId.get(id);
    const issue = node?.issue.identifier ?? "";
    const pr = node && openPullRequests(node)[0];
    if (pr) return { text: t(($) => $.merge.drop, { issue, number: pr.number }), act: () => askMerge(id) };
    return {
      text: node?.state.kind === "merged" ? t(($) => $.merge.drop_merged, { issue }) : t(($) => $.merge.drop_nothing, { issue }),
    };
  };

  const moved = useWorkTreeStore((s) => Object.keys(s.offsets).length > 0);
  const tidyUp = useWorkTreeStore((s) => s.tidyUp);

  useEscape(dialog ? null : parent ? closeForm : ref ? close : null);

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
          releases={releases}
          stage={stage}
          still={still}
          selectedId={openId}
          matches={matches}
          closeUp={closeUp}
          onLook={onLook}
          onOpen={openById}
          onPull={setParentId}
          onPullStart={closeForm}
          toNextRelease={toNextRelease}
          onNextRelease={() => setDialog({ kind: "next" })}
          onPastReleases={() => setDialog({ kind: "past" })}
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
          <CommandBar onCreated={onCreated} />
        </div>
      </>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex min-h-0 flex-1 flex-col" inert={!!ref && full && !!openIssue}>
        <PageHeader className="gap-1.5">
          <h1 className="shrink-0 pr-1 text-body font-medium">{t(($) => $.page.title)}</h1>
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
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {moved && (
              <Button size="sm" variant="ghost" onClick={tidyUp}>
                {t(($) => $.toolbar.tidy_up)}
              </Button>
            )}
            <IconButton size="icon-sm" variant="ghost" tooltipSide="bottom" label={t(($) => $.toolbar.zoom_out)} onClick={() => stage.zoom(1 / TREE_ZOOM_STEP)} className="max-sm:hidden">
              <Minus />
            </IconButton>
            <IconButton size="icon-sm" variant="ghost" tooltipSide="bottom" label={t(($) => $.toolbar.zoom_in)} onClick={() => stage.zoom(TREE_ZOOM_STEP)} className="max-sm:hidden">
              <Plus />
            </IconButton>
            <IconButton size="icon-sm" variant="ghost" tooltipSide="bottom" label={t(($) => $.toolbar.fit)} onClick={() => stage.fit()}>
              <Scan />
            </IconButton>
            <InboxLink href={p.inbox()} />
            <ToolbarLink icon={FolderKanban} label={t(($) => $.toolbar.projects)} href={p.projects()} className="max-md:hidden" />
            <ToolbarLink icon={ListTodo} label={t(($) => $.toolbar.all_issues)} href={p.issues()} className="max-md:hidden" />
          </div>
        </PageHeader>
        <div className="flex min-h-0 flex-1">
          <div className="relative min-w-0 flex-1 overflow-hidden">{body}</div>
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
        </div>
      </div>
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
      {dialog?.kind === "merge" && <MergeDialog key={dialog.node.issue.id} node={dialog.node} onClose={closeDialog} />}
      {dialog?.kind === "next" && releases && (
        <NextReleaseDialog releases={releases} onTakeOut={takeOut} onClose={closeDialog} />
      )}
      {dialog?.kind === "past" && releases && (
        <PastReleasesDialog releases={releases} onTakeOut={takeOut} onClose={closeDialog} />
      )}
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
