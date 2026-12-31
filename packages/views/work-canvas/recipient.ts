import { parseMentions } from "@multica/core/issues/comment-trigger-outcomes";
import { escapeMarkdownLabel } from "../editor/utils/escape-markdown-label";

export interface Recipient {
  type: "agent" | "member" | "squad";
  id: string;
}

const LEADING_MENTIONS = /^(?:\s*\[@(?:\\.|[^\]\\])*\]\(mention:\/\/(?:agent|member|squad)\/[^)\s]+\))+[ \t]*/;

/** Everyone a draft is addressed to, in the order they are mentioned. */
export function draftRecipients(draft: string): Recipient[] {
  const seen = new Set<string>();
  return parseMentions(draft).flatMap(({ type, id }) => {
    if ((type !== "agent" && type !== "member" && type !== "squad") || seen.has(`${type}:${id}`)) return [];
    seen.add(`${type}:${id}`);
    return [{ type, id }];
  });
}

/**
 * Addresses a draft to someone else: the mentions it opens with are replaced,
 * while a person named inside the text stays part of the text. Null leaves the
 * draft to whoever holds the task.
 */
export function addressDraft(draft: string, recipient: (Recipient & { name: string }) | null): string {
  const text = draft.replace(LEADING_MENTIONS, "");
  if (!recipient) return text;
  return `[@${escapeMarkdownLabel(recipient.name)}](mention://${recipient.type}/${recipient.id}) ${text}`;
}
