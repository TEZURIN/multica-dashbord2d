import type { Issue } from "../types";

/** The metadata an agent puts on a sub-issue it only proposes. */
export const PROPOSAL_KEY = "proposal";

/** Proposed by an agent, and no person has decided yet. Accepting moves it out of the backlog. */
export const isProposal = ({ metadata, status, parent_issue_id }: Pick<Issue, "metadata" | "status" | "parent_issue_id">) =>
  metadata?.[PROPOSAL_KEY] === true && status === "backlog" && !!parent_issue_id;
