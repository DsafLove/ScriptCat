import { createRef, type ComponentRef } from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, act, waitFor } from "@testing-library/react";
import { systemConfig } from "@App/pages/store/global";
import { DEFAULT_EDITOR_PREFERENCES } from "@App/pkg/config/config";

// 用 hoisted 持有可在测试内变更的主题与 monaco 桩，供被提升的 vi.mock 工厂引用
const h = vi.hoisted(() => {
  const model = {
    dispose: vi.fn(),
    onDidChangeContent: () => ({ dispose: vi.fn() }),
    getValue: () => "",
    getLineMaxColumn: (lineNumber: number) => lineNumber,
    getAllDecorations: () => [{ id: "eslint-glyph", options: { glyphMarginClassName: "icon-error" } }],
  };
  const makeEditor = () => ({
    revealLineInCenter: vi.fn(),
    setSelection: vi.fn(),
    setModel: vi.fn(),
    setValue: vi.fn(),
    updateOptions: vi.fn(),
    getValue: () => "",
    getModel: () => model,
    dispose: vi.fn(),
    onDidChangeContent: () => ({ dispose: vi.fn() }),
    removeDecorations: vi.fn(),
    createDecorationsCollection: vi.fn(),
  });
  return {
    resolvedTheme: "light" as string,
    editorPreferences: {
      version: 1 as const,
      fontSize: 15,
      mouseWheelScrollSensitivity: 1.75,
      smoothScrolling: false,
      wordWrap: true,
    },
    watchCallbacks: [] as Array<(value: any) => void>,
    enableEslint: false,
    lintListener: undefined as ((message: unknown) => void) | undefined,
    setTheme: vi.fn(),
    setModelLanguage: vi.fn(),
    setModelMarkers: vi.fn(),
    sendLinterMessage: vi.fn((_data: { id: string }) => {}),
    createDiffEditor: vi.fn((_container?: unknown, _options?: any) => {
      const modified = makeEditor();
      return {
        ...makeEditor(),
        getOriginalEditor: () => modified,
        getModifiedEditor: () => modified,
        __modified: modified,
      };
    }),
    create: vi.fn((_container?: unknown, _options?: any) => makeEditor()),
    createModel: vi.fn((_value?: string, _language?: string) => ({
      dispose: vi.fn(),
      onDidChangeContent: () => ({ dispose: vi.fn() }),
      getValue: () => "",
    })),
  };
});

vi.mock("monaco-editor", () => ({
  editor: {
    create: h.create,
    createDiffEditor: h.createDiffEditor,
    createModel: h.createModel,
    setTheme: h.setTheme,
    setModelLanguage: h.setModelLanguage,
    setModelMarkers: h.setModelMarkers,
  },
  Range: class {
    constructor(
      public startLineNumber: number,
      public startColumn: number,
      public endLineNumber: number,
      public endColumn: number
    ) {}
  },
}));
vi.mock("./theme", () => ({ resolveMonacoTheme: (t: string) => t }));
vi.mock("@App/pkg/utils/monaco-editor", () => ({
  registerEditor: vi.fn(),
  LinterWorkerController: {
    sendLinterMessage: h.sendLinterMessage,
    hookAddListener: vi.fn((_event: string, listener: (message: unknown) => void) => {
      h.lintListener = listener;
    }),
    hookRemoveListener: vi.fn(),
  },
}));
vi.mock("@App/pkg/utils/monaco-editor/eslintFixCache", () => ({
  clearModelEslintFixes: vi.fn(),
  getModelEslintFixKey: vi.fn(),
}));
vi.mock("@App/pages/store/global", () => ({
  systemConfig: {
    getEslintConfig: async () => "{}",
    getEnableEslint: async () => h.enableEslint,
    getEditorPreferences: async () => ({ ...h.editorPreferences }),
    watch: vi.fn((_key: string, callback: (value: any) => void) => {
      h.watchCallbacks.push(callback);
      callback({ ...h.editorPreferences });
      return () => {
        const idx = h.watchCallbacks.indexOf(callback);
        if (idx >= 0) h.watchCallbacks.splice(idx, 1);
      };
    }),
  },
}));
vi.mock("@App/pages/components/theme-provider", () => ({ useTheme: () => ({ resolvedTheme: h.resolvedTheme }) }));

import CodeEditor from "./index";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  h.resolvedTheme = "light";
  h.editorPreferences = {
    version: 1,
    fontSize: 15,
    mouseWheelScrollSensitivity: 1.75,
    smoothScrolling: false,
    wordWrap: true,
  };
  h.watchCallbacks.length = 0;
  h.enableEslint = false;
  h.lintListener = undefined;
  vi.useRealTimers();
});

