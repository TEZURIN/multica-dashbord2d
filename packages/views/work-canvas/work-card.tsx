import { memo, useEffect, useState, type CSSProperties } from "react";
import { toast } from "sonner";
import { isTaskMessageTaskId, useTaskMessages } from "@multica/core/chat/queries";
import { useCancelIssueRun, useRetryIssueRun } from "@multica/core/issues/mutations";
import type { AgentTask } from "@multica/core/types";
import type { WorkCardStateKind, WorkCardTone } from "@multica/core/work-tree";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { FastForward, Play, Square } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { redactSecrets } from "../common/task-transcript";
import { traceEventSummary } from "../common/task-transcript/trace-event-presenter";
import { useT } from "../i18n";
import { descriptionPreview } from "../issues/components/description-preview";
import { formatCompactClock } from "../issues/components/issue-agent-header-chip";
import { TerminateTaskConfirmDialog } from "../issues/components/terminate-task-confirm-dialog";
import type { TreeStage } from "./tree-stage";
import { useRefreshRuns, useRepair } from "./use-repair";
import { AutoLine, AutoSign, isAutoGoing } from "./auto";
import { ReviewLine, StartWork, isBusy, isReviewed } from "./role-actions";
import { RunResult } from "./run-result";
import { openPullRequests, type WorkNode } from "./use-work-tree";

/** Hues that cannot be taken for the red of a failure or the amber of a question. */
const LINE_HUES = [255, 145, 305, 195, 345, 115] as const;

/** One hue per task, as light and as strong as the brand colour, so it follows the theme. */
export const lineColor = (number: number) => `oklch(from var(--brand) l c ${LINE_HUES[number % LINE_HUES.length]})`;

/** The same colour for the same person or agent on every card. */
const actorColor = (id: string) => {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return `oklch(from var(--brand) l c ${(hash % 12) * 30 + 15})`;
};

export const TONE_COLOR: Record<WorkCardTone, string> = {
  line: "var(--work-line)",
  ask: "var(--warning)",
  bad: "var(--destructive)",
  ok: "var(--success)",
  muted: "var(--muted-foreground)",
};

export function useStateLabel(): (kind: WorkCardStateKind) => string {
  const { t } = useT("work");
  return (kind) => t(($) => $.state[kind]);
}

function useClock(from: string | null | undefined): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return formatCompactClock(from, now);
}

/** "Working" plus the agent's latest step, once the card is close enough to read. */
function RunActivity({ run, closeUp }: { run: AgentTask; closeUp: boolean }) {
  const { t } = useT("work");
  const { data: messages } = useTaskMessages(run, true, closeUp && isTaskMessageTaskId(run.id));
  const clock = useClock(run.started_at);
  let step = "";
  for (let i = (messages?.length ?? 0) - 1; i >= 0 && !step; i--) {
    const message = messages![i]!;
    // Redact the whole text before it is clipped, so half a secret cannot show.
    step = traceEventSummary({
      type: message.type,
      tool: message.tool,
      input: message.input,
      content: message.content && redactSecrets(message.content),
      output: message.output && redactSecrets(message.output),
    });
    step = redactSecrets(step);
  }
  return (
    <>
      <span className="min-w-0 truncate">{step || t(($) => $.state.working)}</span>
      {clock && <span className="shrink-0 tabular-nums text-muted-foreground">{clock}</span>}
    </>
  );
}

export function StopButton({ run }: { run: AgentTask }) {
  const { t } = useT("work");
  const { t: tIssues } = useT("issues");
  const [confirming, setConfirming] = useState(false);
  const { mutateAsync, isPending } = useCancelIssueRun(run.issue_id);
  const refreshRuns = useRefreshRuns();
  return (
    <>
      <Button size="xs" variant="outline" disabled={isPending} onClick={() => setConfirming(true)}>
        <Square />
        {t(($) => $.card.stop)}
      </Button>
      <TerminateTaskConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        showRunningNote={run.status === "running"}
        description={t(($) => $.card.stop_note)}
        onConfirm={() => {
          setConfirming(false);
          mutateAsync(run.id).then(refreshRuns, () => toast.error(tIssues(($) => $.execution_log.cancel_failed)));
        }}
      />
    </>
  );
}

