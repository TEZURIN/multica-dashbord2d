// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Issue } from "../types";
import type { WorkCardStateKind } from "./card-state";
import { mostUrgent, partOrder } from "./parts";

const part = (id: string, stage: number | null, ...blockers: string[]) =>
  ({ id, stage, blocked_by: blockers.map((blocker) => ({ id: blocker })) }) as unknown as Issue;

describe("partOrder", () => {
  it("comes after blockers among the parts and after the whole stage before", () => {
    const order = partOrder([part("a", 1), part("b", 1, "a", "elsewhere"), part("c", 4, "b"), part("d", null)]);
    expect(Object.fromEntries(order)).toEqual({ a: [], b: ["a"], c: ["b", "a"], d: [] });
  });
});

describe("mostUrgent", () => {
  const is = (kind: WorkCardStateKind, waits = false) => ({ state: { kind }, waits });

  it("puts what waits for the viewer before everything else", () => {
    const mine = is("ready_to_merge", true);
    expect(mostUrgent([is("working"), is("question"), mine])).toBe(mine);
  });

  it("puts a question before a failure, and a failure before work under way", () => {
    expect(mostUrgent([is("working"), is("checks_failed"), is("question")])?.state.kind).toBe("question");
    expect(mostUrgent([is("done"), is("working"), is("checks_failed")])?.state.kind).toBe("checks_failed");
    expect(mostUrgent([])).toBeUndefined();
  });
});