describe("CodeEditor 可访问性与主题", () => {
  it("默认使用 javascript，显式 language=typescript 时应切换编辑器模型语言", async () => {
    const { rerender } = render(
      <CodeEditor id="ed-language" code="const a = 1;" diffCode="" editable language="javascript" />
    );
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0][1]).toMatchObject({ language: "javascript" });

    h.create.mockClear();
    h.setModelLanguage.mockClear();
    rerender(<CodeEditor id="ed-language" code="const a = 1;" diffCode="" editable language="typescript" />);
    await waitFor(() => expect(h.setModelLanguage).toHaveBeenCalledWith(expect.anything(), "typescript"));
  });

  it("未传 language 时保持 javascript 默认值", async () => {
    await act(async () => {
      render(<CodeEditor id="ed-language-default" code="const a = 1;" diffCode="" editable />);
    });
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0][1]).toMatchObject({ language: "javascript" });
  });

  it("diff 编辑器的新旧模型应使用当前显式 language", async () => {
    await act(async () => {
      render(
        <CodeEditor
          id="ed-diff-language"
          code="const value: number = 1;"
          diffCode="const value = 1;"
          language="typescript"
        />
      );
    });

    await waitFor(() => expect(h.createModel).toHaveBeenCalledTimes(2));
    expect(h.createModel.mock.calls.map((call) => call[1])).toEqual(["typescript", "typescript"]);
  });

  it("编辑器加载期间更改语言时应按最新语言创建模型", async () => {
    let resolvePreferences!: (value: typeof DEFAULT_EDITOR_PREFERENCES) => void;
    vi.spyOn(systemConfig, "getEditorPreferences").mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreferences = resolve;
      }) as ReturnType<typeof systemConfig.getEditorPreferences>
    );
    const { rerender } = render(<CodeEditor id="ed-pending" code="const a = 1;" diffCode="" />);
    rerender(<CodeEditor id="ed-pending" code="const a = 1;" diffCode="" language="typescript" />);
    await act(async () => resolvePreferences(DEFAULT_EDITOR_PREFERENCES));
    expect(h.create.mock.calls[0][1]).toMatchObject({ language: "typescript" });
  });

  it("diff 编辑器加载期间更改语言时应按最新语言创建两个模型", async () => {
    let resolvePreferences!: (value: typeof DEFAULT_EDITOR_PREFERENCES) => void;
    vi.spyOn(systemConfig, "getEditorPreferences").mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreferences = resolve;
      }) as ReturnType<typeof systemConfig.getEditorPreferences>
    );
    const { rerender } = render(<CodeEditor id="ed-pending-diff" code="new" diffCode="old" />);
    rerender(<CodeEditor id="ed-pending-diff" code="new" diffCode="old" language="typescript" />);
    await act(async () => resolvePreferences(DEFAULT_EDITOR_PREFERENCES));
    expect(h.createModel.mock.calls.map((call) => call[1])).toEqual(["typescript", "typescript"]);
  });

  it("切换为 TypeScript 时清除旧 ESLint 诊断并忽略已排队的结果", async () => {
    vi.useFakeTimers();
    h.enableEslint = true;
    let rerender!: ReturnType<typeof render>["rerender"];
    await act(async () => {
      rerender = render(<CodeEditor id="ed-lint" code="const a = 1;" diffCode="" />).rerender;
    });
    expect(h.lintListener).toBeDefined();
    act(() => vi.advanceTimersByTime(500));
    const previousMessage = h.sendLinterMessage.mock.calls[0][0];
    const pendingResult = h.lintListener!;
    const instance = h.create.mock.results[0].value;
    h.setModelMarkers.mockClear();
    rerender(<CodeEditor id="ed-lint" code="const a = 1;" diffCode="" language="typescript" />);
    expect(h.setModelMarkers).toHaveBeenCalledWith(instance.getModel(), "ESLint", []);
    expect(instance.removeDecorations).toHaveBeenCalledWith(["eslint-glyph"]);
    h.setModelMarkers.mockClear();
    act(() => pendingResult({ id: previousMessage.id, markers: [] }));
    rerender(<CodeEditor id="ed-lint" code="const a = 1;" diffCode="" language="javascript" />);
    act(() => h.lintListener?.({ id: previousMessage.id, markers: [] }));
    expect(h.setModelMarkers).not.toHaveBeenCalled();
  });
  it("应通过 ref 暴露当前普通编辑器实例", async () => {
    const ref = createRef<ComponentRef<typeof CodeEditor>>();

    await act(async () => {
      render(<CodeEditor ref={ref} id="ed-ref" code="const a = 1;" diffCode="" editable />);
    });

    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(ref.current?.editor).toBe(h.create.mock.results[0].value);
  });

  it("accessibilitySupport 应为 auto（不关闭辅助功能，利于屏幕阅读器/键盘）", async () => {
    await act(async () => {
      render(<CodeEditor id="ed-a11y" code="const a = 1;" diffCode="" editable />);
    });
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    const opts = h.create.mock.calls[0][1];
    expect(opts.accessibilitySupport).toBe("auto");
  });

  it("应把编辑器偏好传给 Monaco 运行时选项", async () => {
    await act(async () => {
      render(<CodeEditor id="ed-preferences" code="const a = 1;" diffCode="" editable />);
    });

    await waitFor(() => expect(h.create).toHaveBeenCalled());
    const opts = h.create.mock.calls[0][1];
    expect(opts).toMatchObject({
      fontSize: 15,
      mouseWheelScrollSensitivity: 1.75,
      smoothScrolling: false,
      wordWrap: "on",
    });
  });

  it("自动换行关闭时应传 wordWrap: off，且运行时偏好变更应通过 updateOptions 生效", async () => {
    h.editorPreferences = {
      version: 1,
      fontSize: 14,
      mouseWheelScrollSensitivity: 1,
      smoothScrolling: true,
      wordWrap: false,
    };

    await act(async () => {
      render(<CodeEditor id="ed-wordwrap-runtime" code="const a = 1;" diffCode="" editable />);
    });

    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0][1]).toMatchObject({ wordWrap: "off" });

    const instance = h.create.mock.results[0].value;
    act(() => {
      h.watchCallbacks.forEach((cb) =>
        cb({
          version: 1,
          fontSize: 14,
          mouseWheelScrollSensitivity: 1,
          smoothScrolling: true,
          wordWrap: true,
        })
      );
    });
    expect(instance.updateOptions).toHaveBeenLastCalledWith(expect.objectContaining({ wordWrap: "on" }));
  });

  it("diff 编辑器应使用 diffWordWrap: inherit 跟随用户的自动换行偏好", async () => {
    render(<CodeEditor id="ed-diff-wrap" code="const a = 2;" diffCode="const a = 1;" />);
    await waitFor(() => expect(h.createDiffEditor).toHaveBeenCalled());

    expect(h.createDiffEditor.mock.calls[0][1]).toMatchObject({
      diffWordWrap: "inherit",
      wordWrap: "on",
    });

    const diffInstance = h.createDiffEditor.mock.results[0].value;
    act(() => {
      h.watchCallbacks.forEach((cb) =>
        cb({
          version: 1,
          fontSize: 15,
          mouseWheelScrollSensitivity: 1.75,
          smoothScrolling: false,
          wordWrap: false,
        })
      );
    });
    expect(diffInstance.updateOptions).toHaveBeenLastCalledWith(expect.objectContaining({ wordWrap: "off" }));
  });

  it("diff 编辑器在主题切换时也应调用 editor.setTheme（不能只对普通 editor 生效）", async () => {
    const { rerender } = render(<CodeEditor id="ed-diff" code="const a = 2;" diffCode="const a = 1;" />);
    await waitFor(() => expect(h.createDiffEditor).toHaveBeenCalled());

    h.setTheme.mockClear();
    // 切换主题并重渲染：diff 预览必须随之更新主题
    h.resolvedTheme = "dark";
    await act(async () => {
      rerender(<CodeEditor id="ed-diff" code="const a = 2;" diffCode="const a = 1;" />);
    });
    expect(h.setTheme).toHaveBeenCalledWith("dark");
  });
});