function ResumeButton({ run }: { run: AgentTask }) {
  const { t } = useT("work");
  const { t: tIssues } = useT("issues");
  const { mutateAsync, isPending } = useRetryIssueRun(run.issue_id);
  const refreshRuns = useRefreshRuns();
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={isPending}
      onClick={() => {
        mutateAsync(run.id).then(refreshRuns, () => toast.error(tIssues(($) => $.execution_log.retry_failed)));
      }}
    >
      <Play />
      {run.status === "failed" ? t(($) => $.card.try_again) : t(($) => $.card.resume)}
    </Button>
  );
}

/** Hands failed checks to the agent; a failed run has its own "Try again". */
function GiveToAgentButton({ node }: { node: WorkNode }) {
  const { t } = useT("work");
  const repair = useRepair(node);
  if (repair?.kind !== "ask") return null;
  return (
    <Button size="xs" variant="destructive" disabled={repair.isPending} onClick={repair.act}>
      {t(($) => $.card.give_to_agent)}
    </Button>
  );
}

/** The "!" in the gap of a broken line. It does what mends the line. */
export function AlertBadge({
  cardId,
  node,
  stage,
  onOpen,
}: {
  /** The card at the end of the line. */
  cardId: string;
  /** What failed: that card, or a part of it. */
  node: WorkNode;
  stage: TreeStage;
  onOpen: (id: string) => void;
}) {
  const repair = useRepair(node);
  if (!repair) return null;
  const label = `${node.issue.identifier}: ${repair.label}`;
  return (
    <button
      ref={stage.ref("alert", cardId)}
      type="button"
      data-work-control=""
      data-work-alert={node.issue.id}
      title={repair.label}
      aria-label={label}
      disabled={repair.isPending}
      onClick={repair.act ?? (() => onOpen(node.issue.id))}
      // eslint-disable-next-line no-restricted-syntax -- a dot on the line of the tree
      className="absolute top-0 left-0 z-2 grid size-6.5 cursor-pointer place-items-center rounded-full bg-destructive text-body font-semibold text-background outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
    >
      !
    </button>
  );
}

function LastMessage({ node }: { node: WorkNode }) {
  const { t } = useT("work");
  const { getActorName } = useActorName();
  if (!node.last) return node.read ? t(($) => $.card.no_messages) : null;
  const { actor_type: type, actor_id: id, actor_name: name, content } = node.last;
  return `${name ?? getActorName(type, id)}: ${descriptionPreview(content ?? "")}`;
}

/** The dot a line is pulled out of. */
export function PullPort({ title, label }: { title: string; label: string }) {
  return (
    <button
      type="button"
      data-work-port=""
      title={title}
      aria-label={label}
      className="group/port absolute -bottom-4 left-1/2 grid size-8 -translate-x-1/2 cursor-crosshair touch-none place-items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span
        aria-hidden
        className="size-3.5 rounded-full border-2 border-card bg-(--work-line) ring-1 ring-(--work-line) transition-transform duration-150 ease-ui-out group-hover/port:scale-130 motion-reduce:transition-none"
      />
    </button>
  );
}

/** What the buttons of a card do. Stable, so a card renders only when it changes. */
export interface CardHandlers {
  onFocus: (id: string) => void;
  onMerge: (id: string) => void;
  /** Undoes merged work, or takes a part out of an open shared pull request. */
  onTakeOut: (id: string) => void;
  onAssemble: (id: string) => void;
  /** Asks an agent to propose sub-issues. */
  onSplit: (id: string) => void;
  /** Accepts or removes a proposed card, or accepts every proposal below one. */
  onDecide: (id: string, accept: boolean) => void;
}

/** GitHub would take it. A person may still decide so against what a review says. */
const CAN_MERGE: ReadonlySet<WorkCardStateKind> = new Set([
  "ready_to_merge",
  "ready_for_review",
  "fix_first",
  "review_outdated",
  "tests_unchecked",
]);

export interface CardActionsProps {
  node: WorkNode;
  handlers: CardHandlers;
  /** Its own pull requests and those of its sub-issues can become one. */
  canAssemble: boolean;
  /** Proposed sub-issues nobody has decided on yet. */
  proposals: number;
  /** A decision on this card is on its way. */
  deciding: boolean;
  /** It is shown as a part of an open shared pull request it can leave. */
  inShared?: boolean;
  /** It has parts of its own, which are what gets started. */
  hasParts?: boolean;
}

