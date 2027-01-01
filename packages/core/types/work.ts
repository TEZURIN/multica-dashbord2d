import type { GitHubPullRequest } from "./github";

/** An issue as the Work page names it on a pull request or in a release. */
export interface WorkIssueRef {
  id: string;
  identifier: string;
  title: string;
  project_id: string | null;
  /** In a release only: its stage among the parts of its parent. */
  stage?: number | null;
  /** In a release only: the issue it is a part of, when the viewer can see that one. */
  parent?: WorkIssueRef | null;
}

/** One merged pull request of a release. */
export interface WorkReleaseItem {
  pull_request_id: string;
  provider: string;
  repo_owner: string;
  repo_name: string;
  number: number;
  title: string;
  html_url: string;
  merged_at: string | null;
  issues: WorkIssueRef[];
}

export interface WorkRelease {
  id: string;
  /** Recorded in Multica by a person, or a version tag of a repository. */
  source: "recorded" | "tag";
  name: string;
  /** Empty when Multica knows no commit for it. */
  commit_sha: string;
  repo_owner: string;
  repo_name: string;
  /** False when nobody could read what is in it: unknown, not empty. */
  contents_known: boolean;
  /** Its pull requests Multica knows only by number. */
  other_numbers: number[];
  released_at: string;
  released_by_id: string;
  /** Empty once that person left the workspace. */
  released_by_name: string;
  items: WorkReleaseItem[];
  /** Items on issues in private projects the viewer cannot open. */
  hidden_count: number;
}

export interface WorkReleases {
  /** Newest first. */
  releases: WorkRelease[];
  /** What a release made now would hold. */
  next: Pick<WorkRelease, "items" | "hidden_count"> & {
    /** Empty when the last name has no number to raise. */
    suggested_name: string;
  };
  can_release: boolean;
}

export type WorkMergeBlockerCode =
  | "provider_unsupported"
  | "app_missing"
  | "github_off"
  | "app_permission"
  | "connect_github"
  | "no_repo_access"
  | "merged"
  | "closed"
  | "draft"
  | "conflict"
  | "checks_failed"
  | "checks_running"
  | "changes_requested"
  | "behind"
  | "rules"
  | "in_shared"
  | "outdated"
  | "sources_not_ready"
  | "needs_merge_commit"
  | "unknown";

export interface WorkMergeBlocker {
  /** A newer server may send others; they still mean "cannot be merged". */
  code: WorkMergeBlockerCode | (string & {});
  /** Failed checks, the people who asked for changes, or pull requests as "#12". */
  details: string[];
}

export type WorkMergeMethod = "merge" | "squash" | "rebase";

/** A pull request read from GitHub just now, and what stands in its way. */
export interface WorkMergePreview {
  pull_request: {
    id: string;
    number: number;
    title: string;
    html_url: string;
    repo_owner: string;
    repo_name: string;
    branch: string;
    base: string;
    head_sha: string;
    state: string;
  };
  issues: WorkIssueRef[];
  /** Zero when the repository runs no checks on it. */
  checks_total: number;
  methods: WorkMergeMethod[];
  blockers: WorkMergeBlocker[];
}

/** One pull request inside a shared one. */
export interface WorkSharedSource {
  pull_request_id: string;
  number: number;
  title: string;
  state: string;
  html_url: string;
  /** It has commits the shared pull request does not hold yet. */
  outdated: boolean;
  /** Empty for a source that is a shared pull request itself. */
  issue_ids: string[];
}

/** Several pull requests combined into one that can be checked and merged as a whole. */
export interface WorkShared {
  id: string;
  pull_request: GitHubPullRequest;
  base: string;
  sources: WorkSharedSource[];
  /** Sources on issues in private projects the viewer cannot open. */
  hidden_count: number;
}

/** An issue that goes on without a person. */
export interface WorkAutoIssue {
  issue_id: string;
  /** The issue a person switched: this one, or one above it. */
  root_issue_id: string;
  enabled_by: string;
  developer_id: string;
  reviewer_id: string;
  /** What happens next. Newer servers may send steps this version does not know. */
  step: string;
  /** Why it waits for a person, or what to know before merging. */
  reason: string;
  fix_rounds: number;
  runs: number;
  /** It merges by itself when it is ready, and also when there are no checks. */
  merges: boolean;
  merges_without_checks: boolean;
}

/** A project whose issues go on without a person once a person starts them. */
export interface WorkAutoProject {
  project_id: string;
  enabled_by: string;
  developer_id: string;
  reviewer_id: string;
  merges: boolean;
  merges_without_checks: boolean;
  /** Issues its switch does not bring in. */
  out_issue_ids: string[];
}

export interface WorkAuto {
  issues: WorkAutoIssue[];
  /** Null on a server that can only switch single issues. */
  projects: WorkAutoProject[] | null;
  /** How many issues agents work on at the same time. */
  tasks_at_once: number;
  run_limit: number;
  fix_limit: number;
  /** "ready", "no_github", or empty on a server that cannot merge by itself. */
  merging: string;
}

export interface WorkAutoOn {
  developer_id: string;
  reviewer_id: string;
  merges?: boolean;
  merges_without_checks?: boolean;
}

/** Whether two pull requests are known to change the same lines, or only the same file. */
export type WorkClashKind = "lines" | "file";

/** Two open pull requests into the same branch that change the same place. */
export interface WorkClash {
  pull_request_ids: string[];
  kind: WorkClashKind;
  files: {
    path: string;
    kind: WorkClashKind;
    /** About where, as the file was before both. 0 when unknown. */
    line: number;
  }[];
  /** How many files there are, also when `files` names fewer. */
  file_count: number;
}

export interface WorkClashes {
  clashes: WorkClash[];
  /** Open pull requests that could not be compared. */
  unchecked: number;
}
