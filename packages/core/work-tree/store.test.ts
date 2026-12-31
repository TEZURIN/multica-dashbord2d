/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import { setCurrentWorkspace } from "../platform/workspace-storage";
import { useWorkTreeStore } from "./store";

beforeEach(() => {
  localStorage.clear();
  setCurrentWorkspace("one", "ws-1");
  useWorkTreeStore.setState({ folded: [], offsets: {}, agentId: null });
});

describe("useWorkTreeStore", () => {
  it("remembers positions and folds until the tree is tidied up", () => {
    const { setOffset, setFolded, tidyUp } = useWorkTreeStore.getState();
    setOffset("a", { x: 5, y: 6 });
    setFolded("a", true);
    expect(localStorage.getItem("multica_work_tree:one")).toContain('"x":5');
    tidyUp();
    expect(useWorkTreeStore.getState()).toMatchObject({ offsets: {}, folded: ["a"] });
  });

  it("does not carry one workspace's tree into another", async () => {
    useWorkTreeStore.getState().setFolded("a", true);
    setCurrentWorkspace("two", "ws-2");
    await useWorkTreeStore.persist.rehydrate();
    expect(useWorkTreeStore.getState().folded).toEqual([]);
    setCurrentWorkspace("one", "ws-1");
    await useWorkTreeStore.persist.rehydrate();
    expect(useWorkTreeStore.getState().folded).toEqual(["a"]);
  });
});