/** What a person can do with a task right now. Nothing at all when that is nothing. */
export function CardActions({ node, handlers, canAssemble, proposals, deciding, inShared = false, hasParts = false }: CardActionsProps) {
  const { t } = useT("work");
  const { issue, state } = node;
  const canStop = !!state.run && (state.kind === "working" || state.kind === "queued" || state.kind === "held");
  const canResume = !!state.run && (state.kind === "stopped" || state.kind === "run_failed");
  const canHandOver = (state.kind === "checks_failed" || state.kind === "fix_first") && node.agentIds.length > 0 && !isAutoGoing(node);
  const canMerge = CAN_MERGE.has(state.kind) && !node.shared && openPullRequests(node).length > 0;
  const canTakeOut = inShared || (state.kind === "merged" && node.inNext.length > 0);
  // Three buttons do not fit on a card. What a review found comes before splitting.
  const canSplit = !node.finished && !node.proposed && proposals === 0 && !(canHandOver && canMerge);
  if (node.proposed) {
    return (
      <>
        <Button size="xs" disabled={deciding} onClick={() => handlers.onDecide(issue.id, true)}>
          {t(($) => $.propose.accept)}
        </Button>
        <Button size="xs" variant="outline" disabled={deciding} onClick={() => handlers.onDecide(issue.id, false)}>
          {t(($) => $.propose.remove)}
        </Button>
      </>
    );
  }
  return (
    <>
      {proposals > 0 && (
        <Button size="xs" variant={state.kind === "ready_to_merge" ? "outline" : "default"} disabled={deciding} onClick={() => handlers.onDecide(issue.id, true)}>
          {t(($) => $.propose.accept_all, { count: proposals })}
        </Button>
      )}
      {canHandOver && <GiveToAgentButton node={node} />}
      {!hasParts && proposals === 0 && !isAutoGoing(node) && <StartWork node={node} />}
      {canMerge && (
        <Button size="xs" variant={state.kind === "ready_to_merge" ? "default" : "outline"} onClick={() => handlers.onMerge(issue.id)}>
          {t(($) => $.merge.submit)}
        </Button>
      )}
      {canAssemble && (
        <Button size="xs" variant="outline" onClick={() => handlers.onAssemble(issue.id)}>
          {t(($) => $.shared.assemble)}
        </Button>
      )}
      {canSplit && (
        <Button size="xs" variant="outline" onClick={() => handlers.onSplit(issue.id)}>
          {t(($) => $.shared.split)}
        </Button>
      )}
      {canTakeOut && (
        <Button size="xs" variant="outline" onClick={() => handlers.onTakeOut(issue.id)}>
          {t(($) => $.undo.take_out)}
        </Button>
      )}
      {canStop && <StopButton run={state.run!} />}
      {canResume && <ResumeButton run={state.run!} />}
    </>
  );
}

/** What a task is doing, in one line. */
export function CardState({ node, far, closeUp }: { node: Pick<WorkNode, "state" | "proposed" | "auto">; far: boolean; closeUp: boolean }) {
  const { t } = useT("work");
  const label = useStateLabel();
  const { state, proposed } = node;
  return (
    <div className={cn("flex min-w-0 items-center gap-1.5 text-label", far && "gap-2 text-title")}>
      <span aria-hidden className={cn("shrink-0 rounded-full bg-(--work-tone)", far ? "size-4" : "size-2")} />
      {state.kind === "working" && state.run ? (
        <RunActivity run={state.run} closeUp={closeUp} />
      ) : (
        <span className="truncate">{proposed ? t(($) => $.propose.state) : label(state.kind)}</span>
      )}
      {far && node.auto && <FastForward aria-hidden className="ml-auto size-5 shrink-0 text-muted-foreground" />}
    </div>
  );
}

/** The name of a card: what the keyboard reaches, and what a click on the card means. */
export function CardTitle({
  id,
  title,
  far,
  lines = 2,
  expanded,
  onFocus,
}: {
  id: string;
  title: string;
  far: boolean;
  /** At most this many from afar. */
  lines?: 1 | 2;
  /** Set when a click opens or closes the card in place. */
  expanded?: boolean;
  onFocus: (id: string) => void;
}) {
  return (
    <button
      type="button"
      data-work-open=""
      aria-expanded={expanded}
      onFocus={(event) => {
        if (event.currentTarget.matches(":focus-visible")) onFocus(id);
      }}
      className={cn(
        "shrink-0 text-left font-medium outline-none focus-visible:underline",
        far ? "line-clamp-2 text-display-sm" : "truncate text-body",
        far && lines === 1 && "line-clamp-1 text-title-lg",
      )}
    >
      {title}
    </button>
  );
}

