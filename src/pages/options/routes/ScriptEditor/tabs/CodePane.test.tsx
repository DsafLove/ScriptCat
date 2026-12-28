import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SCRIPT_STATUS_ENABLE, SCRIPT_TYPE_NORMAL } from "@App/app/repo/scripts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorTab } from "../useEditorTabs";

const { useRemoteDefinitionLibraries, notifyError } = vi.hoisted(() => ({
  useRemoteDefinitionLibraries: vi.fn<() => Error | null>(() => null),
  notifyError: vi.fn(),
}));

vi.mock("monaco-editor", () => ({
  KeyCode: { KeyS: 49, F5: 50 },
  KeyMod: { CtrlCmd: 1, Shift: 2 },
  languages: { typescript: { javascriptDefaults: {}, typescriptDefaults: {} } },
}));
vi.mock("@App/pages/components/CodeEditor/useRemoteDefinitionLibraries", () => ({ useRemoteDefinitionLibraries }));
vi.mock("@App/pages/store/features/script", () => ({ resourceClient: {} }));
vi.mock("@App/pages/components/ui/toast", () => ({ notify: { error: notifyError } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@App/pages/components/CodeEditor", () => ({
  default: ({
    code,
    language,
    onChange,
  }: {
    code?: string;
    language?: "javascript" | "typescript";
    onChange?: (code: string) => void;
  }) => (
    <div>
      <div data-testid="code-pane-language" data-language={language} />
      <button
        type="button"
        aria-label="set-typescript"
        onClick={() =>
          onChange?.(
            `// ==UserScript==\n// @name Test\n// @namespace test\n// @language typescript\n// ==/UserScript==\nconst value: number = 1;`
          )
        }
      />
      <button
        type="button"
        aria-label="set-definition"
        onClick={() =>
          onChange?.(
            "// ==UserScript==\n// @name Test\n// @namespace test\n// @definition https://example.com/types.d.ts\n// ==/UserScript=="
          )
        }
      />
      <div data-testid="code-pane-code">{code}</div>
    </div>
  ),
}));

import { CodePane } from "./CodePane";

const tab: EditorTab = {
  uuid: "tab-1",
  script: {
    uuid: "tab-1",
    name: "Test",
    namespace: "test",
    metadata: {},
    type: SCRIPT_TYPE_NORMAL,
    status: SCRIPT_STATUS_ENABLE,
    sort: 0,
    runStatus: "complete",
    createtime: 0,
    checktime: 0,
  },
  code: "// ==UserScript==\n// @name Test\n// @namespace test\n// ==/UserScript==\nconst value = 1;",
  subView: "code" as const,
  isChanged: false,
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("CodePane Monaco language", () => {
  it("初始根据元数据使用 JavaScript，并在编辑后实时切换为 TypeScript", async () => {
    const onChange = vi.fn();
    render(
      <CodePane
        tab={tab}
        active
        getScript={() => tab.script}
        onChange={onChange}
        onSave={vi.fn()}
        onSaveAs={vi.fn()}
        onRun={vi.fn()}
        onStatus={vi.fn()}
        onMount={vi.fn()}
      />
    );

    expect(screen.getByTestId("code-pane-language")).toHaveAttribute("data-language", "javascript");
    fireEvent.click(screen.getByRole("button", { name: "set-typescript" }));
    expect(onChange).toHaveBeenCalledWith(expect.stringContaining("@language typescript"));
    await waitFor(() =>
      expect(screen.getByTestId("code-pane-language")).toHaveAttribute("data-language", "typescript")
    );
  });

  it("只为当前标签加载最新的声明，并在切换标签时停用", () => {
    const props = {
      tab,
      getScript: () => tab.script,
      onChange: vi.fn(),
      onSave: vi.fn(),
      onSaveAs: vi.fn(),
      onRun: vi.fn(),
      onStatus: vi.fn(),
      onMount: vi.fn(),
    };
    const { rerender } = render(<CodePane {...props} active />);
    fireEvent.click(screen.getByRole("button", { name: "set-definition" }));
    expect(useRemoteDefinitionLibraries).toHaveBeenLastCalledWith(
      tab.uuid,
      ["https://example.com/types.d.ts"],
      expect.anything(),
      expect.any(Array),
      true
    );

    rerender(<CodePane {...props} active={false} />);
    expect(useRemoteDefinitionLibraries).toHaveBeenLastCalledWith(
      tab.uuid,
      ["https://example.com/types.d.ts"],
      expect.anything(),
      expect.any(Array),
      false
    );
  });

  it("切换标签后保留未保存的语言", () => {
    const props = {
      tab,
      getScript: () => tab.script,
      onChange: vi.fn(),
      onSave: vi.fn(),
      onSaveAs: vi.fn(),
      onRun: vi.fn(),
      onStatus: vi.fn(),
      onMount: vi.fn(),
    };
    const { rerender } = render(<CodePane {...props} active />);
    fireEvent.click(screen.getByRole("button", { name: "set-typescript" }));
    rerender(<CodePane {...props} tab={{ ...tab, code: `${tab.code}\n// saved baseline` }} active={false} />);
    rerender(<CodePane {...props} tab={{ ...tab, code: `${tab.code}\n// saved baseline` }} active />);
    expect(screen.getByTestId("code-pane-language")).toHaveAttribute("data-language", "typescript");
  });

  it("加载声明失败时通知用户", () => {
    useRemoteDefinitionLibraries.mockReturnValue(new Error("network unavailable"));
    render(
      <CodePane
        tab={tab}
        active
        getScript={() => tab.script}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onSaveAs={vi.fn()}
        onRun={vi.fn()}
        onStatus={vi.fn()}
        onMount={vi.fn()}
      />
    );
    expect(notifyError).toHaveBeenCalledWith("script:operation_failed: network unavailable");
  });
});
