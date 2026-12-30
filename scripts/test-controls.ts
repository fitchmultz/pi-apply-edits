import type { Rule, Scope } from "eslint";
import {
  bindingValue,
  isUnshadowedGlobal,
  transparentExpression,
  type ExpressionView,
} from "./node-test-bindings.ts";
import { referencesSafe } from "./node-test-arrays.ts";
import {
  assertionCall,
  ownsAssertions,
  proves,
  regionExits,
  type ResolvedCallEvent,
  type FlowSummary,
  type ResolvedFunctionFlow,
  type ConditionalControl,
  type AssertionContext,
  type AssertionHelper,
} from "./test-flow.ts";

export interface ControlView extends ExpressionView {
  readonly init?: ControlView | null | undefined;
  readonly test?: ControlView | null | undefined;
  readonly discriminant?: ControlView | undefined;
  readonly left?: ControlView | undefined;
  readonly right?: ControlView | undefined;
  readonly operator?: string | undefined;
  readonly consequent?: ControlView | readonly ExpressionView[] | undefined;
  readonly alternate?: ControlView | null | undefined;
  readonly block?: ControlView | undefined;
  readonly handler?: ControlView | null | undefined;
  readonly finalizer?: ExpressionView | null | undefined;
  readonly cases?: readonly ControlView[] | undefined;
  readonly expression?: ControlView | boolean | undefined;
  readonly elements?: readonly (ControlView | null)[] | undefined;
  readonly body?: ExpressionView | readonly ExpressionView[] | undefined;
  readonly callee?: ControlView | undefined;
  readonly arguments?: readonly ControlView[] | undefined;
  readonly argument?: ControlView | null | undefined;
}
export interface ControlFacts {
  readonly controls: readonly ConditionalControl[];
  readonly conditional: boolean;
  readonly catches: readonly number[];
  readonly finalizers: readonly number[];
}

export function controlFacts(
  scope: Scope.Scope,
  context: Rule.RuleContext,
  nodes: readonly ControlView[],
  source: string,
  range: readonly [number, number],
): ControlFacts {
  const controls: ConditionalControl[] = [];
  let conditional = false;
  const catches: number[] = [];
  const finalizers: number[] = [];
  for (const node of nodes) {
    if (!inUnconditionalPart(node, range)) {
      const control = conditionalControl(scope, context, node, source, range[0]);
      if (control !== undefined) {
        controls.push(control);
      }
      if (
        [
          "IfStatement",
          "ConditionalExpression",
          "LogicalExpression",
          "SwitchCase",
          "CatchClause",
        ].includes(node.type)
      ) {
        conditional = true;
      }
    }
    if (swallowedByTry(node, range)) {
      catches.push(branchRange(node.handler?.body)?.[0] ?? -1);
    }
    const finalizer = overridingFinalizer(node, range);
    if (finalizer !== undefined) {
      finalizers.push(finalizer);
    }
  }
  return { controls, conditional, catches, finalizers };
}

function inUnconditionalPart(node: ControlView, range: readonly [number, number]): boolean {
  switch (node.type) {
    case "IfStatement":
    case "ConditionalExpression":
    case "WhileStatement":
      return contains(node.test?.range, range);
    case "LogicalExpression":
      return contains(node.left?.range, range);
    case "ForOfStatement":
    case "ForInStatement":
      return contains(node.right?.range, range);
    case "ForStatement":
      return contains(node.init?.range, range) || contains(node.test?.range, range);
    case "SwitchStatement":
      return contains(node.discriminant?.range, range);
    default:
      return false;
  }
}

function overridingFinalizer(
  node: ControlView,
  range: readonly [number, number],
): number | undefined {
  const finalizer = node.finalizer?.range;
  return node.type === "TryStatement" && finalizer !== undefined && !contains(finalizer, range)
    ? finalizer[0]
    : undefined;
}

export function nonemptyLiteral(
  scope: Scope.Scope,
  context: Rule.RuleContext,
  node: ControlView | undefined,
  seen: ReadonlySet<unknown> = new Set(),
  shared = false,
): boolean {
  if (node === undefined || seen.has(node)) {
    return false;
  }
  const visited = new Set(seen).add(node);
  const expression = transparentExpression(node);
  if (expression !== undefined) {
    return nonemptyLiteral(scope, context, expression, visited, shared);
  }
  if (node.type === "Identifier" && node.name !== undefined) {
    return identifierNonempty(scope, context, node, visited, shared);
  }
  if (freshArrayIterator(node, shared)) {
    return nonemptyLiteral(scope, context, node.callee?.object, visited);
  }
  if (node.type !== "ArrayExpression" || node.elements === undefined) {
    return false;
  }
  return node.elements.some(
    (element) =>
      element === null ||
      element.type !== "SpreadElement" ||
      nonemptyLiteral(scope, context, element.argument ?? undefined, visited),
  );
}

