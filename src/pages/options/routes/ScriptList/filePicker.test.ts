import { describe, it, expect, vi, afterEach } from "vitest";
import { pickScriptFiles } from "./filePicker";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("filePicker", () => {
  it("有 showOpenFilePicker 时返回带 handle 的项", async () => {
    const file = new File(["// ==UserScript=="], "a.user.js");
    const handle = { kind: "file", getFile: async () => file };
    vi.stubGlobal(
      "showOpenFilePicker",
      vi.fn(async () => [handle])
    );
    const items = await pickScriptFiles();
    expect(items).toHaveLength(1);
    expect(items[0].handle).toBe(handle);
    expect(items[0].file).toBe(file);
  });

  it("用户取消选择返回空数组", async () => {
    vi.stubGlobal(
      "showOpenFilePicker",
      vi.fn(async () => {
        throw new DOMException("abort", "AbortError");
      })
    );
    const items = await pickScriptFiles();
    expect(items).toEqual([]);
  });

  it("允许选择 JavaScript 和 TypeScript 文件", async () => {
    const showOpenFilePicker = vi.fn(async (_options: { types: { accept: Record<string, string[]> }[] }) => []);
    vi.stubGlobal("showOpenFilePicker", showOpenFilePicker);

    await pickScriptFiles();

    const options = showOpenFilePicker.mock.calls[0][0];
    expect(
      options.types.flatMap((type: { accept: Record<string, string[]> }) => Object.values(type.accept).flat())
    ).toEqual(expect.arrayContaining([".js", ".ts"]));
  });

  it("回退文件选择器也允许 TypeScript 文件", async () => {
    vi.stubGlobal("showOpenFilePicker", undefined);
    Reflect.deleteProperty(window, "showOpenFilePicker");
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      expect(this.accept.split(",")).toEqual(expect.arrayContaining([".js", ".ts"]));
      this.dispatchEvent(new Event("change"));
    });

    await expect(pickScriptFiles()).resolves.toEqual([]);
    click.mockRestore();
  });
});
