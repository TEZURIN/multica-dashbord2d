// @vitest-environment node
import { describe, expect, it } from "vitest";
import { agentSteps, checklistSteps } from "./steps";

const use = (tool: string, input: Record<string, unknown>, call_id?: string) => ({ type: "tool_use" as const, tool, input, call_id });

describe("agentSteps", () => {
  it("takes the last whole list an agent sent", () => {
    const todo = (content: string, status: string) => ({ content, status });
    expect(
      agentSteps([
        use("TodoWrite", { todos: [todo("Old", "pending")] }),
        use("Bash", { command: "ls" }),
        use("TodoWrite", { todos: [todo("Read", "completed"), todo("Write", "in_progress"), todo("Test", "pending"), todo("", "pending"), null] }),
      ]),
    ).toEqual([
      { text: "Read", state: "done" },
      { text: "Write", state: "now" },
      { text: "Test", state: "next" },
    ]);
  });

  it("follows entries that are created and updated one by one", () => {
    const made = (call_id: string, output: string) => ({ type: "tool_result" as const, call_id, output });
    expect(
      agentSteps([
        use("TaskCreate", { subject: "Read" }, "c1"),
        use("TaskCreate", { subject: "Write" }, "c2"),
        use("TaskCreate", { subject: "Dropped" }, "c3"),
        made("c1", "Task #1 created successfully: Read"),
        made("c2", "Task #2 created successfully: Write"),
        made("c3", "Task #3 created successfully: Dropped"),
        use("TaskUpdate", { taskId: "1", status: "completed" }),
        use("TaskUpdate", { taskId: 2, status: "in_progress", subject: "Write it" }),
        use("TaskUpdate", { taskId: "3", status: "deleted" }),
        use("TaskUpdate", { taskId: "9", status: "completed" }),
      ]),
    ).toEqual([
      { text: "Read", state: "done" },
      { text: "Write it", state: "now" },
    ]);
  });

  it("invents nothing for an agent that keeps no list", () => {
    expect(agentSteps([use("Bash", { command: "ls" }), { type: "text" }])).toEqual([]);
  });
});

describe("checklistSteps", () => {
  it("reads the checklist of a description and nothing else", () => {
    const text = "Intro\n- [x] **Read** [the spec](https://example.test)\n- [ ] Write\n- plain\n```\n- [ ] in code\n```\n1. [ ] Test";
    expect(checklistSteps(text)).toEqual([
      { text: "Read the spec", state: "done" },
      { text: "Write", state: "next" },
      { text: "Test", state: "next" },
    ]);
    expect(checklistSteps(null)).toEqual([]);
  });
});
