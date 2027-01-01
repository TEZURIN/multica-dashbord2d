import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { agentTaskSnapshotOptions } from "@multica/core/agents";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueStatusCategory } from "@multica/core/issues";
import { isIssueStatusEntryParked, useIssueStatuses } from "@multica/core/issue-statuses";
import { useRetryIssueRun, useUpdateIssue } from "@multica/core/issues/mutations";
import { useWorkspacePaths } from "@multica/core/paths";
import { useCurrentMember } from "@multica/core/permissions";
import type { AgentWorkRole, Issue } from "@multica/core/types";
import { hasWorkRole, reviewKey, type WorkReview } from "@multica/core/work-tree";
import { agentListOptions } from "@multica/core/workspace/queries";
import { Button, buttonVariants } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { AppLink } from "../navigation";
import { AgentSelect } from "./create-work";
import { useWorkAgents } from "./use-create-work";
import { useAskAgent, useRefreshRuns } from "./use-repair";
import { ACTIVE_RUN, type SharedNode, type WorkNode } from "./use-work-tree";
import { StopButton, useStateLabel } from "./work-card";

/** The agents in a role the viewer may run, and whether to offer it at all. */
export function useRoleAgents(role: AgentWorkRole) {
  const { data = [] } = useQuery(agentListOptions(useWorkspaceId()));
  const { agents: usable } = useWorkAgents();
  const agents = usable.filter((agent) => hasWorkRole(agent, role));
  const given = data.some((agent) => !agent.archived_at && hasWorkRole(agent, role));
  // With nobody in the role yet the button says where to give it.
  return { agents, offered: agents.length > 0 || (!given && usable.length > 0) };
}

/** Starts an agent of a role on an issue: at once when it is clear which one, and never beside another run. */
function RoleButton({
  role,
  issue,
  label,
  primary = false,
  preferred,
  act,
}: {
  role: AgentWorkRole;
  issue: Issue;
  label: string;
  /** It is what the card needs next. */
  primary?: boolean;
  preferred?: string | null;
  act: (agentId: string) => Promise<unknown>;
}) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const client = useQueryClient();
  const refreshRuns = useRefreshRuns();
  const { agents } = useRoleAgents(role);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const clear = agents.find((agent) => agent.id === preferred) ?? (agents.length === 1 ? agents[0] : undefined);

  const start = async (agentId: string) => {
    setAsking(false);
    setBusy(true);
    try {
      // Somebody may have started it a moment ago; the card then shows that run.
      const runs = await client.fetchQuery({ ...agentTaskSnapshotOptions(wsId), staleTime: 0 });
      if (runs.some((run) => run.issue_id === issue.id && ACTIVE_RUN.has(run.status))) return;
      await act(agentId);
      // The button stays off until the card knows about the run.
      await refreshRuns();
    } catch {
      toast.error(t(($) => $.roles.failed));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span data-work-control="" className="relative z-1 flex shrink-0">
      <Button
        size="xs"
        variant={primary ? "default" : "outline"}
        disabled={busy}
        aria-label={`${label}: ${issue.title}`}
        onClick={() => (clear ? void start(clear.id) : setAsking(true))}
      >
        {label}
      </Button>
      {asking && <RoleDialog role={role} agents={agents} issue={issue} label={label} onPick={(id) => void start(id)} onClose={() => setAsking(false)} />}
    </span>
  );
}

