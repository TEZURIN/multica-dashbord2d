import type { WorkIssueRef, WorkRelease, WorkReleaseItem } from "../types";

/** One card of a past tree: an issue, or a pull request no issue is left for. */
export interface PastCard {
  id: string;
  /** Picks its colour, the same as on the current tree. */
  number: number;
  /** "MUL-1" or "#7". */
  name: string;
  title: string;
  parentId: string | null;
  stage: number | null;
  /** Its own pull requests in the release. A task that is only there for its parts has none. */
  items: readonly WorkReleaseItem[];
  issue: WorkIssueRef | null;
}

const numberOf = (name: string) => Number(/\d+$/.exec(name)?.[0] ?? 0);

/** What a release was made of, as cards: its issues, and the tasks they are parts of. */
export function pastCards(release: Pick<WorkRelease, "items">): PastCard[] {
  const cards = new Map<string, PastCard>();
  const place = (issue: WorkIssueRef, items: readonly WorkReleaseItem[]) => {
    const known = cards.get(issue.id);
    const parent = issue.parent ?? known?.issue?.parent ?? null;
    cards.set(issue.id, {
      id: issue.id,
      number: numberOf(issue.identifier),
      name: issue.identifier,
      title: issue.title || issue.identifier,
      parentId: parent?.id ?? null,
      stage: issue.stage ?? known?.stage ?? null,
      items: [...(known?.items ?? []), ...items],
      issue: { ...issue, parent },
    });
  };
  for (const item of release.items) {
    for (const issue of item.issues) {
      if (issue.parent) place(issue.parent, []);
      place(issue, [item]);
    }
    if (item.issues.length === 0) {
      const name = `#${item.number}`;
      cards.set(item.pull_request_id, {
        id: item.pull_request_id, number: item.number, name, title: item.title || name, parentId: null, stage: null, items: [item], issue: null,
      });
    }
  }
  return [...cards.values()].sort((a, b) => a.number - b.number);
}

/** The releases before and after one, in the same repository where that is known. Newest first in, as the server sends them. */
export function releasesAround(releases: readonly WorkRelease[], id: string): { earlier?: WorkRelease; later?: WorkRelease } {
  const at = releases.findIndex((release) => release.id === id);
  const own = releases[at];
  if (!own) return {};
  const related = (other: WorkRelease) =>
    !own.repo_name || !other.repo_name || (own.repo_name === other.repo_name && own.repo_owner === other.repo_owner);
  return { earlier: releases.slice(at + 1).find(related), later: releases.slice(0, at).reverse().find(related) };
}