function identifierNonempty(
  scope: Scope.Scope,
  context: Rule.RuleContext,
  node: ControlView,
  visited: ReadonlySet<unknown>,
  shared: boolean,
): boolean {
  const name = node.name;
  if (name === undefined) {
    return false;
  }
  const declaration = bindingValue(scope, name);
  if (
    declaration === undefined ||
    isExportedBinding(declaration.scope, name, context) ||
    !referencesSafe(declaration.scope, name, context, visited)
  ) {
    return false;
  }
  const reused = shared || hasOtherReads(declaration.scope, name, node);
  return nonemptyLiteral(declaration.scope, context, declaration.value, visited, reused);
}

function isExportedBinding(
  scope: Scope.Scope,
  name: string,
  context: Rule.RuleContext,
  seen: ReadonlySet<unknown> = new Set(),
): boolean {
  const variable = scope.set.get(name);
  if (variable === undefined || seen.has(variable)) {
    return false;
  }
  const visited = new Set(seen).add(variable);
  const hasExportAncestor = (
    node: Parameters<Rule.RuleContext["sourceCode"]["getAncestors"]>[0],
  ): boolean =>
    context.sourceCode
      .getAncestors(node)
      .some(
        (ancestor) =>
          ancestor.type === "ExportNamedDeclaration" ||
          ancestor.type === "ExportDefaultDeclaration",
      );
  if (
    variable.defs.some((def) => hasExportAncestor(def.name)) ||
    variable.references.some((ref) => hasExportAncestor(ref.identifier))
  ) {
    return true;
  }
  return variable.references.some((ref) => {
    if (ref.init) {
      return false;
    }
    const parent = context.sourceCode.getAncestors(ref.identifier).at(-1);
    return (
      parent?.type === "VariableDeclarator" &&
      parent.id.type === "Identifier" &&
      isExportedBinding(context.sourceCode.getScope(parent), parent.id.name, context, visited)
    );
  });
}

function hasOtherReads(scope: Scope.Scope, name: string, node: ControlView): boolean {
  const references = scope.set.get(name)?.references;
  return references?.some((ref) => !ref.init && ref.identifier !== node) === true;
}

// Another reference can exhaust an iterator (e.g. [...rows]), but not an array.
function freshArrayIterator(node: ControlView, shared: boolean): boolean {
  return (
    !shared &&
    node.type === "CallExpression" &&
    node.callee?.type === "MemberExpression" &&
    node.callee.computed !== true &&
    ["entries", "values"].includes(node.callee.property?.name ?? "") &&
    node.arguments?.length === 0
  );
}

function conditionalControl(
  scope: Scope.Scope,
  context: Rule.RuleContext,
  node: ControlView,
  source: string,
  offset: number,
): ConditionalControl | undefined {
  if (node.type === "IfStatement") {
    return ifControl(scope, node, source, offset);
  }
  if (node.type === "SwitchStatement") {
    return switchControl(node);
  }
  if (optionalBoundary(scope, context, node)) {
    return { parts: [], exhaustive: false };
  }
  return;
}

function optionalBoundary(
  scope: Scope.Scope,
  context: Rule.RuleContext,
  node: ControlView,
): boolean {
  if (node.type === "ForOfStatement") {
    return !nonemptyLiteral(scope, context, node.right);
  }
  return [
    "ForStatement",
    "ForInStatement",
    "WhileStatement",
    "ConditionalExpression",
    "LogicalExpression",
  ].includes(node.type);
}

function swallowedByTry(node: ControlView, range: readonly [number, number]): boolean {
  return (
    node.type === "TryStatement" &&
    node.handler !== undefined &&
    node.handler !== null &&
    contains(node.block?.range, range)
  );
}

function switchControl(node: ControlView): ConditionalControl {
  const cases = node.cases ?? [];
  return {
    parts: cases.flatMap((branch) => (branch.range === undefined ? [] : [branch.range[0]])),
    exhaustive: cases.some((branch) => branch.test === null),
  };
}

function contains(
  outer: readonly [number, number] | undefined,
  inner: readonly [number, number],
): boolean {
  return outer !== undefined && inner[0] >= outer[0] && inner[1] <= outer[1];
}
function ifControl(
  scope: Scope.Scope,
  node: ControlView,
  source: string,
  offset: number,
): ConditionalControl {
  const consequent = branchRange(node.consequent)?.[0];
  const alternate = node.alternate?.range?.[0];

  const compared = comparison(scope, node, source, offset);
  return {
    parts: [consequent, alternate].filter((part): part is number => part !== undefined),
    exhaustive: consequent !== undefined && alternate !== undefined,
    guard: node.range?.[0],
    compared,
  };
}

