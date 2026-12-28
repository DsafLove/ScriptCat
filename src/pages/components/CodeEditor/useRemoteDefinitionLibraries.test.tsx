import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ResourceDefinitionLibrary } from "@App/app/repo/resource";
import type { ResourceClient } from "@App/app/service/service_worker/client";
import { useRemoteDefinitionLibraries, type EditorExtraLibDefaults } from "./useRemoteDefinitionLibraries";

function makeDefaults() {
  const disposable = { dispose: vi.fn() };
  const defaults: EditorExtraLibDefaults = {
    addExtraLib: vi.fn(() => disposable),
  };
  return { defaults, disposable };
}

function clientWith(result: Promise<ResourceDefinitionLibrary[]>) {
  return {
    getScriptDefinitionLibraries: vi.fn<ResourceClient["getScriptDefinitionLibraries"]>(() => result),
  } satisfies Pick<ResourceClient, "getScriptDefinitionLibraries">;
}

describe("useRemoteDefinitionLibraries", () => {
  it("loads and disposes declarations for a transient preview", async () => {
    const url = "https://example.com/preview.d.ts";
    const resourceClient = clientWith(Promise.resolve([{ url, content: "declare const preview: string;" }]));
    const { defaults, disposable } = makeDefaults();
    const languageDefaults = [defaults];
    const hook = renderHook(() =>
      useRemoteDefinitionLibraries(undefined, [url], resourceClient, languageDefaults, true)
    );

    await act(async () => {});
    expect(resourceClient.getScriptDefinitionLibraries).toHaveBeenCalledWith(undefined, [url]);
    expect(defaults.addExtraLib).toHaveBeenCalledOnce();
    hook.unmount();
    expect(disposable.dispose).toHaveBeenCalledOnce();
  });

  it("uses distinct declaration filenames for full URLs, including protocol and query", async () => {
    const urls = [
      "http://example.com/a.d.ts",
      "https://example.com/a.d.ts",
      "https://example.com/a.d.ts?v=one",
      "https://example.com/a.d.ts?v=two",
      "https://example.com/no-extension",
      "https://example.com/script.ts",
    ];
    const resourceClient = clientWith(Promise.resolve(urls.map((url) => ({ url, content: `// ${url}` }))));
    const { defaults } = makeDefaults();
    const languageDefaults = [defaults];
    const hook = renderHook(() =>
      useRemoteDefinitionLibraries("script-a", urls, resourceClient, languageDefaults, true)
    );

    await act(async () => {});
    const calls = vi.mocked(defaults.addExtraLib).mock.calls;
    const paths = calls.map(([, path]) => path);
    expect(paths).toHaveLength(urls.length);
    expect(new Set(paths).size).toBe(urls.length);
    expect(paths.every((path) => path?.endsWith(".d.ts"))).toBe(true);
    hook.unmount();
  });

  it("shares identical libraries across mounted tabs and disposes after the last tab closes", async () => {
    const library = { url: "https://example.com/types.d.ts", content: "declare const remoteType: string;" };
    const { defaults, disposable } = makeDefaults();
    const resourceClient = clientWith(Promise.resolve([library]));
    const languageDefaults = [defaults];
    const useDefinitions = (uuid: string) =>
      useRemoteDefinitionLibraries(uuid, [library.url], resourceClient, languageDefaults, true);
    const first = renderHook(() => useDefinitions("script-a"));
    const second = renderHook(() => useDefinitions("script-b"));

    await waitFor(() => expect(defaults.addExtraLib).toHaveBeenCalledTimes(1));
    first.unmount();
    expect(disposable.dispose).not.toHaveBeenCalled();
    second.unmount();

    expect(disposable.dispose).toHaveBeenCalledTimes(1);
  });

  it("ignores an older response after script metadata changes", async () => {
    let resolveOld!: (libraries: ResourceDefinitionLibrary[]) => void;
    let resolveNew!: (libraries: ResourceDefinitionLibrary[]) => void;
    const oldRequest = new Promise<ResourceDefinitionLibrary[]>((resolve) => {
      resolveOld = resolve;
    });
    const newRequest = new Promise<ResourceDefinitionLibrary[]>((resolve) => {
      resolveNew = resolve;
    });
    const resourceClient = {
      getScriptDefinitionLibraries: vi.fn<ResourceClient["getScriptDefinitionLibraries"]>((uuid) =>
        uuid === "old" ? oldRequest : newRequest
      ),
    } satisfies Pick<ResourceClient, "getScriptDefinitionLibraries">;
    const { defaults } = makeDefaults();
    const languageDefaults = [defaults];
    const hook = renderHook(
      ({ uuid, definitions }: { uuid: string; definitions: string[] }) =>
        useRemoteDefinitionLibraries(uuid, definitions, resourceClient, languageDefaults, true),
      { initialProps: { uuid: "old", definitions: ["https://example.com/old.d.ts"] } }
    );

    hook.rerender({ uuid: "new", definitions: ["https://example.com/new.d.ts"] });
    await act(async () => {
      resolveNew([{ url: "https://example.com/new.d.ts", content: "declare const fresh: string;" }]);
    });
    await act(async () => {
      resolveOld([{ url: "https://example.com/old.d.ts", content: "declare const stale: string;" }]);
    });

    expect(defaults.addExtraLib).toHaveBeenCalledTimes(1);
    expect(defaults.addExtraLib).toHaveBeenCalledWith(
      "declare const fresh: string;",
      expect.stringContaining("new.d.ts")
    );
    hook.unmount();
  });

  it("returns definition load failures to the editor caller", async () => {
    const resourceClient = {
      getScriptDefinitionLibraries: vi
        .fn<ResourceClient["getScriptDefinitionLibraries"]>()
        .mockRejectedValue(new Error("definition fetch failed")),
    } satisfies Pick<ResourceClient, "getScriptDefinitionLibraries">;
    const { defaults } = makeDefaults();
    const languageDefaults = [defaults];
    const hook = renderHook(() =>
      useRemoteDefinitionLibraries(
        "script-a",
        ["https://example.com/types.d.ts"],
        resourceClient,
        languageDefaults,
        true
      )
    );

    await waitFor(() => expect(hook.result.current?.message).toBe("definition fetch failed"));
    expect(defaults.addExtraLib).not.toHaveBeenCalled();
  });
});
