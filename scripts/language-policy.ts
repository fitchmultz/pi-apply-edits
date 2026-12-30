import { dirname, resolve, relative } from "node:path";
import {
  parseSync,
  Visitor,
  type Argument,
  type ArrayExpressionElement,
  type BindingPattern,
  type Directive,
  type Expression,
  type ModuleDeclaration,
  type ParamPattern,
  type Statement,
} from "oxc-parser";
import { isNegativeTypeTest } from "./lint-directives.ts";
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
    isNegativeTypeTest(path)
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

function isGlobalObject(
  node: Expression,
  name: string,
  isShadowed: (identifier: string) => boolean,
): boolean {
  const target = unwrapTransparent(node);
  if (target.type === "Identifier" && target.name === name) {
    return !isShadowed(name);
  }
  if (target.type !== "MemberExpression" || staticMemberName(target) !== name) {
    return false;
  }
  const owner = unwrapTransparent(target.object);
  return owner.type === "Identifier" && owner.name === "globalThis" && !isShadowed("globalThis");
}

function isUnboundedSpreadTarget(
  callee: Expression,
  isShadowed: (identifier: string) => boolean,
): boolean {
  const target = unwrapTransparent(callee);
  const name = staticMemberName(target);
  if (target.type !== "MemberExpression" || name === undefined) {
    return false;
  }
  if (SPREAD_ARRAY_METHODS.has(name)) {
    return true;
  }
  return SPREAD_MATH_METHODS.has(name) && isGlobalObject(target.object, "Math", isShadowed);
}

interface ReflectArgumentFacts {
  first: Expression | undefined;
  count: number;
  hasUnknownSpread: boolean;
}

function collectReflectArguments(
  items: readonly (Argument | ArrayExpressionElement)[],
  facts: ReflectArgumentFacts,
): void {
  for (const item of items) {
    if (item === null) {
      facts.count += 1;
      continue;
    }
    if (item.type !== "SpreadElement") {
      if (facts.count === 0 && !facts.hasUnknownSpread) {
        facts.first = item;
      }
      facts.count += 1;
      continue;
    }
    const spreadTarget = unwrapTransparent(item.argument);
    if (spreadTarget.type === "ArrayExpression") {
      collectReflectArguments(spreadTarget.elements, facts);
    } else {
      facts.hasUnknownSpread = true;
    }
  }
}

function isUnboundedReflectApply(
  args: readonly Argument[],
  isShadowed: (identifier: string) => boolean,
): boolean {
  const facts: ReflectArgumentFacts = { first: undefined, count: 0, hasUnknownSpread: false };
  collectReflectArguments(args, facts);
  return (
    facts.first !== undefined &&
    isUnboundedSpreadTarget(facts.first, isShadowed) &&
    (facts.count >= 3 || facts.hasUnknownSpread)
  );
}

function isUnboundedSpreadCall(
  callee: Expression,
  args: readonly Argument[],
  isShadowed: (identifier: string) => boolean,
): boolean {
  const target = unwrapTransparent(callee);
  const hasSpread = args.some((argument) => argument.type === "SpreadElement");
  if (hasSpread && isUnboundedSpreadTarget(target, isShadowed)) {
    return true;
  }
  if (target.type !== "MemberExpression") {
    return false;
  }
  const method = staticMemberName(target);
  if (method === "call") {
    return hasSpread && isUnboundedSpreadTarget(target.object, isShadowed);
  }
  if (method !== "apply") {
    return false;
  }
  if (isUnboundedSpreadTarget(target.object, isShadowed)) {
    return args.length >= 2 || hasSpread;
  }
  return (
    isGlobalObject(target.object, "Reflect", isShadowed) &&
    isUnboundedReflectApply(args, isShadowed)
  );
}

function addPatternBindings(pattern: BindingPattern | null | undefined, names: Set<string>): void {
  if (pattern === null || pattern === undefined) {
    return;
  }
  if (pattern.type === "Identifier") {
    names.add(pattern.name);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    addPatternBindings(pattern.left, names);
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      if (element?.type === "RestElement") {
        addPatternBindings(element.argument, names);
      } else {
        addPatternBindings(element, names);
      }
    }
    return;
  }
  for (const property of pattern.properties) {
    if (property.type === "RestElement") {
      addPatternBindings(property.argument, names);
    } else {
      addPatternBindings(property.value, names);
    }
  }
}

function addParamBindings(params: readonly ParamPattern[], names: Set<string>): void {
  for (const param of params) {
    if (param.type === "RestElement") {
      addPatternBindings(param.argument, names);
    } else if (param.type === "TSParameterProperty") {
      addPatternBindings(param.parameter, names);
    } else {
      addPatternBindings(param, names);
    }
  }
}