export interface WorkCardProps extends CardActionsProps {
  stage: TreeStage;
  /** Too small to read: only the title and the status, larger. */
  far: boolean;
  closeUp: boolean;
  hidden: boolean;
  /** Its own sub-issues, when it has some but is not opened in place. */
  doneParts?: number;
  allParts?: number;
  selected: boolean;
}

export const WorkCard = memo(function WorkCard({
  stage,
  far,
  closeUp,
  hidden,
  doneParts = 0,
  allParts = 0,
  selected,
  ...actions
}: WorkCardProps) {
  const { t } = useT("work");
  const { node, handlers } = actions;
  const { issue, state } = node;
  const openPRs = openPullRequests(node);

  return (
    <div
      ref={stage.ref("card", issue.id)}
      data-work-card={issue.id}
      data-state={state.kind}
      inert={hidden}
      style={{ "--work-line": lineColor(issue.number), "--work-tone": TONE_COLOR[state.tone] } as CSSProperties}
      className={cn(
        "group/card absolute top-0 left-0 flex w-60 cursor-pointer flex-col gap-1 rounded-lg border border-foreground/20 bg-card px-3 pt-2 text-card-foreground select-none hover:border-(--work-line)",
        far && "justify-center gap-2 pt-0",
        node.proposed && "border-dashed border-muted-foreground",
        node.waits && "border-(--work-tone) ring-4 ring-(--work-tone)/20",
        selected && "outline-2 outline-offset-4 outline-foreground",
      )}
    >
      {!far && (
        <div className="flex h-6 shrink-0 items-center gap-1 text-caption text-muted-foreground">
          <span className="min-w-0 flex-1 truncate tabular-nums">
            {[
              node.added === null ? issue.identifier : `${issue.identifier} · +${node.added}`,
              ...(allParts > 0 ? [t(($) => $.parts.done, { done: doneParts, total: allParts })] : []),
            ].join(" · ")}
          </span>
          <AutoSign node={node} />
          <CardActors node={node} />
        </div>
      )}
      <CardTitle id={issue.id} title={issue.title} far={far} lines={node.finished ? 1 : 2} onFocus={handlers.onFocus} />
      <CardState node={node} far={far} closeUp={closeUp} />
      {openPRs.length > 0 && (
        <RunResult parent={issue} prs={openPRs} far={far}>
          <span className="min-w-0 truncate">
            <LastMessage node={node} />
          </span>
        </RunResult>
      )}
      {!far && (
        <>
          {openPRs.length === 0 && (
            <div className="truncate text-label text-muted-foreground">
              <LastMessage node={node} />
            </div>
          )}
          {isReviewed(node) && (
            <ReviewLine issue={issue} pullRequests={openPRs} review={node.review} busy={isBusy(node) || isAutoGoing(node)} />
          )}
          {node.auto && <AutoLine node={node} />}
          <div data-work-control="" className="relative z-1 mt-auto flex w-fit gap-1.5 pb-2 empty:hidden">
            <CardActions {...actions} hasParts={allParts > 0} />
          </div>
        </>
      )}
      {!node.finished && !node.proposed && <PullPort title={t(($) => $.card.pull)} label={t(($) => $.card.pull_for, { task: issue.title })} />}
    </div>
  );
});

/** Who holds the task, then any other agent running on it. */
export function CardActors({ node }: { node: WorkNode }) {
  const { issue } = node;
  const others = node.agentIds.filter((id) => id !== issue.assignee_id);
  return (
    <>
      {issue.assignee_type && issue.assignee_id && <CardActor type={issue.assignee_type} id={issue.assignee_id} />}
      {others.slice(0, 2).map((id) => (
        <CardActor key={id} type="agent" id={id} />
      ))}
    </>
  );
}

function CardActor({ type, id }: { type: string; id: string }) {
  return (
    <span className="flex shrink-0" style={{ "--work-actor": actorColor(id) } as CSSProperties}>
      <ActorAvatar
        actorType={type}
        actorId={id}
        size="sm"
        profileLink={false}
        className="bg-(--work-actor) text-brand-foreground"
      />
    </span>
  );
}
