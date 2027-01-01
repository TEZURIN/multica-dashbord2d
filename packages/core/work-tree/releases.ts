import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../api";
import { WorkMergeRefusalSchema } from "../api/schemas";
import { githubKeys } from "../github/queries";
import type { WorkMergeMethod, WorkMergePreview } from "../types";

export const workKeys = {
  all: (wsId: string) => ["work", wsId] as const,
  /** What realtime refreshes; a merge preview is asked for by a person. */
  tree: (wsId: string) => [...workKeys.all(wsId), "tree"] as const,
  releases: (wsId: string) => [...workKeys.tree(wsId), "releases"] as const,
  shared: (wsId: string) => [...workKeys.tree(wsId), "shared"] as const,
  clashes: (wsId: string) => [...workKeys.tree(wsId), "clashes"] as const,
  auto: (wsId: string) => [...workKeys.tree(wsId), "auto"] as const,
  merge: (wsId: string, pullRequestId: string) => [...workKeys.all(wsId), "merge", pullRequestId] as const,
};

/** The last releases and what the next one would hold. */
export const workReleasesOptions = (wsId: string) =>
  queryOptions({
    queryKey: workKeys.releases(wsId),
    queryFn: () => api.listWorkReleases(),
    enabled: !!wsId,
  });

/** Asks GitHub each time it is shown: a person decides on what it says now. */
export const workMergeOptions = (wsId: string, pullRequestId: string) =>
  queryOptions({
    queryKey: workKeys.merge(wsId, pullRequestId),
    queryFn: () => api.getWorkMerge(pullRequestId),
    enabled: !!wsId && !!pullRequestId,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
  });

export interface WorkRefusal {
  code: string;
  /** What GitHub said, in its own words, when it was GitHub that refused. */
  message: string;
  /** The pull requests it is about, as "#12". */
  details: string[];
  /** The pull request as it is now. */
  preview?: WorkMergePreview;
}

/** Why the server refused to merge, release or combine, or null for any other failure. */
export function workRefusal(error: unknown): WorkRefusal | null {
  if (!(error instanceof ApiError)) return null;
  const parsed = WorkMergeRefusalSchema.safeParse(error.body);
  if (!parsed.success) return null;
  const { code, error: message, details, preview } = parsed.data;
  return { code, message, details, ...(preview ? { preview } : {}) };
}

/**
 * True when the server answered that it did nothing. A lost connection or a
 * server error leaves open whether the merge or the release went through.
 */
export function workUntouched(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status < 500 || workRefusal(error)?.code === "github_unavailable";
}

export function useMergeWork(wsId: string, pullRequestId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (confirmed: { head_sha: string; base: string; method: WorkMergeMethod }) =>
      api.mergeWork(pullRequestId, confirmed),
    onError: (error) => {
      const preview = workRefusal(error)?.preview;
      if (preview) client.setQueryData(workKeys.merge(wsId, pullRequestId), preview);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: workKeys.tree(wsId) });
      void client.invalidateQueries({ queryKey: githubKeys.pullRequestSummaries(wsId) });
    },
  });
}

export function useCreateWorkRelease(wsId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (release: { name: string; pull_request_ids: string[] }) => api.createWorkRelease(release),
    // The dialog closes on the answer, so the tree must have caught up by then.
    onSettled: () => client.invalidateQueries({ queryKey: workKeys.releases(wsId) }),
  });
}
