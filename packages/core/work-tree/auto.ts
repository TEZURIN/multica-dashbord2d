import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { agentTaskSnapshotKeys } from "../agents";
import type { WorkAutoIssue } from "../types";
import { workKeys } from "./releases";

/** What goes on without a person. Realtime refreshes it; a server without it answers 404. */
export const workAutoOptions = (wsId: string) =>
  queryOptions({
    queryKey: workKeys.auto(wsId),
    queryFn: () => api.listWorkAuto(),
    enabled: !!wsId,
  });

/** Switches one issue and its parts. Null turns it off; runs that are going finish. */
export function useSetWorkAuto(wsId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ issueId, on }: { issueId: string; on: { developer_id: string; reviewer_id: string } | null }) =>
      api.setWorkAuto(issueId, on),
    onSettled: () => client.invalidateQueries({ queryKey: workKeys.auto(wsId) }),
  });
}

/** Ends everything that goes on without a person. */
export function useStopWorkAuto(wsId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.stopWorkAuto(),
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: workKeys.auto(wsId) }),
        client.invalidateQueries({ queryKey: agentTaskSnapshotKeys.all(wsId) }),
      ]),
  });
}

/** The next step is a person's: to merge, or to help. */
export const isAutoWithPerson = ({ step }: Pick<WorkAutoIssue, "step">) => step === "person" || step === "ready";
