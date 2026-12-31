import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@multica/core/api";
import { DuplicateIssueErrorBodySchema } from "@multica/core/api/schemas";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCreateIssue } from "@multica/core/issues/mutations";
import { canAssignAgentToIssue, useCurrentMember } from "@multica/core/permissions";

import type { Agent, Issue } from "@multica/core/types";
import { useWorkTreeStore } from "@multica/core/work-tree";
import { agentListOptions } from "@multica/core/workspace/queries";
import { useT } from "../i18n";

const NO_AGENTS: Agent[] = [];

/** The agents the viewer may give work to, and the one new tasks go to. */
export function useWorkAgents(preferred?: string | null) {
  const wsId = useWorkspaceId();
  const { userId, role } = useCurrentMember(wsId);
  const { data = NO_AGENTS } = useQuery(agentListOptions(wsId));
  const lastUsed = useWorkTreeStore((s) => s.agentId);
  const agents = useMemo(
    () => data.filter((agent) => !agent.archived_at && canAssignAgentToIssue(agent, { userId, role }).allowed),
    [data, userId, role],
  );
  const usable = (id: string | null | undefined) => (agents.some((agent) => agent.id === id) ? id! : null);
  return { agents, defaultAgentId: usable(preferred) ?? usable(lastUsed) ?? agents[0]?.id ?? null };
}

/** The open issue that already has the refused title, or null for any other failure. */
export function duplicateOf(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const parsed = DuplicateIssueErrorBodySchema.safeParse(error.body);
  return parsed.success ? parsed.data.issue.identifier : null;
}

export interface FailedTitle {
  title: string;
  reason: string;
}

/**
 * Creates one issue per title, in order. A title the server refuses does not
 * stop the others; it comes back with the reason, so nothing typed is lost.
 */
export function useCreateWork() {
  const { t } = useT("work");
  const { mutateAsync } = useCreateIssue();
  return useCallback(
    async (titles: readonly string[], agentId: string | null, parent?: Issue) => {
      if (agentId) useWorkTreeStore.getState().setAgentId(agentId);
      const created: Issue[] = [];
      const failed: FailedTitle[] = [];
      for (const title of titles) {
        try {
          created.push(
            await mutateAsync({
              title,
              status: "todo",
              ...(agentId ? { assignee_type: "agent" as const, assignee_id: agentId } : {}),
              ...(parent ? { parent_issue_id: parent.id } : {}),
              ...(parent?.project_id ? { project_id: parent.project_id } : {}),
            }),
          );
        } catch (error) {
          const issue = duplicateOf(error);
          failed.push({
            title,
            reason: issue ? t(($) => $.create.duplicate, { issue }) : t(($) => $.create.failed),
          });
        }
      }
      return { created, failed };
    },
    [mutateAsync, t],
  );
}