function branchRange(node: ControlView["consequent"]): readonly [number, number] | undefined {
  return node !== undefined && "type" in node ? node.range : undefined;
}

function comparison(
  scope: Scope.Scope,
  node: ControlView,
  source: string,
  offset: number,
): readonly [string, string] | undefined {
  const test = node.test;
  if (test?.type !== "BinaryExpression" || test.operator !== "===") {
    return;
  }
  if (offset >= (node.alternate?.range?.[0] ?? Infinity)) {
    return;
  }
  return comparedValues(scope, test, source);
}

function isPrimitiveLiteral(scope: Scope.Scope, node: ExpressionView | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "Identifier") {
    return node.name === "undefined" && isUnshadowedGlobal(scope, "undefined");
  }
  if (node.type !== "Literal") {
    return false;
  }
  return (
    !(typeof node.value === "number" && Number.isNaN(node.value)) &&
    !(node.value instanceof RegExp) &&
    !("regex" in node && node.regex !== undefined)
  );
}

function comparedValues(
  scope: Scope.Scope,
  test: ControlView,
  source: string,
): readonly [string, string] | undefined {
  if (
    !stableOperand(test.left) ||
    !stableOperand(test.right) ||
    (!isPrimitiveLiteral(scope, test.left) && !isPrimitiveLiteral(scope, test.right))
  ) {
    return;
  }
  const left = test.left?.range;
  const right = test.right?.range;
  if (left === undefined || right === undefined) {
    return;
  }
  return [source.slice(left[0], left[1]), source.slice(right[0], right[1])];
}

// ponytail: calls and accessors need saved-value snapshots; richer proof requires effect analysis.
export function stableOperand(node: ExpressionView | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "Identifier") {
    return node.name !== "NaN";
  }
  if (node.type === "Literal") {
    return (
      !(typeof node.value === "number" && Number.isNaN(node.value)) &&
      !(node.value instanceof RegExp) &&
      !("regex" in node && node.regex !== undefined)
    );
  }
  return node.type === "ThisExpression";
}

function isNonNaNLiteralText(value: string): boolean {
  return /^(?:["'.\d]|true$|false$|null$|undefined$)/u.test(value);
}

export function failClosed(
  event: ResolvedCallEvent,
  flow: ResolvedFunctionFlow,
  source: string,
  helpers: readonly AssertionHelper[],
): boolean {
  return (
    !event.caught &&
    event.controls.length > 0 &&
    event.controls.every(
      (control) =>
        control.compared !== undefined &&
        control.guard !== undefined &&
        flow.segments
          .flatMap((segment) => segment.events)
          .some((prior) => hardDiscriminator(prior, control, source, helpers)),
    )
  );
}
function hardDiscriminator(
  prior: ResolvedCallEvent,
  control: ConditionalControl,
  source: string,
  helpers: readonly AssertionHelper[],
): boolean {
  if (
    prior.caught ||
    prior.conditional ||
    prior.controls.length > 0 ||
    !prior.stableArguments ||
    !assertionCall(prior, helpers) ||
    control.compared === undefined ||
    control.guard === undefined
  ) {
    return false;
  }
  const method =
    prior.suffix.length > 0
      ? prior.suffix.slice(prior.suffix.lastIndexOf(".") + 1)
      : prior.binding.name;
  return (
    strictEquality(prior, method) &&
    !control.compared.includes("NaN") &&
    control.compared.some(isNonNaNLiteralText) &&
    prior.arguments[0] === control.compared[0] &&
    prior.arguments[1] === control.compared[1] &&
    source.slice(prior.end, control.guard).trim() === ";"
  );
}

function strictEquality(prior: ResolvedCallEvent, method: string): boolean {
  return (
    method === "strictEqual" ||
    (method === "equal" &&
      (prior.binding.source === "node:assert/strict" ||
        prior.binding.name === "strict" ||
        prior.suffix.startsWith(".strict.")))
  );
}

export function exhaustive(
  event: ResolvedCallEvent,
  flow: ResolvedFunctionFlow,
  summaries: ReadonlyMap<number, FlowSummary>,
  context: AssertionContext,
): boolean {
  return (
    !event.caught &&
    event.controls.length > 0 &&
    event.controls.every(
      (control) =>
        control.exhaustive &&
        control.parts.every((start) => {
          const region = flow.regions.find((candidate) => candidate.start === start);
          if (region === undefined) {
            return false;
          }
          return proves(
            { ...flow, returns: regionExits(region, flow.returnSites) },
            (candidate) =>
              candidate.offset >= region.start &&
              candidate.offset <= region.end &&
              ownsAssertions(candidate, summaries, context),
          );
        }),
    )
  );
}
