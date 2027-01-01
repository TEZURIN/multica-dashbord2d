import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { useCurrentMember } from "@multica/core/permissions";
import { projectListOptions } from "@multica/core/projects/queries";
import type { WorkAuto } from "@multica/core/types";
import { useSetWorkAuto, useSetWorkAutoMerges, useStopWorkAuto, workAutoOptions } from "@multica/core/work-tree";
import { Button, buttonVariants } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Switch } from "@multica/ui/components/ui/switch";
import { FastForward } from "@multica/ui/icons";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { AppLink } from "../navigation";
import { AgentSelect } from "./create-work";
import { useRoleAgents } from "./role-actions";
import type { WorkNode } from "./use-work-tree";

/** Agents take the next step of this task, so a person's buttons for it would only be in the way. */
export const isAutoGoing = ({ auto }: Pick<WorkNode, "auto">) => auto !== null && auto.step !== "person";

const STEPS = ["develop", "review", "fix", "queue", "parts", "blocked", "checks", "tests", "ready", "merge", "done"] as const;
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

/** Why it did not merge by itself, in the words a card has room for. */
const UNMERGED: Record<string, "github" | "access" | "rules" | "behind" | "conflict" | "changes" | "several"> = {
  app_missing: "github",
  github_off: "github",
  app_permission: "github",
  provider_unsupported: "github",
  connect_github: "access",
  no_repo_access: "access",
  rules: "rules",
  behind: "behind",
  conflict: "conflict",
  changes_requested: "changes",
  several: "several",
};

/** Read by the tree already; this only looks at it. Undefined on a server that cannot do it. */
const useAuto = () => useQuery({ ...workAutoOptions(useWorkspaceId()), enabled: false }).data ?? undefined;

const isManager = (role: string | null | undefined) => role === "owner" || role === "admin";

