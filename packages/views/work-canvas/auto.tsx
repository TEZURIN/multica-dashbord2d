import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { useCurrentMember } from "@multica/core/permissions";
import type { WorkAuto } from "@multica/core/types";
import { useSetWorkAuto, useStopWorkAuto, workAutoOptions } from "@multica/core/work-tree";
import { Button, buttonVariants } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { FastForward } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { AppLink } from "../navigation";
import { AgentSelect } from "./create-work";
import { useRoleAgents } from "./role-actions";
import type { WorkNode } from "./use-work-tree";

/** Agents take the next step of this task, so a person's buttons for it would only be in the way. */
export const isAutoGoing = ({ auto }: Pick<WorkNode, "auto">) => auto !== null && auto.step !== "person";

const STEPS = ["develop", "review", "fix", "queue", "parts", "blocked", "checks", "tests", "ready", "done"] as const;
const REASONS = [
  "question",
  "held",
  "not_started",
  "failed",
  "stopped",
  "no_pull_request",
  "shared",
  "draft",
  "rounds",
  "runs",
  "unchecked",
  "no_result",
  "not_fixed",
  "no_agent",
  "parts_done",
] as const;

/** Read by the tree already; this only looks at it. Undefined on a server that cannot do it. */
const useAuto = () => useQuery({ ...workAutoOptions(useWorkspaceId()), enabled: false }).data ?? undefined;

const isManager = (role: string | null | undefined) => role === "owner" || role === "admin";

/** What happens next, in one line. */
function useNextStep() {
  const { t } = useT("work");
  const limits = useAuto();
  return ({ auto, issue }: WorkNode): string => {
    if (!auto) return "";
    if (auto.step === "person") {
      const reason = REASONS.find((known) => known === auto.reason);
      return reason ? t(($) => $.auto.needs, { reason: t(($) => $.auto.reason[reason]) }) : t(($) => $.auto.needs_any);
    }
    const step = STEPS.find((known) => known === auto.step);
    switch (step) {
      case undefined:
        return t(($) => $.auto.starting);
      case "fix":
        return t(($) => $.auto.step.fix, { round: Math.max(1, auto.fix_rounds), rounds: limits?.fix_limit || auto.fix_rounds });
      case "blocked": {
        const names = (issue.blocked_by ?? []).filter((blocker) => !blocker.closed).map((blocker) => blocker.identifier);
        return names.length > 0 ? t(($) => $.auto.waits_merge, { names: names.join(", ") }) : t(($) => $.auto.step.blocked);
      }
      case "ready":
        return auto.reason === "no_checks" ? t(($) => $.auto.ready_no_checks) : t(($) => $.auto.step.ready);
      default:
        return t(($) => $.auto.step[step]);
    }
  };
}

/** The switch in the heading of a card, lit while the task goes on without a person. */
export function AutoSign({ node }: { node: WorkNode }) {
  const { t } = useT("work");
  const { role } = useCurrentMember(useWorkspaceId());
  const supported = useAuto() !== undefined;
  const nextStep = useNextStep();
  const [open, setOpen] = useState(false);
  const { issue, auto } = node;
  if (!auto && (!supported || !isManager(role) || node.finished || node.proposed)) return null;
  return (
    <span data-work-control="" data-work-auto={auto ? auto.step : undefined} className="relative z-1 flex shrink-0">
      <Button
        size="icon-xs"
        variant="ghost"
        title={auto ? `${t(($) => $.auto.title)}: ${nextStep(node)}` : t(($) => $.auto.title)}
        aria-label={`${t(($) => $.auto.title)}: ${issue.title}`}
        aria-pressed={auto !== null}
        className={cn(auto && "bg-brand/15 text-brand hover:text-brand")}
        onClick={() => setOpen(true)}
      >
        <FastForward />
      </Button>
      {open && <AutoDialog node={node} onClose={() => setOpen(false)} />}
    </span>
  );
}

/** What happens next, on the card. Opens the same dialog as the switch. */
export function AutoLine({ node }: { node: WorkNode }) {
  const text = useNextStep()(node);
  const [open, setOpen] = useState(false);
  const step = node.auto?.step;
  return (
    <span data-work-control="" className="relative z-1 flex h-6 min-w-0 items-center">
      <button
        type="button"
        title={text}
        onClick={() => setOpen(true)}
        className={cn(
          "min-w-0 cursor-pointer truncate rounded-sm text-left text-label outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
          step === "person" ? "text-warning" : step === "ready" ? "text-success" : "text-muted-foreground",
        )}
      >
        {text}
      </button>
      {open && <AutoDialog node={node} onClose={() => setOpen(false)} />}
    </span>
  );
}

