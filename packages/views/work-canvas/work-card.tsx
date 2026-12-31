import { memo, useEffect, useState, type CSSProperties } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { agentTaskSnapshotKeys } from "@multica/core/agents";
import { isTaskMessageTaskId, useTaskMessages } from "@multica/core/chat/queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCancelIssueRun, useRetryIssueRun } from "@multica/core/issues/mutations";
import type { AgentTask } from "@multica/core/types";
import type { WorkCardStateKind, WorkCardTone } from "@multica/core/work-tree";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Minus, Play, Plus, Square } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { redactSecrets } from "../common/task-transcript";
import { traceEventSummary } from "../common/task-transcript/trace-event-presenter";
import { useT } from "../i18n";
import { descriptionPreview } from "../issues/components/description-preview";
import { formatCompactClock } from "../issues/components/issue-agent-header-chip";
import { TerminateTaskConfirmDialog } from "../issues/components/terminate-task-confirm-dialog";
import type { TreeStage } from "./tree-stage";
import type { WorkNode } from "./use-work-tree";

/** Hues that cannot be taken for the red of a failure or the amber of a question. */
const LINE_HUES = [255, 145, 305, 195, 345, 115] as const;

/** One hue per task, as light and as strong as the brand colour, so it follows the theme. */
export const lineColor = (number: number) => `oklch(from var(--brand) l c ${LINE_HUES[number % LINE_HUES.length]})`;

const TONE_COLOR: Record<WorkCardTone, string> = {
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

/** Runs on the tree come from the workspace snapshot, which the run mutations leave to realtime. */
function useRefreshRuns() {
  const client = useQueryClient();
  const wsId = useWorkspaceId();
  return () => void client.invalidateQueries({ queryKey: agentTaskSnapshotKeys.list(wsId) });
}

function StopButton({ run }: { run: AgentTask }) {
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

function LastMessage({ node }: { node: WorkNode }) {
  const { t } = useT("work");
  const { getActorName } = useActorName();
  if (!node.last) return node.read ? t(($) => $.card.no_messages) : null;
  const { actor_type: type, actor_id: id, actor_name: name, content } = node.last;
  return `${name ?? getActorName(type, id)}: ${descriptionPreview(content ?? "")}`;
}

export interface WorkCardProps {
  node: WorkNode;
  stage: TreeStage;
  /** Too small to read: only the title and the status, larger. */
  far: boolean;
  closeUp: boolean;
  folded: boolean;
  hidden: boolean;
  subTasks: number;
  /** Cards of the branch that wait for the viewer, this one included. */
  waiting: number;
  selected: boolean;
  onFold: (id: string, folded: boolean) => void;
  onFocus: (id: string) => void;
}

export const WorkCard = memo(function WorkCard({
  node,
  stage,
  far,
  closeUp,
  folded,
  hidden,
  subTasks,
  waiting,
  selected,
  onFold,
  onFocus,
}: WorkCardProps) {
  const { t } = useT("work");
  const label = useStateLabel();
  const { issue, state } = node;
  const collapsed = folded && subTasks > 0;
  const attention = node.waits || (collapsed && waiting > 0);
  const tone = collapsed && waiting > 0 && !node.waits ? "ask" : state.tone;
  const canStop = !!state.run && (state.kind === "working" || state.kind === "queued" || state.kind === "held");
  const canResume = !!state.run && (state.kind === "stopped" || state.kind === "run_failed");

  return (
    <div
      ref={stage.ref("card", issue.id)}
      data-work-card={issue.id}
      data-state={state.kind}
      inert={hidden}
      style={{ "--work-line": lineColor(issue.number), "--work-tone": TONE_COLOR[tone] } as CSSProperties}
      className={cn(
        "group/card absolute top-0 left-0 flex w-60 cursor-pointer flex-col gap-1 rounded-lg border border-foreground/20 bg-card px-3 pt-2 text-card-foreground select-none hover:border-(--work-line)",
        far && "justify-center gap-2 pt-0",
        attention && "border-(--work-tone) ring-4 ring-(--work-tone)/20",
        selected && "outline-2 outline-offset-4 outline-foreground",
      )}
    >
      {!far && (
        <div className="flex h-6 shrink-0 items-center gap-1 text-caption text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{issue.identifier}</span>
          {!collapsed && <CardActors node={node} />}
          {subTasks > 0 && (
            <Button
              size="icon-xs"
              variant="ghost"
              data-work-control=""
              aria-expanded={!collapsed}
              aria-label={collapsed ? t(($) => $.card.unfold) : t(($) => $.card.fold)}
              onClick={() => onFold(issue.id, !collapsed)}
            >
              {collapsed ? <Plus /> : <Minus />}
            </Button>
          )}
        </div>
      )}
      <button
        type="button"
        data-work-open=""
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) onFocus(issue.id);
        }}
        className={cn(
          "shrink-0 text-left font-medium outline-none focus-visible:underline",
          far ? "line-clamp-2 text-display-sm" : "truncate text-body",
          far && (collapsed || node.finished) && "line-clamp-1 text-title-lg",
        )}
      >
        {issue.title}
      </button>
      <div className={cn("flex min-w-0 items-center gap-1.5 text-label", far && "gap-2 text-title")}>
        <span aria-hidden className={cn("shrink-0 rounded-full bg-(--work-tone)", far ? "size-4" : "size-2")} />
        {collapsed ? (
          <span className="truncate">
            {waiting > 0
              ? t(($) => $.card.waiting_inside, { waiting, total: subTasks + 1 })
              : t(($) => $.card.sub_tasks, { count: subTasks })}
          </span>
        ) : state.kind === "working" && state.run ? (
          <RunActivity run={state.run} closeUp={closeUp} />
        ) : (
          <span className="truncate">{label(state.kind)}</span>
        )}
      </div>
      {!far && !collapsed && (
        <>
          <div className="truncate text-label text-muted-foreground">
            <LastMessage node={node} />
          </div>
          {(canStop || canResume) && (
            <div data-work-control="" className="mt-auto flex gap-1.5 pb-2">
              {canStop && <StopButton run={state.run!} />}
              {canResume && <ResumeButton run={state.run!} />}
            </div>
          )}
        </>
      )}
      {!node.finished && (
        <button
          type="button"
          data-work-port=""
          title={t(($) => $.card.pull)}
          aria-label={t(($) => $.card.pull_for, { task: issue.title })}
          className="group/port absolute -bottom-4 left-1/2 grid size-8 -translate-x-1/2 cursor-crosshair touch-none place-items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className="size-3.5 rounded-full border-2 border-card bg-(--work-line) ring-1 ring-(--work-line) transition-transform duration-150 ease-ui-out group-hover/port:scale-130 motion-reduce:transition-none"
          />
        </button>
      )}
    </div>
  );
});

/** Who holds the task, then any other agent running on it. */
function CardActors({ node }: { node: WorkNode }) {
  const { issue } = node;
  const others = node.agentIds.filter((id) => id !== issue.assignee_id);
  return (
    <>
      {issue.assignee_type && issue.assignee_id && (
        <ActorAvatar actorType={issue.assignee_type} actorId={issue.assignee_id} size="sm" profileLink={false} />
      )}
      {others.slice(0, 2).map((id) => (
        <ActorAvatar key={id} actorType="agent" actorId={id} size="sm" profileLink={false} />
      ))}
    </>
  );
}
