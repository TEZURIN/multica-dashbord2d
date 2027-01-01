// @vitest-environment node
import { describe, expect, it } from "vitest";
import { doneCards } from "./hide-done";
import type { TreeCardInput } from "./layout";

const card = (id: string, parentId: string | null = null, sourceIds?: string[]): TreeCardInput => ({ id, parentId, sourceIds });
/** Names that end in "!" are done. */
const hidden = (...cards: TreeCardInput[]) => [...doneCards(cards, (id) => id.endsWith("!"))];

describe("doneCards", () => {
  it("leaves out finished cards on every level", () => {
    expect(hidden(card("a"), card("b!"), card("a1", "a"), card("a2!", "a"), card("a11!", "a1"))).toEqual(["b!", "a2!", "a11!"]);
  });

  it("keeps a finished card while anything inside it is unfinished", () => {
    expect(hidden(card("a!"), card("b!", "a!"), card("c", "b!"), card("d!", "b!"), card("e!", "a!"))).toEqual(["d!", "e!"]);
  });

  it("leaves out a finished branch as a whole", () => {
    expect(hidden(card("a!"), card("b!", "a!"), card("c!", "b!"))).toEqual(["a!", "b!", "c!"]);
  });

  it("keeps a merged shared pull request for the unfinished task in it", () => {
    expect(hidden(card("a!"), card("b"), card("s!", null, ["a!", "b"]), card("c!"), card("t!", null, ["c!"]))).toEqual(["a!", "c!", "t!"]);
  });

  it("does not hang on parents in a circle", () => {
    expect(hidden(card("a!", "b!"), card("b!", "a!"))).toEqual(["a!", "b!"]);
    expect(hidden(card("a", "b!"), card("b!", "a"), card("c!", "c!"))).toContain("c!");
  });
});