function AutoDialog({ node, onClose }: { node: WorkNode; onClose: () => void }) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const p = useWorkspacePaths();
  const { userId, role } = useCurrentMember(wsId);
  const limits = useAuto();
  const nextStep = useNextStep();
  const { agents: developers } = useRoleAgents("developer");
  const { agents: reviewers } = useRoleAgents("reviewer");
  const { mutateAsync, isPending } = useSetWorkAuto(wsId);
  const { issue, auto } = node;
  const usable = (list: readonly { id: string }[], id: string | null | undefined) => list.find((agent) => agent.id === id)?.id;
  const [developer, setDeveloper] = useState<string | null>(null);
  const [reviewer, setReviewer] = useState<string | null>(null);
  const developerId = developer ?? usable(developers, auto?.developer_id) ?? usable(developers, issue.assignee_id) ?? developers[0]?.id ?? null;
  const reviewerId = reviewer ?? usable(reviewers, auto?.reviewer_id) ?? reviewers[0]?.id ?? null;
  const ready = developerId !== null && reviewerId !== null;
  const manages = isManager(role);
  const starts = !auto || auto.step === "person";

  const set = (on: boolean) =>
    mutateAsync({ issueId: issue.id, on: on && ready ? { developer_id: developerId, reviewer_id: reviewerId } : null }).then(onClose, () => {
      toast.error(t(($) => $.auto.failed));
    });

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.auto.title)}</DialogTitle>
          <DialogDescription>{`${issue.identifier} · ${issue.title}`}</DialogDescription>
        </DialogHeader>
        {auto && (
          <div className="flex flex-col gap-1">
            <p className={cn("font-medium", auto.step === "person" && "text-warning")}>{nextStep(node)}</p>
            {limits && auto.step !== "parts" && (
              <p className="text-muted-foreground tabular-nums">
                {t(($) => $.auto.counts, { runs: auto.runs, limit: limits.run_limit, rounds: auto.fix_rounds, fixes: limits.fix_limit })}
              </p>
            )}
            {auto.root_issue_id !== issue.id && <p className="text-muted-foreground">{t(($) => $.auto.follows)}</p>}
          </div>
        )}
        {starts && limits && (
          <p className="text-muted-foreground">
            {t(($) => $.auto.about, { rounds: limits.fix_limit, runs: limits.run_limit, tasks: limits.tasks_at_once })}
          </p>
        )}
        {starts &&
          manages &&
          (ready ? (
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
              <span>{t(($) => $.auto.developer)}</span>
              <AgentSelect agents={developers} agentId={developerId} onChange={setDeveloper} required />
              <span>{t(($) => $.auto.reviewer)}</span>
              <AgentSelect agents={reviewers} agentId={reviewerId} onChange={setReviewer} required />
            </div>
          ) : (
            <p>{t(($) => $.auto.missing)}</p>
          ))}
        {auto && <p className="text-muted-foreground">{t(($) => $.auto.off_note)}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          {auto && (manages || auto.enabled_by === userId) && (
            <Button variant={starts ? "outline" : "default"} disabled={isPending} onClick={() => void set(false)}>
              {t(($) => $.auto.turn_off)}
            </Button>
          )}
          {starts &&
            manages &&
            (ready ? (
              <Button disabled={isPending} onClick={() => void set(true)}>
                {auto ? t(($) => $.auto.again) : t(($) => $.auto.turn_on)}
              </Button>
            ) : (
              <AppLink href={p.agents()} className={buttonVariants()}>
                {t(($) => $.roles.open_agents)}
              </AppLink>
            ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The sign on the tree that work goes on without a person, and the one button that ends all of it. */
export function AutoBar({ auto }: { auto: WorkAuto }) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const { userId, role } = useCurrentMember(wsId);
  const { mutateAsync, isPending } = useStopWorkAuto(wsId);
  if (auto.issues.length === 0) return null;
  const count = auto.issues.filter((one) => one.step !== "parts").length;
  return (
    <div
      role="status"
      data-work-auto-bar=""
      className="pointer-events-auto flex items-center gap-2 rounded-md border bg-popover py-1 pr-1 pl-3 text-label text-popover-foreground"
    >
      <FastForward aria-hidden className="size-4 shrink-0 text-brand" />
      <span className="tabular-nums">{t(($) => $.auto.bar, { count })}</span>
      {(isManager(role) || auto.issues.some((one) => one.enabled_by === userId)) && (
        <Button
          size="xs"
          variant="destructive"
          disabled={isPending}
          onClick={() => {
            mutateAsync().then(
              () => toast.success(t(($) => $.auto.stopped)),
              () => toast.error(t(($) => $.auto.stop_failed)),
            );
          }}
        >
          {t(($) => $.auto.stop)}
        </Button>
      )}
    </div>
  );
}