/** Which of several agents, or where to give the role when there is none. */
function RoleDialog({
  role,
  agents,
  issue,
  label,
  onPick,
  onClose,
}: {
  role: AgentWorkRole;
  agents: readonly { id: string; name: string }[];
  issue: Issue;
  label: string;
  onPick: (agentId: string) => void;
  onClose: () => void;
}) {
  const { t } = useT("work");
  const p = useWorkspacePaths();
  const [picked, setPicked] = useState<string | null>(agents[0]?.id ?? null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{picked ? label : t(($) => $.roles.none_title[role])}</DialogTitle>
          <DialogDescription>{picked ? `${issue.identifier} · ${issue.title}` : t(($) => $.roles.none_about)}</DialogDescription>
        </DialogHeader>
        {picked && <AgentSelect agents={agents} agentId={picked} onChange={setPicked} required />}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t(($) => $.create.cancel)}
          </Button>
          {picked ? (
            <Button onClick={() => onPick(picked)}>{label}</Button>
          ) : (
            <AppLink href={p.agents()} className={buttonVariants()}>
              {t(($) => $.roles.open_agents)}
            </AppLink>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Hands a task nobody has begun to a developer, or says what it waits for. */
export function StartWork({ node }: { node: WorkNode }) {
  const { t } = useT("work");
  const wsId = useWorkspaceId();
  const { issue, state } = node;
  const { userId } = useCurrentMember(wsId);
  const { statuses } = useIssueStatuses(wsId);
  const { offered } = useRoleAgents("developer");
  const { mutateAsync: update } = useUpdateIssue();
  const { mutateAsync: run } = useRetryIssueRun(issue.id);
  const begun =
    (state.kind !== "not_started" && state.kind !== "no_agent") ||
    issueStatusCategory(issue) !== "unstarted" ||
    node.pullRequests.length > 0;
  // Work that a colleague or a squad holds is not taken from them.
  const free = !issue.assignee_id || issue.assignee_type === "agent" || issue.assignee_id === userId;
  if (begun || !free || !offered) return null;

  const blockers = (issue.blocked_by ?? []).filter((blocker) => !blocker.closed);
  if (blockers.length > 0) {
    const names = blockers.map((blocker) => blocker.identifier).join(", ");
    const text = t(($) => $.roles.waits_for, { names });
    return (
      <span title={text} className="max-w-32 truncate text-label leading-6 text-muted-foreground">
        {text}
      </span>
    );
  }
  const assignee = issue.assignee_type === "agent" ? issue.assignee_id : null;
  const parked = isIssueStatusEntryParked(issue.status, statuses.find((status) => status.key === issue.status));
  return (
    <RoleButton
      role="developer"
      primary
      issue={issue}
      label={t(($) => $.roles.start)}
      preferred={assignee}
      act={(agentId) =>
        // Assigning it, or taking it out of the backlog, is what starts an agent.
        agentId === assignee && !parked
          ? run(undefined)
          : update({
              id: issue.id,
              ...(parked ? { status: "todo" } : {}),
              ...(agentId === assignee ? {} : { assignee_type: "agent" as const, assignee_id: agentId }),
            })
      }
    />
  );
}

/** What the last review said, and a way to ask for one. */
export function ReviewLine({
  issue,
  pullRequests,
  review,
  busy,
  className,
}: {
  /** The task it is asked for and kept in. */
  issue: Issue;
  pullRequests: readonly { id: string; html_url: string }[];
  review: WorkReview | null;
  /** An agent is at work there, so another would be in its way. */
  busy: boolean;
  className?: string;
}) {
  const { t } = useT("work");
  const { offered } = useRoleAgents("reviewer");
  const { ask } = useAskAgent(issue);
  const text =
    review?.kind === "merge"
      ? t(($) => $.roles.can_merge)
      : review?.kind === "fix"
        ? t(($) => $.roles.fix_first, { count: review.findings })
        : review?.kind === "unchecked"
          ? t(($) => $.roles.unchecked)
          : review?.kind === "outdated" && t(($) => $.roles.outdated);
  const open = review?.kind === "none" || review?.kind === "outdated" || review?.kind === "unchecked";
  const list = pullRequests.map(({ id, html_url: url }) => `- ${url} (\`${reviewKey(id)}\`)`).join("\n");
  return (
    <div data-work-review={review?.kind} className={cn("flex h-6 min-w-0 items-center gap-1.5 text-label", className)}>
      {text && (
        <span
          title={text}
          className={cn(
            "truncate",
            review?.kind === "merge" ? "text-success" : review?.kind === "fix" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {text}
        </span>
      )}
      {open && !busy && offered && (
        <RoleButton
          role="reviewer"
          primary={review?.kind !== "none"}
          issue={issue}
          label={t(($) => $.roles.review)}
          act={(agentId) => ask(agentId, t(($) => $.roles.request, { list }))}
        />
      )}
    </div>
  );
}

/** Whether a card has the line about its review: its open pull requests move on by themselves. */
export const isReviewed = (node: WorkNode) =>
  !node.finished && !node.proposed && !node.shared && node.pullRequests.some((pr) => pr.state !== "merged" && pr.state !== "closed");

export const isSharedReviewed = (node: SharedNode) => node.state.kind !== "merged" && !node.inside && node.holder !== null;

/** An agent runs on the task, or is about to. */
export const isBusy = ({ state }: Pick<WorkNode, "state">) => state.kind === "working" || state.kind === "queued" || state.kind === "held";

/** The review of a shared pull request. It is done in one of the tasks inside, so that reviewer's run shows here too. */
export function SharedReview({ node, className }: { node: SharedNode; className?: string }) {
  const label = useStateLabel();
  const { data: agents = [] } = useQuery(agentListOptions(useWorkspaceId()));
  const { holder, shared, review } = node;
  if (!holder || !isSharedReviewed(node)) return null;
  const { kind, run } = holder.state;
  const busy = isBusy(holder);
  const reviewer = agents.find((agent) => agent.id === run?.agent_id && hasWorkRole(agent, "reviewer"));
  if (busy && run && reviewer) {
    return (
      <div data-work-review="" className={cn("flex h-6 min-w-0 items-center gap-1.5 text-label", className)}>
        <span className="truncate">{`${reviewer.name}: ${label(kind)}`}</span>
        <span data-work-control="" className="relative z-1 flex shrink-0">
          <StopButton run={run} />
        </span>
      </div>
    );
  }
  return <ReviewLine issue={holder.issue} pullRequests={[shared.pull_request]} review={review} busy={busy} className={className} />;
}
