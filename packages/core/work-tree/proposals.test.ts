// @vitest-environment node
import { expect, it } from "vitest";
import { isProposal } from "./proposals";

it("is a proposal only while it is marked, parked and part of an issue", () => {
  const issue = { metadata: { proposal: true }, status: "backlog", parent_issue_id: "i1" };
  expect(isProposal(issue)).toBe(true);
  expect(isProposal({ ...issue, status: "todo" })).toBe(false);
  expect(isProposal({ ...issue, metadata: {} })).toBe(false);
  expect(isProposal({ ...issue, parent_issue_id: null })).toBe(false);
});
