import type { TaskMessagePayload } from "../types/events";

export interface WorkStep {
  text: string;
  state: "done" | "now" | "next";
}

/** A list longer than this is no longer a short summary of the work. */
const MAX_STEPS = 30;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const stateOf = (status: unknown): WorkStep["state"] | null => {
  if (status === "completed") return "done";
  if (status === "in_progress") return "now";
  return status === "pending" || status === undefined ? "next" : null;
};

/**
 * The task list an agent keeps while it works, as its last tool call left it.
 * Some agents send the whole list each time, others create and update one entry
 * at a time. Empty when the agent keeps none, or the viewer may not see its
 * tool calls.
 */
export function agentSteps(messages: readonly Pick<TaskMessagePayload, "type" | "tool" | "call_id" | "input" | "output">[]): WorkStep[] {
  let steps: (WorkStep & { id?: string })[] = [];
  const created = new Map<string, WorkStep & { id?: string }>();
  for (const { type, tool, call_id: call, input, output } of messages) {
    if (type === "tool_result" && call) {
      const entry = created.get(call);
      const id = /#(\w+)/.exec(output ?? "")?.[1];
      if (entry && id) entry.id = id;
    }
    if (type !== "tool_use" || !input) continue;
    if (Array.isArray(input.todos)) {
      steps = input.todos.flatMap((todo: { content?: unknown; status?: unknown } | null) => {
        const state = stateOf(todo?.status);
        return state && text(todo?.content) ? [{ text: text(todo?.content), state }] : [];
      });
    } else if (tool === "TaskCreate" && text(input.subject)) {
      const entry = { text: text(input.subject), state: "next" as const };
      steps.push(entry);
      if (call) created.set(call, entry);
    } else if (tool === "TaskUpdate") {
      const entry = steps.find(({ id }) => id !== undefined && id === String(input.taskId));
      if (!entry) continue;
      if (input.status === "deleted") steps = steps.filter((other) => other !== entry);
      else if (input.status !== undefined) entry.state = stateOf(input.status) ?? entry.state;
      entry.text = text(input.subject) || entry.text;
    }
  }
  return steps.slice(0, MAX_STEPS).map((step) => ({ text: step.text, state: step.state }));
}

const CHECKBOX = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/;

/** The checklist in an issue's description. It does not say what is under way. */
export function checklistSteps(description: string | null | undefined): WorkStep[] {
  let fenced = false;
  return (description ?? "")
    .split("\n")
    .flatMap((line): WorkStep[] => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      const found = fenced ? null : CHECKBOX.exec(line);
      if (!found) return [];
      // Links keep their words; what is left is read as plain text.
      const words = found[2]!.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~]+/g, "").trim();
      return words ? [{ text: words, state: found[1] === " " ? "next" : "done" }] : [];
    })
    .slice(0, MAX_STEPS);
}
