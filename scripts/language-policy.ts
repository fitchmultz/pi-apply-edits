import { dirname, resolve, relative } from "node:path";
import { parseSync, Visitor, type Expression } from "oxc-parser";
import type { PolicyFinding } from "./suppression-policy.ts";

export function checkLanguageScope(
  path: string,
  project: { readonly assigned: boolean; readonly checkJs: boolean },
): readonly PolicyFinding[] {
  if (!/\.[cm]?[jt]sx?$/u.test(path)) {
    return [];
  }
  if (!project.assigned) {
    return [
      { path, line: 1, message: "Maintained source must belong to a checked compiler project" },
    ];
  }
  if (/\.[cm]?jsx?$/u.test(path) && !project.checkJs) {
    return [
      {
        path,
        line: 1,
        message:
          "Maintained JavaScript requires project-wide allowJs and checkJs (standard section 4.2)",
      },
    ];
  }
  return [];
}

function testOnly(path: string): boolean {
  return (
    /(?:^|[/\\])(?:__tests__|tests?|test-support|test-fixtures)[/\\]/u.test(path) ||
    /\.(?:test|spec|test-fixtures|test-support)\.[cm]?[jt]sx?$/u.test(path) ||
    /\.(?:test|spec)-d\.[cm]?ts$/u.test(path)
  );
}

function runtimeSource(path: string): boolean {
  return path.startsWith("src/") || path.startsWith("extensions/") || path.startsWith("roam/");
}

const SPREAD_ARRAY_METHODS = new Set(["push", "unshift"]);
const SPREAD_MATH_METHODS = new Set(["min", "max"]);

function unwrapTransparent(node: Expression): Expression {
  let current = node;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "ChainExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSTypeAssertion"
  ) {
    current = current.expression;
  }
  return current;
}

function staticStringValue(node: Expression): string | undefined {
  const value = unwrapTransparent(node);
  if (value.type === "Literal" && typeof value.value === "string") {
    return value.value;
  }
  if (value.type === "TemplateLiteral" && value.expressions.length === 0) {
    return value.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

function staticMemberName(callee: Expression): string | undefined {
  if (callee.type !== "MemberExpression") {
    return undefined;
  }
  if (!callee.computed) {
    return callee.property.type === "Identifier" ? callee.property.name : undefined;
  }
  return staticStringValue(callee.property);
}

function isMathObject(node: Expression): boolean {
  const target = unwrapTransparent(node);
  if (target.type === "Identifier" && target.name === "Math") {
    return true;
  }
  if (target.type !== "MemberExpression" || staticMemberName(target) !== "Math") {
    return false;
  }
  const owner = unwrapTransparent(target.object);
  return owner.type === "Identifier" && owner.name === "globalThis";
}

function isUnboundedSpreadTarget(callee: Expression): boolean {
  let target = unwrapTransparent(callee);
  if (target.type === "MemberExpression" && staticMemberName(target) === "call") {
    target = unwrapTransparent(target.object);
  }
  const name = staticMemberName(target);
  if (target.type !== "MemberExpression" || name === undefined) {
    return false;
  }
  if (SPREAD_ARRAY_METHODS.has(name)) {
    return true;
  }
  return SPREAD_MATH_METHODS.has(name) && isMathObject(target.object);
}

export function checkSourceProfiles(path: string, source: string): readonly PolicyFinding[] {
  if (testOnly(path)) {
    return [];
  }
  const findings: PolicyFinding[] = [];
  const checkSpreads = runtimeSource(path);
  const inspect = (specifier: string, start: number): void => {
    if (
      specifier.startsWith(".") &&
      testOnly(relative(process.cwd(), resolve(dirname(path), specifier)))
    ) {
      findings.push({
        path,
        line: source.slice(0, start).split("\n").length,
        message:
          "Production source cannot depend on test-only support; move shared code to production coverage",
      });
    }
  };
  new Visitor({
    ImportDeclaration(node) {
      inspect(node.source.value, node.start);
    },
    ExportNamedDeclaration(node) {
      if (node.source !== null) {
        inspect(node.source.value, node.start);
      }
    },
    ExportAllDeclaration(node) {
      inspect(node.source.value, node.start);
    },
    ImportExpression(node) {
      const specifier = staticStringValue(node.source);
      if (specifier !== undefined) {
        inspect(specifier, node.start);
      }
    },
    CallExpression(node) {
      if (
        checkSpreads &&
        isUnboundedSpreadTarget(node.callee) &&
        node.arguments.some((argument) => argument.type === "SpreadElement")
      ) {
        findings.push({
          path,
          line: source.slice(0, node.start).split("\n").length,
          message:
            "Runtime source cannot spread arguments into push/unshift/Math.min/Math.max; use a loop to stay stack-safe",
        });
      }
    },
  }).visit(parseSync(path, source).program);
  return findings;
}