function addImportBindings(
  statement: Extract<ModuleDeclaration, { readonly type: "ImportDeclaration" }>,
  names: Set<string>,
): void {
  if (statement.importKind === "type") {
    return;
  }
  for (const specifier of statement.specifiers) {
    if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") {
      continue;
    }
    names.add(specifier.local.name);
  }
}

function addStatementBindings(
  statement: Directive | Statement | ModuleDeclaration,
  names: Set<string>,
): void {
  if (statement.type === "VariableDeclaration") {
    for (const declarator of statement.declarations) {
      addPatternBindings(declarator.id, names);
    }
    return;
  }
  if (
    (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") &&
    statement.id !== null
  ) {
    names.add(statement.id.name);
    return;
  }
  if (statement.type === "ImportDeclaration") {
    addImportBindings(statement, names);
    return;
  }
  if (statement.type === "ExportNamedDeclaration" && statement.declaration !== null) {
    addStatementBindings(statement.declaration, names);
    return;
  }
  if (
    statement.type === "ExportDefaultDeclaration" &&
    (statement.declaration.type === "FunctionDeclaration" ||
      statement.declaration.type === "ClassDeclaration") &&
    statement.declaration.id !== null
  ) {
    names.add(statement.declaration.id.name);
  }
}

function statementListBindings(
  statements: readonly (Directive | Statement | ModuleDeclaration)[],
): Set<string> {
  const names = new Set<string>();
  for (const statement of statements) {
    addStatementBindings(statement, names);
  }
  return names;
}

export function checkSourceProfiles(path: string, source: string): readonly PolicyFinding[] {
  if (testOnly(path)) {
    return [];
  }
  const findings: PolicyFinding[] = [];
  const checkSpreads = runtimeSource(path);
  const scopes: Set<string>[] = [];
  const isShadowed = (name: string): boolean => scopes.some((scope) => scope.has(name));
  const pushScope = (names: Set<string>): void => {
    scopes.push(names);
  };
  const popScope = (): void => {
    scopes.pop();
  };
  const pushFunctionScope = (
    id: { readonly name: string } | null | undefined,
    params: readonly ParamPattern[],
  ): void => {
    const names = new Set<string>();
    if (id !== null && id !== undefined) {
      names.add(id.name);
    }
    addParamBindings(params, names);
    pushScope(names);
  };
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
    Program(node) {
      pushScope(statementListBindings(node.body));
    },
    "Program:exit": popScope,
    BlockStatement(node) {
      pushScope(statementListBindings(node.body));
    },
    "BlockStatement:exit": popScope,
    StaticBlock(node) {
      pushScope(statementListBindings(node.body));
    },
    "StaticBlock:exit": popScope,
    SwitchStatement(node) {
      pushScope(statementListBindings(node.cases.flatMap((entry) => entry.consequent)));
    },
    "SwitchStatement:exit": popScope,
    FunctionDeclaration(node) {
      pushFunctionScope(node.id, node.params);
    },
    "FunctionDeclaration:exit": popScope,
    FunctionExpression(node) {
      pushFunctionScope(node.id, node.params);
    },
    "FunctionExpression:exit": popScope,
    ArrowFunctionExpression(node) {
      pushFunctionScope(undefined, node.params);
    },
    "ArrowFunctionExpression:exit": popScope,
    ClassExpression(node) {
      const names = new Set<string>();
      if (node.id !== null) {
        names.add(node.id.name);
      }
      pushScope(names);
    },
    "ClassExpression:exit": popScope,
    ForStatement(node) {
      const names = new Set<string>();
      if (node.init?.type === "VariableDeclaration") {
        addStatementBindings(node.init, names);
      }
      pushScope(names);
    },
    "ForStatement:exit": popScope,
    ForInStatement(node) {
      const names = new Set<string>();
      if (node.left.type === "VariableDeclaration") {
        addStatementBindings(node.left, names);
      }
      pushScope(names);
    },
    "ForInStatement:exit": popScope,
    ForOfStatement(node) {
      const names = new Set<string>();
      if (node.left.type === "VariableDeclaration") {
        addStatementBindings(node.left, names);
      }
      pushScope(names);
    },
    "ForOfStatement:exit": popScope,
    CatchClause(node) {
      const names = new Set<string>();
      addPatternBindings(node.param, names);
      pushScope(names);
    },
    "CatchClause:exit": popScope,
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
      if (checkSpreads && isUnboundedSpreadCall(node.callee, node.arguments, isShadowed)) {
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
