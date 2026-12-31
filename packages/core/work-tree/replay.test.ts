// @vitest-environment node
import { expect, it } from "vitest";
import { workMoments } from "./replay";

it("keeps the previous visit exclusive and the new visit inclusive", () => {
  const start = "2026-01-01T10:00:00Z";
  const end = "2026-01-01T11:00:00Z";
  const issue = { identifier: "T-1", title: "Test", created_at: start, updated_at: end };
  const issues = [issue, { ...issue, identifier: "T-2", created_at: "2026-01-01T10:20:00Z", updated_at: "2026-01-01T12:00:00Z" }];
  expect(workMoments(issues, undefined, 0, Date.parse(end))).toEqual([]);
  expect(workMoments(issues, undefined, Date.parse(start), Date.parse(end)).map((m) => m.kind)).toEqual(["created", "changed"]);
});