/** The switch of an issue's project, and whether it brings the issue in once a person starts it. */
function useProjectSwitch({ issue, auto }: WorkNode) {
  const on = useAuto()?.projects?.find((one) => one.project_id === issue.project_id);
  return { on, joins: on !== undefined && auto === null && !on.out_issue_ids.includes(issue.id) };
}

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
        if (!auto.reason) return t(($) => $.auto.step.ready);
        if (auto.reason === "no_checks") return t(($) => $.auto.ready_no_checks);
        return t(($) => $.auto.unmerged.line, { reason: t(($) => $.auto.unmerged[UNMERGED[auto.reason] ?? "other"]) });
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
  const { joins } = useProjectSwitch(node);
  const [open, setOpen] = useState(false);
  const { issue, auto } = node;
  const says = auto ? nextStep(node) : joins ? t(($) => $.auto.project.joins) : null;
  if (!auto && (!supported || !isManager(role) || node.finished || node.proposed)) return null;
  return (
    <span data-work-control="" data-work-auto={auto ? auto.step : undefined} className="relative z-1 flex shrink-0">
      <Button
        size="icon-xs"
        variant="ghost"
        title={says ? `${t(($) => $.auto.title)}: ${says}` : t(($) => $.auto.title)}
        aria-label={`${t(($) => $.auto.title)}: ${issue.title}`}
        aria-pressed={auto !== null || joins}
        className={cn(auto && "bg-brand/15", (auto || joins) && "text-brand hover:text-brand")}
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
  const unmerged = step === "ready" && !["", "no_checks"].includes(node.auto?.reason ?? "");
  return (
    <span data-work-control="" className="relative z-1 flex h-6 min-w-0 items-center">
      <button
        type="button"
        title={text}
        onClick={() => setOpen(true)}
        className={cn(
          "min-w-0 cursor-pointer truncate rounded-sm text-left text-label outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
          step === "person" || unmerged ? "text-warning" : step === "ready" ? "text-success" : "text-muted-foreground",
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
  const { on: projectOn, joins } = useProjectSwitch(node);
  const { data: projects = [] } = useQuery({ ...projectListOptions(wsId), enabled: !!issue.project_id });
  const project = projects.find((one) => one.id === issue.project_id);
  const [whole, setWhole] = useState(false);
  const [merges, setMerges] = useState<Merges>({ merges: false, merges_without_checks: false });
  const developerId = developer ?? usable(developers, auto?.developer_id) ?? usable(developers, issue.assignee_id) ?? developers[0]?.id ?? null;
  const reviewerId = reviewer ?? usable(reviewers, auto?.reviewer_id) ?? reviewers[0]?.id ?? null;
  const ready = developerId !== null && reviewerId !== null;
  const manages = isManager(role);
  const starts = !joins && (!auto || auto.step === "person");

  const chosen = auto ?? merges;
  const wanted = chosen.merges ? { merges: true, merges_without_checks: chosen.merges_without_checks } : {};
  const set = (on: boolean, ofProject = false) =>
    mutateAsync({ id: ofProject && project ? project.id : issue.id, whole: ofProject, on: on && ready ? { developer_id: developerId, reviewer_id: reviewerId, ...wanted } : null }).then(onClose, () => {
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
        {projectOn && project && (
          <div className="flex flex-col items-start gap-2">
            <p>
              {t(($) => $.auto.project.on, { project: project.title })}{" "}
              <span className="text-muted-foreground">
                {joins ? t(($) => $.auto.project.joins) : !auto && t(($) => $.auto.project.out)}
              </span>
            </p>
            {(manages || projectOn.enabled_by === userId) && (
              <Button size="sm" variant="outline" disabled={isPending} onClick={() => void set(false, true)}>
                {t(($) => $.auto.project.turn_off)}
              </Button>
            )}
            {manages && <MergeSwitches value={projectOn} id={project.id} whole />}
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
            <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
              {!auto && !projectOn && limits?.projects && project && !project.archived_at && (
                <>
                  <span>{t(($) => $.auto.project.scope)}</span>
                  <ScopeSelect project={project.title} whole={whole} onChange={setWhole} />
                </>
              )}
              <span>{t(($) => $.auto.developer)}</span>
              <AgentSelect agents={developers} agentId={developerId} onChange={setDeveloper} required />
              <span>{t(($) => $.auto.reviewer)}</span>
              <AgentSelect agents={reviewers} agentId={reviewerId} onChange={setReviewer} required />
            </div>
          ) : (
            <p>{t(($) => $.auto.missing)}</p>
          ))}
        {manages && (auto ? <MergeSwitches value={auto} id={issue.id} /> : starts && ready && <MergeSwitches value={merges} onChange={setMerges} />)}
        {whole && <p>{t(($) => $.auto.project.joins)}</p>}
        {(auto || projectOn) && <p className="text-muted-foreground">{t(($) => $.auto.off_note)}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={isPending} onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          {joins && manages && (
            <Button variant="outline" disabled={isPending} onClick={() => void set(false)}>
              {t(($) => $.auto.project.keep_out)}
            </Button>
          )}
          {auto && (manages || auto.enabled_by === userId) && (
            <Button variant={starts ? "outline" : "default"} disabled={isPending} onClick={() => void set(false)}>
              {t(($) => $.auto.turn_off)}
            </Button>
          )}
          {starts &&
            manages &&
            (ready ? (
              <Button disabled={isPending} onClick={() => void set(true, whole)}>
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

type Merges = { merges: boolean; merges_without_checks: boolean };

/** Merging by itself: chosen before it is turned on, or changed at once for what is on already (`id`). */
function MergeSwitches({ value, id, whole = false, onChange }: { value: Merges; id?: string; whole?: boolean; onChange?: (next: Merges) => void }) {
  const { t } = useT("work");
  const merging = useAuto()?.merging;
  const { mutateAsync, isPending } = useSetWorkAutoMerges(useWorkspaceId());
  if (!merging) return null;
  const change = (next: Merges) => {
    onChange?.(next);
    if (id) mutateAsync({ id, whole, ...next }).catch(() => toast.error(t(($) => $.auto.failed)));
  };
  const possible = merging === "ready";
  return (
    <div className="flex w-full flex-col gap-2">
      <label className="flex items-center justify-between gap-3">
        {t(($) => $.auto.merges.title)}
        <Switch
          checked={value.merges}
          disabled={isPending || (!possible && !value.merges)}
          onCheckedChange={(merges) => change({ merges, merges_without_checks: false })}
        />
      </label>
      <p className="text-muted-foreground">{possible ? t(($) => $.auto.merges.about) : t(($) => $.auto.merges.no_github)}</p>
      {value.merges && (
        <label className="flex items-center justify-between gap-3">
          {t(($) => $.auto.merges.without_checks)}
          <Switch
            checked={value.merges_without_checks}
            disabled={isPending}
            onCheckedChange={(merges_without_checks) => change({ merges: true, merges_without_checks })}
          />
        </label>
      )}
    </div>
  );
}

function ScopeSelect({ project, whole, onChange }: { project: string; whole: boolean; onChange: (whole: boolean) => void }) {
  const { t } = useT("work");
  const items = [
    { value: "issue", label: t(($) => $.auto.project.only_issue) },
    { value: "project", label: t(($) => $.auto.project.whole, { project }) },
  ];
  return (
    <Select items={items} value={whole ? "project" : "issue"} onValueChange={(value) => onChange(value === "project")}>
      <SelectTrigger size="sm" aria-label={t(($) => $.auto.project.scope)} className="w-full min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The sign on the tree that work goes on without a person, and the one button that ends all of it. */
export function AutoBar({ auto }: { auto: WorkAuto }) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const { userId, role } = useCurrentMember(wsId);
  const { mutateAsync, isPending } = useStopWorkAuto(wsId);
  const on = auto.projects ?? [];
  const { data: projects = [] } = useQuery({ ...projectListOptions(wsId), enabled: on.length > 0 });
  if (auto.issues.length + on.length === 0) return null;
  const names = on.flatMap((one) => projects.find((project) => project.id === one.project_id)?.title ?? []).join(", ");
  const count = auto.issues.filter((one) => one.step !== "parts").length;
  return (
    <div
      role="status"
      data-work-auto-bar=""
      className="pointer-events-auto flex items-center gap-2 rounded-md border bg-popover py-1 pr-1 pl-3 text-label text-popover-foreground"
    >
      <FastForward aria-hidden className="size-4 shrink-0 text-brand" />
      <span className="shrink-0 tabular-nums">{count > 0 || !names ? t(($) => $.auto.bar, { count }) : t(($) => $.auto.title)}</span>
      {names && (
        <span title={names} className="max-w-48 min-w-0 truncate text-muted-foreground">
          {t(($) => $.auto.project.bar, { names })}
        </span>
      )}
      {(isManager(role) || [...auto.issues, ...on].some((one) => one.enabled_by === userId)) && (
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
