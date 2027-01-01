import { useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTaskMessages } from "@multica/core/chat/queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueDetailOptions, issueTasksOptions } from "@multica/core/issues/queries";
import type { AgentTask } from "@multica/core/types";
import { agentSteps, checklistSteps, type WorkStep } from "@multica/core/work-tree";
import { Button } from "@multica/ui/components/ui/button";
import { Check, ChevronDown, ChevronRight } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { redactSecrets } from "../common/task-transcript";
import { useT } from "../i18n";

const NO_RUN = { id: "", completed_at: null } satisfies Pick<AgentTask, "id" | "completed_at">;

/**
 * The steps of a task: the list its agent keeps, else the checklist in its
 * description. Empty when there is neither.
 */
function useSteps(issueId: string): WorkStep[] {
  const wsId = useWorkspaceId();
  const { data: runs } = useQuery(issueTasksOptions(issueId));
  const { data: issue } = useQuery(issueDetailOptions(wsId, issueId));
  const run = useMemo(
    () =>
      runs
        ?.filter((one) => one.started_at)
        .reduce<AgentTask | undefined>(
          (last, one) => (last && Date.parse(last.started_at!) >= Date.parse(one.started_at!) ? last : one),
          undefined,
        ),
    [runs],
  );
  const live = run?.status === "running";
  const { data: messages } = useTaskMessages(run ?? NO_RUN, live, !!run);
  return useMemo(() => {
    const own = agentSteps(messages ?? []).map((step) => ({
      text: redactSecrets(step.text),
      // Nothing is under way once the run is over.
      state: step.state === "now" && !live ? ("next" as const) : step.state,
    }));
    return own.length > 0 ? own : checklistSteps(issue?.description);
  }, [messages, live, issue?.description]);
}

/** What is done, under way and next, above the message to the agent. */
export function WorkSteps({ issueId, narrow }: { issueId: string; narrow: boolean }) {
  const { t } = useT("work");
  const listId = useId();
  const steps = useSteps(issueId);
  const [open, setOpen] = useState(!narrow);
  if (steps.length === 0) return null;
  const done = steps.filter((step) => step.state === "done").length;
  const current = steps.find((step) => step.state === "now") ?? steps.find((step) => step.state === "next");
  return (
    <section aria-label={t(($) => $.steps.title)} className="mb-2 rounded-md border bg-muted/40 px-1 py-0.5 text-label">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
        className="w-full min-w-0 justify-start"
      >
        {open ? <ChevronDown /> : <ChevronRight />}
        <span className="shrink-0 tabular-nums">{t(($) => $.steps.count, { done, total: steps.length })}</span>
        {!open && current && <span className="min-w-0 truncate font-normal text-muted-foreground">{current.text}</span>}
      </Button>
      <ol id={listId} hidden={!open} className="max-h-40 overflow-y-auto px-2 pb-1.5">
        {steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2 py-0.5">
            <span aria-hidden className="grid size-4 shrink-0 place-items-center">
              {step.state === "done" ? (
                <Check className="size-3.5 text-success" />
              ) : (
                <span className={cn("size-2 rounded-full", step.state === "now" ? "bg-brand" : "border border-muted-foreground")} />
              )}
            </span>
            <span className={cn("min-w-0 wrap-anywhere", step.state === "done" && "text-muted-foreground", step.state === "now" && "font-medium")}>
              <span className="sr-only">{t(($) => $.steps[step.state])}: </span>
              {step.text}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
