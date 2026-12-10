import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

/** Exact source-line checks complement ast-grep's structural comment adjacency. */
export function unmarkedTestWaits(source: string): number[] {
  const file = ts.createSourceFile("test.ts", source, ts.ScriptTarget.Latest, true);
  const markedLines = new Set<number>();
  const markComments = (node: ts.Node): void => {
    for (const range of ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []) {
      const text = source.slice(range.pos, range.end);
      if (/^\/\/ wall-clock: \S/.test(text))
        markedLines.add(file.getLineAndCharacterOfPosition(range.pos).line);
    }
    for (const range of ts.getTrailingCommentRanges(source, node.getEnd()) ?? []) {
      const text = source.slice(range.pos, range.end);
      if (/^\/\/ wall-clock: \S/.test(text))
        markedLines.add(file.getLineAndCharacterOfPosition(range.pos).line);
    }
    ts.forEachChild(node, markComments);
  };
  markComments(file);
  const timerAliases = new Set<string>();
  const promiseNamespaces = new Set<string>();
  const timerNamespaces = new Set<string>();
  const waits: number[] = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const module = statement.moduleSpecifier.text;
    if (!/^(?:node:)?timers(?:\/promises)?$/.test(module)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      (module.endsWith("/promises") ? promiseNamespaces : timerNamespaces).add(bindings.name.text);
    }
    if (module.endsWith("/promises") && bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if ((binding.propertyName ?? binding.name).text === "setTimeout")
          timerAliases.add(binding.name.text);
      }
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : "";
      const expression = node.expression;
      const namespaceTimer =
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === "setTimeout" &&
        ((ts.isIdentifier(expression.expression) &&
          promiseNamespaces.has(expression.expression.text)) ||
          (ts.isPropertyAccessExpression(expression.expression) &&
            expression.expression.name.text === "promises" &&
            ts.isIdentifier(expression.expression.expression) &&
            timerNamespaces.has(expression.expression.expression.text)));
      let promiseTimer = namespaceTimer;
      if (name === "setTimeout") {
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (ts.isNewExpression(parent) && parent.expression.getText(file) === "Promise") {
            promiseTimer = true;
            break;
          }
        }
      }
      if (name === "sleep" || name === "waitForTimeout" || timerAliases.has(name) || promiseTimer) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
        let marked = markedLines.has(line) || markedLines.has(line - 1);
        for (let parent = node.parent; parent && !marked; parent = parent.parent) {
          if (
            !ts.isExpressionStatement(parent) &&
            !ts.isVariableStatement(parent) &&
            !ts.isReturnStatement(parent)
          )
            continue;
          const start = file.getLineAndCharacterOfPosition(parent.getStart(file)).line;
          const end = file.getLineAndCharacterOfPosition(parent.getEnd()).line;
          marked = markedLines.has(start - 1) || markedLines.has(end);
        }
        if (!marked) waits.push(line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return waits;
}

function scan(directory: string): string[] {
  const findings: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!(directory === "app/e2e" && entry.name === "media")) findings.push(...scan(file));
    } else if (entry.name.endsWith(".ts")) {
      for (const line of unmarkedTestWaits(readFileSync(file, "utf8")))
        findings.push(`${file}:${line}`);
    }
  }
  return findings;
}

export function checkTestWallClock(): void {
  const findings = ["test", "app/test", "app/e2e", "evals/tests"].flatMap(scan);
  if (findings.length) {
    console.error(
      "Test waits need an observable condition, controlled clock, or // wall-clock: reason:\n" +
        findings.join("\n"),
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  checkTestWallClock();
}
