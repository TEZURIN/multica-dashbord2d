// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ChatSession } from "@multica/core/types";
import { defaultTreeScope, treeChatScope } from "./tree-chat";

const chat = (fields: Partial<ChatSession>) => ({ id: "s1", project_id: null, ...fields }) as ChatSession;

describe("treeChatScope", () => {
  it("keeps projects, the whole tree and ordinary chats apart", () => {
    expect(treeChatScope(chat({ work_tree_scope: "project", project_id: "p1" }))).toBe("p1");
    expect(treeChatScope(chat({ work_tree_scope: "workspace" }))).toBe("workspace");
    expect(treeChatScope(chat({ project_id: "p1" }))).toBeNull();
  });

  it("does not turn the chat of a deleted project into one about everything", () => {
    expect(treeChatScope(chat({ work_tree_scope: "project" }))).toBeNull();
  });
});

describe("defaultTreeScope", () => {
  it("is the project only when the whole tree is in it", () => {
    expect(defaultTreeScope(["p1", "p1"])).toBe("p1");
    expect(defaultTreeScope(["p1", "p2"])).toBe("workspace");
    expect(defaultTreeScope(["p1", null])).toBe("workspace");
    expect(defaultTreeScope([])).toBe("workspace");
  });
});
