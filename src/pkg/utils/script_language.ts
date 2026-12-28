import type { SCMetadata } from "@App/app/repo/metadata";
import { parseMetadata } from "./script_metadata";

export const SUPPORTED_SCRIPT_LANGUAGE_VALUES = ["typescript"] as const;
export type SupportedScriptLanguage = (typeof SUPPORTED_SCRIPT_LANGUAGE_VALUES)[number];
export type ScriptLanguage = "javascript" | SupportedScriptLanguage;

export type ScriptLanguageClassification =
  | { language: "javascript" }
  | { language: "typescript" }
  | { language: "unsupported"; value: string };

export function classifyScriptLanguage(metadata: SCMetadata): ScriptLanguageClassification {
  const language = metadata.language?.[0];
  if (language === undefined) return { language: "javascript" };
  if ((SUPPORTED_SCRIPT_LANGUAGE_VALUES as readonly string[]).includes(language)) {
    return { language: language as SupportedScriptLanguage };
  }
  return { language: "unsupported", value: language };
}

export function classifyScriptSourceLanguage(code: string): ScriptLanguageClassification {
  return classifyScriptLanguage(parseMetadata(code) || {});
}
