import * as ts from "typescript";
import { getMetadataStr } from "@App/pkg/utils/utils";
import { classifyScriptSourceLanguage } from "@App/pkg/utils/script_language";

export function prepareScriptSourceCode(name: string, uuid: string, code: string): string {
  const classification = classifyScriptSourceLanguage(code);
  if (classification.language === "javascript") return code;
  if (classification.language === "unsupported") {
    throw new Error(`Unsupported userscript language "${classification.value}" for "${name}" (${uuid})`);
  }

  const fileName = `${name}.user.ts`;
  const result = ts.transpileModule(code, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
      removeComments: false,
      noEmitOnError: true,
      alwaysStrict: false,
      ignoreDeprecations: "6.0",
    },
  });
  const errors = (result.diagnostics || []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (errors.length) {
    const formatted = errors.map((diagnostic) => {
      const location =
        diagnostic.file && diagnostic.start !== undefined
          ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
          : undefined;
      const position = location ? `:${location.line + 1}:${location.character + 1}` : "";
      return `${fileName}${position}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
    });
    throw new Error(`Failed to transpile TypeScript userscript "${name}" (${uuid}):\n${formatted.join("\n")}`);
  }

  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const moduleStatement = sourceFile.statements.find(
    (statement) =>
      ts.isImportDeclaration(statement) ||
      (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement) ||
      (ts.canHaveModifiers(statement) &&
        ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
  );
  if (moduleStatement) {
    const location = sourceFile.getLineAndCharacterOfPosition(moduleStatement.getStart(sourceFile));
    throw new Error(
      `Failed to transpile TypeScript userscript "${name}" (${uuid}): ${fileName}:${location.line + 1}:${location.character + 1}: modules are not supported`
    );
  }

  const metadata = getMetadataStr(code);
  return metadata && !getMetadataStr(result.outputText) ? `${metadata}\n${result.outputText}` : result.outputText;
}
