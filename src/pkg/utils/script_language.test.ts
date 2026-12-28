import { describe, expect, it } from "vitest";
import { classifyScriptLanguage, classifyScriptSourceLanguage } from "./script_language";

describe("userscript language classification", () => {
  it("uses the current source metadata and defaults to JavaScript", () => {
    expect(classifyScriptSourceLanguage("const value = 1;")).toEqual({ language: "javascript" });
    expect(
      classifyScriptSourceLanguage(`// ==UserScript==
// @name Example
// @namespace example
// @language typescript
// ==/UserScript==
const value: number = 1;`)
    ).toEqual({ language: "typescript" });
  });

  it("keeps unsupported language values explicit", () => {
    expect(classifyScriptLanguage({ language: ["flow"] })).toEqual({ language: "unsupported", value: "flow" });
  });
});
