import { useEffect, useMemo, useState } from "react";
import type { ResourceClient } from "@App/app/service/service_worker/client";

export interface EditorExtraLibDefaults {
  addExtraLib(content: string, filePath?: string): { dispose(): void };
}

type ExtraLibRegistration = {
  content: string;
  refs: number;
  disposable: { dispose(): void };
};

const registrations = new WeakMap<EditorExtraLibDefaults, Map<string, ExtraLibRegistration>>();

function definitionFilePath(url: string): string {
  const parsed = new URL(url);
  const identity = Array.from(new TextEncoder().encode(parsed.href), (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  );
  const name = parsed.pathname.slice(parsed.pathname.lastIndexOf("/") + 1) || "index";
  const filename = name.endsWith(".d.ts") ? name : `${name}.d.ts`;
  return `file:///scriptcat/remote-definitions/${identity}/${filename}`;
}

// Monaco 语言默认项是全局的；引用计数可保护共享声明，但不能隔离标签页。
function acquireExtraLib(defaults: EditorExtraLibDefaults, filePath: string, content: string): () => void {
  let byPath = registrations.get(defaults);
  if (!byPath) {
    byPath = new Map();
    registrations.set(defaults, byPath);
  }
  const existing = byPath.get(filePath);
  if (existing && existing.content !== content) {
    throw new Error(`Conflicting remote definition content for ${filePath}`);
  }
  if (existing) {
    existing.refs++;
  } else {
    byPath.set(filePath, { content, refs: 1, disposable: defaults.addExtraLib(content, filePath) });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const registration = byPath.get(filePath);
    if (!registration || --registration.refs > 0) return;
    byPath.delete(filePath);
    registration.disposable.dispose();
  };
}

export function useRemoteDefinitionLibraries(
  uuid: string | undefined,
  definitions: string[],
  resourceClient: Pick<ResourceClient, "getScriptDefinitionLibraries">,
  defaults: readonly EditorExtraLibDefaults[],
  enabled: boolean
): Error | null {
  const definitionsKey = JSON.stringify(definitions);
  const definitionSnapshot = useMemo(() => JSON.parse(definitionsKey) as string[], [definitionsKey]);
  const requestKey = `${uuid ?? ""}\u0000${definitionsKey}\u0000${enabled}`;
  const [loadState, setLoadState] = useState<{ requestKey: string; error: Error | null }>({
    requestKey: "",
    error: null,
  });

  useEffect(() => {
    if (!enabled || definitionSnapshot.length === 0) return;

    let active = true;
    let releases: Array<() => void> = [];
    void resourceClient
      .getScriptDefinitionLibraries(uuid, definitionSnapshot)
      .then((libraries) => {
        if (!active) return;
        const acquired: Array<() => void> = [];
        try {
          for (const library of libraries) {
            const filePath = definitionFilePath(library.url);
            for (const languageDefaults of defaults) {
              acquired.push(acquireExtraLib(languageDefaults, filePath, library.content));
            }
          }
          releases = acquired;
          setLoadState({ requestKey, error: null });
        } catch (reason) {
          acquired.forEach((release) => release());
          throw reason;
        }
      })
      .catch((reason: unknown) => {
        if (active) {
          setLoadState({
            requestKey,
            error: reason instanceof Error ? reason : new Error(String(reason)),
          });
        }
      });

    return () => {
      active = false;
      releases.forEach((release) => release());
    };
  }, [defaults, definitionSnapshot, enabled, requestKey, resourceClient, uuid]);

  return loadState.requestKey === requestKey ? loadState.error : null;
}
