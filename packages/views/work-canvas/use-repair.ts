import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { agentTaskSnapshotKeys } from "@multica/core/agents";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCreateComment, useRetryIssueRun } from "@multica/core/issues/mutations";
import type { Issue } from "@multica/core/types";
import { useActorName } from "@multica/core/workspace/hooks";
import { useT } from "../i18n";
import { addressDraft } from "./recipient";
import type { WorkNode } from "./use-work-tree";

/** Runs on the tree come from the workspace snapshot, which the run mutations leave to realtime. */
export function useRefreshRuns() {
  const client = useQueryClient();
  const wsId = useWorkspaceId();
  return () => client.invalidateQueries({ queryKey: agentTaskSnapshotKeys.list(wsId) });
}

/** Writes to an agent in the issue's own chat, which starts a run of it there. */
export function useAskAgent(issue: Pick<Issue, "id">) {
  const { t } = useT("work");
  const { getActorName } = useActorName();
  const { mutateAsync, isPending } = useCreateComment(issue.id);
  const refreshRuns = useRefreshRuns();
  const ask = (agentId: string, text: string) =>
    mutateAsync({ content: addressDraft(text, { type: "agent", id: agentId, name: getActorName("agent", agentId) }) }).then(
      () => {
        void refreshRuns();
        return true;
      },
      () => {
        toast.error(t(($) => $.card.ask_failed));
        return false;
      },
    );
  return { ask, isPending };
}

export interface Repair {
  /** What the badge and the button do, in words. */
  label: string;
  kind: "retry" | "ask" | "open";
  /** Undefined for `open`: there is nobody to hand it to, so the chat is the way on. */
  act?: () => void;
  isPending: boolean;
}

/** The way on from a broken line, or null when the line is whole. */
export function useRepair({ issue, state, agentIds, failedChecks, auto }: WorkNode): Repair | null {
  const { t } = useT("work");
  const { t: tIssues } = useT("issues");
  const retry = useRetryIssueRun(issue.id);
  const refreshRuns = useRefreshRuns();
  const { ask, isPending } = useAskAgent(issue);
  const agentId = agentIds[0];
  const run = state.run;

  if (state.kind === "run_failed" && run) {
    return {
      kind: "retry",
      label: t(($) => $.card.repair_run),
      isPending: retry.isPending,
      act: () => {
        retry.mutateAsync(run.id).then(refreshRuns, () => toast.error(tIssues(($) => $.execution_log.retry_failed)));
      },
    };
  }
  if (state.kind === "checks_failed" && agentId) {
    return {
      kind: "ask",
      label: t(($) => $.card.repair_checks),
      isPending,
      act: () => {
        const checks = failedChecks.join(", ");
        void ask(
          agentId,
          checks ? t(($) => $.card.repair_checks_named, { checks }) : t(($) => $.card.repair_checks_request),
        );
      },
    };
  }
  // Without a person the findings go back by themselves.
  if (state.kind === "fix_first" && agentId && (!auto || auto.step === "person")) {
    return {
      kind: "ask",
      label: t(($) => $.card.repair_review),
      isPending,
      act: () => void ask(agentId, t(($) => $.card.repair_review_request)),
    };
  }
  return state.tone === "bad" ? { kind: "open", label: t(($) => $.card.repair_open), isPending: false } : null;
}
