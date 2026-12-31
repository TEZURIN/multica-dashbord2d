import type { Issue, WorkReleases } from "../types";

export interface WorkMoment {
  kind: "created" | "changed" | "merged" | "released";
  at: number;
  subject: string;
}

/** Visible tree entries only. Issue timestamps give the latest update, not a full history. */
export function workMoments(
  issues: readonly Pick<Issue, "identifier" | "title" | "created_at" | "updated_at">[],
  releases: WorkReleases | undefined,
  since: number,
  until: number,
): WorkMoment[] {
  if (!since || since >= until) return [];
  const moments: WorkMoment[] = [];
  function add(kind: WorkMoment["kind"], timestamp: string, subject: string) {
    const at = Date.parse(timestamp);
    if (at > since && at <= until) moments.push({ kind, at, subject });
  }
  for (const issue of issues) {
    const subject = issue.identifier + " · " + issue.title;
    add("created", issue.created_at, subject);
    if (Date.parse(issue.updated_at) > Date.parse(issue.created_at)) add("changed", issue.updated_at, subject);
  }
  for (const release of releases?.releases ?? []) add("released", release.released_at, release.name);
  for (const item of releases?.next.items ?? []) {
    if (item.merged_at) add("merged", item.merged_at, "#" + item.number + " · " + item.title);
  }
  return moments.sort((a, b) => a.at - b.at);
}