describe("CodeEditor 就绪信号与定位", () => {
  it("内联 diff 也报告就绪——否则加载占位会一直留在无障碍树里说「正在加载」", async () => {
    const onReady = vi.fn();
    render(<CodeEditor id="ed-ready-diff" code="const a = 2;" diffCode="const a = 1;" onReady={onReady} />);
    await waitFor(() => expect(onReady).toHaveBeenCalled());
  });

  it("普通编辑器同样报告就绪", async () => {
    const onReady = vi.fn();
    await act(async () => {
      render(<CodeEditor id="ed-ready-plain" code="const a = 1;" diffCode="" onReady={onReady} />);
    });
    await waitFor(() => expect(onReady).toHaveBeenCalled());
  });

  it("revealLine 在普通编辑器上滚动并选中整行", async () => {
    const ref = createRef<ComponentRef<typeof CodeEditor>>();
    await act(async () => {
      render(<CodeEditor ref={ref} id="ed-reveal" code={"a\nb\nc"} diffCode="" />);
    });
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    act(() => ref.current?.revealLine(2));
    const instance = h.create.mock.results[0].value;
    expect(instance.revealLineInCenter).toHaveBeenCalledWith(2);
    expect(instance.setSelection).toHaveBeenCalled();
  });

  it("revealLine 在 diff 预览里定位到修改侧——诊断说的是新版本的那一行", async () => {
    const ref = createRef<ComponentRef<typeof CodeEditor>>();
    render(<CodeEditor ref={ref} id="ed-reveal-diff" code={"a\nb"} diffCode={"a"} />);
    await waitFor(() => expect(h.createDiffEditor).toHaveBeenCalled());
    act(() => ref.current?.revealLine(2));
    const modified = (h.createDiffEditor.mock.results[0].value as any).__modified;
    expect(modified.revealLineInCenter).toHaveBeenCalledWith(2);
  });
});
