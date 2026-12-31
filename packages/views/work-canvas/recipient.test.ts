// @vitest-environment node
import { describe, expect, it } from "vitest";
import { addressDraft, draftRecipients } from "./recipient";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

describe("message recipient", () => {
  it("addresses a draft and changes its mind without touching the text", () => {
    const first = addressDraft("please look", { type: "agent", id: A, name: "Ada [beta]" });
    expect(first).toBe(`[@Ada \\[beta\\]](mention://agent/${A}) please look`);
    const second = addressDraft(first, { type: "member", id: B, name: "Bo" });
    expect(second).toBe(`[@Bo](mention://member/${B}) please look`);
    expect(draftRecipients(second)).toEqual([{ type: "member", id: B }]);
    expect(addressDraft(second, null)).toBe("please look");
  });

  it("reads mentions typed into the text, once each, and skips linked tasks", () => {
    const draft = `ask [@Bo](mention://member/${B}) and [@Bo](mention://member/${B}) about [MUL-1](mention://issue/${A})`;
    expect(draftRecipients(draft)).toEqual([{ type: "member", id: B }]);
    expect(addressDraft(draft, null)).toBe(draft);
  });
});
