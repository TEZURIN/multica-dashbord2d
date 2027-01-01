import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { agentTaskSnapshotKeys } from "../agents";
import type { WorkAutoIssue, WorkAutoOn } from "../types";
import { workKeys } from "./releases";

/** What goes on without a person. Realtime refreshes it; a server without it answers 404. */
export const workAutoOptions = (wsId: string) =>
  queryOptions({
    queryKey: workKeys.auto(wsId),
    queryFn: () => api.listWorkAuto(),
    enabled: !!wsId,
  });

/** Switches one issue and its parts, or a whole project. Null turns it off; runs that are going finish. */
export function useSetWorkAuto(wsId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, whole = false, on }: { id: string; whole?: boolean; on: WorkAutoOn | null }) =>
      whole ? api.setWorkAutoProject(id, on) : api.setWorkAuto(id, on),
    onSettled: () => client.invalidateQueries({ queryKey: workKeys.auto(wsId) }),
  });
}

/** The second switch: merging by itself as well. */
export function useSetWorkAutoMerges(wsId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, whole, ...merges }: { id: string; whole: boolean; merges: boolean; merges_without_checks: boolean }) =>
      api.setWorkAutoMerges(id, whole, merges),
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
