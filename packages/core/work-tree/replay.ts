import type { Issue, WorkReleases } from "../types";

export interface WorkMoment {
  kind: "created" | "changed" | "merged" | "released";
  at: number;
  subject: string;
  /** The task to show, when the change belongs to one. */
  issueId?: string;
}

/** Shorter breaks are not worth a replay: a reload is not "being away". */
const AWAY_MS = 10 * 60_000;

/** The time the viewer missed, or null on a first visit and after a short break. */
export function missedSince(seen: number | undefined, now: number): { since: number; until: number } | null {
  return seen && now - seen >= AWAY_MS ? { since: seen, until: now } : null;
}

/** Visible tree entries only. Issue timestamps give the latest update, not a full history. */
export function workMoments(
  issues: readonly Pick<Issue, "id" | "identifier" | "title" | "created_at" | "updated_at">[],
  releases: WorkReleases | undefined,
  since: number,
  until: number,
): WorkMoment[] {
  if (!since || since >= until) return [];
  const moments: WorkMoment[] = [];
  function add(kind: WorkMoment["kind"], timestamp: string, subject: string, issueId?: string) {
    const at = Date.parse(timestamp);
    if (at > since && at <= until) moments.push({ kind, at, subject, issueId });
  }
  for (const issue of issues) {
    const subject = issue.identifier + " · " + issue.title;
    add("created", issue.created_at, subject, issue.id);
    if (Date.parse(issue.updated_at) > Date.parse(issue.created_at)) add("changed", issue.updated_at, subject, issue.id);
  }
  for (const release of releases?.releases ?? []) add("released", release.released_at, release.name);
  for (const item of releases?.next.items ?? []) {
    if (item.merged_at) add("merged", item.merged_at, "#" + item.number + " · " + item.title);
  }
  return moments.sort((a, b) => a.at - b.at);
}
