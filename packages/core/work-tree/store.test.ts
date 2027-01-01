/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import { setCurrentWorkspace } from "../platform/workspace-storage";
import { useWorkTreeStore } from "./store";

beforeEach(() => {
  localStorage.clear();
  setCurrentWorkspace("one", "ws-1");
  useWorkTreeStore.setState({ offsets: {}, agentId: null, chatScope: null });
});

describe("useWorkTreeStore", () => {
  it("remembers positions until the tree is tidied up", () => {
    const { setOffset, tidyUp } = useWorkTreeStore.getState();
    setOffset("a", { x: 5, y: 6 });
    expect(localStorage.getItem("multica_work_tree:one")).toContain('"x":5');
    tidyUp();
    expect(useWorkTreeStore.getState()).toMatchObject({ offsets: {} });
  });

  it("does not carry one workspace's tree into another", async () => {
    useWorkTreeStore.getState().setOffset("a", { x: 5, y: 6 });
    useWorkTreeStore.getState().setChatScope("project-1");
    setCurrentWorkspace("two", "ws-2");
    await useWorkTreeStore.persist.rehydrate();
    expect(useWorkTreeStore.getState()).toMatchObject({ offsets: {}, chatScope: null });
    setCurrentWorkspace("one", "ws-1");
    await useWorkTreeStore.persist.rehydrate();
    expect(useWorkTreeStore.getState()).toMatchObject({ offsets: { a: { x: 5, y: 6 } }, chatScope: "project-1" });
  });
});
