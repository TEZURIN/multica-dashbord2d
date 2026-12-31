// @vitest-environment node
import { describe, expect, it } from "vitest";
import { MAX_PHRASE_TASKS, splitPhrase } from "./phrase";

describe("splitPhrase", () => {
  it.each([
    ["fix the login page", ["Fix the login page"], true],
    ["Fix login and logout", ["Fix login and logout"], true],
    ["dark theme; export report", ["Dark theme", "Export report"], true],
    ["- dark theme\n- export report.", ["Dark theme", "Export report"], true],
    ["fix login and add logout", ["Fix login", "Add logout"], false],
    ["почини вход и добавь выход", ["Почини вход", "Добавь выход"], false],
    ["dark theme, export report", ["Dark theme", "Export report"], false],
    ["暗色主题，导出报告", ["暗色主题", "导出报告"], false],
  ])("splits %j", (text, titles, certain) => {
    expect(splitPhrase(text)).toEqual({ titles, certain, truncated: false });
  });

  it("finds nothing in blank text", () => {
    expect(splitPhrase(" ;\n, ").titles).toEqual([]);
  });

  it("never drops tasks silently", () => {
    const split = splitPhrase(Array.from({ length: 9 }, (_, i) => `task ${i}`).join("\n"));
    expect(split.titles).toHaveLength(MAX_PHRASE_TASKS);
    expect(split).toMatchObject({ certain: false, truncated: true });
  });
});
