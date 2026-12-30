import type { Rule, Scope } from "eslint";
import { bindingValue, calleeBinding, transparentExpression } from "./node-test-bindings.ts";
import type { ControlView } from "./test-controls.ts";

interface ArrayView extends ControlView {
  readonly argument?: ControlView | null | undefined;
  readonly elements?: readonly (ArrayView | null)[] | undefined;
}

export function arrayLength(
  scope: Scope.Scope,
  node: ArrayView | undefined,
  seen: ReadonlySet<unknown> = new Set(),
): number | undefined {
  if (node === undefined || seen.has(node)) {
    return;
  }
  const visited = new Set(seen).add(node);
  const expression = transparentExpression(node);
  if (expression !== undefined) {
    return arrayLength(scope, expression, visited);
  }
  if (node.type === "Identifier" && node.name !== undefined) {
    const declaration = bindingValue(scope, node.name);
    return declaration === undefined
      ? undefined
      : arrayLength(declaration.scope, declaration.value, visited);
  }
  return node.type === "ArrayExpression"
    ? expandedLength(scope, node.elements ?? [], visited)
    : undefined;
}

function expandedLength(
  scope: Scope.Scope,
  elements: readonly (ArrayView | null)[],
  seen: ReadonlySet<unknown>,
): number | undefined {
  let length = 0;
  for (const element of elements) {
    const size =
      element?.type === "SpreadElement"
        ? arrayLength(scope, element.argument ?? undefined, seen)
        : 1;
    if (size === undefined) {
      return;
    }
    length += size;
  }
  return length;
}

// ponytail: Snapshot proof admits aggregate reads, aliases and spreads only;
// mutations or other escapes require element-flow analysis before restoring credit.
function arrayOrigin(
  scope: Scope.Scope,
  node: ControlView | undefined,
  seen: ReadonlySet<unknown> = new Set(),
): boolean {
  if (node === undefined || seen.has(node)) {
    return false;
  }
  if (node.type === "ArrayExpression") {
    return true;
  }
  const visited = new Set(seen).add(node);
  const expression = transparentExpression(node);
  if (expression !== undefined) {
    return arrayOrigin(scope, expression, visited);
  }
  if (node.type === "Identifier" && node.name !== undefined) {
    const declaration = bindingValue(scope, node.name);
    return declaration !== undefined && arrayOrigin(declaration.scope, declaration.value, visited);
  }
  return false;
}

export function arraySnapshotSafe(
  scope: Scope.Scope,
  node: ArrayView | undefined,
  context: Rule.RuleContext,
  seen: ReadonlySet<unknown> = new Set(),
): boolean {
  if (node === undefined || !arrayOrigin(scope, node)) {
    return true;
  }
  if (seen.has(node)) {
    return false;
  }
  const visited = new Set(seen).add(node);
  const expression = transparentExpression(node);
  if (expression !== undefined) {
    return arraySnapshotSafe(scope, expression, context, visited);
  }
  if (node.type === "ArrayExpression") {
    return spreadSnapshotsSafe(scope, node.elements ?? [], context, visited);
  }
  return identifierSnapshotSafe(scope, node, context, visited);
}

function identifierSnapshotSafe(
  scope: Scope.Scope,
  node: ArrayView,
  context: Rule.RuleContext,
  seen: ReadonlySet<unknown>,
): boolean {
  if (node.type !== "Identifier" || node.name === undefined) {
    return true;
  }
  const declaration = bindingValue(scope, node.name);
  return (
    declaration === undefined ||
    (referencesSafe(declaration.scope, node.name, context, seen) &&
      arraySnapshotSafe(declaration.scope, declaration.value, context, seen))
  );
}

function spreadSnapshotsSafe(
  scope: Scope.Scope,
  elements: readonly (ArrayView | null)[],
  context: Rule.RuleContext,
  seen: ReadonlySet<unknown>,
): boolean {
  return elements.every(
    (element) =>
      element?.type !== "SpreadElement" ||
      arraySnapshotSafe(scope, element.argument ?? undefined, context, seen),
  );
}

export function referencesSafe(
  scope: Scope.Scope,
  name: string,
  context: Rule.RuleContext,
  seen: ReadonlySet<unknown>,
): boolean {
  const variable = bindingValue(scope, name)?.scope.set.get(name);
  if (variable === undefined) {
    return false;
  }
  if (seen.has(variable)) {
    return true;
  }
  const visited = new Set(seen).add(variable);
  return variable.references.every((reference) => referenceSafe(context, reference, visited));
}

const transparentExpressions = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);

function referenceSafe(
  context: Rule.RuleContext,
  reference: Scope.Reference,
  seen: ReadonlySet<unknown>,
): boolean {
  if (reference.init) {
    return true;
  }
  if (reference.isWrite()) {
    return false;
  }
  const chain = context.sourceCode
    .getAncestors(reference.identifier)
    .filter((node) => !transparentExpressions.has(node.type));
  return referenceContextSafe(context, reference, chain, seen);
}

function referenceContextSafe(
  context: Rule.RuleContext,
  reference: Scope.Reference,
  chain: ReturnType<Rule.RuleContext["sourceCode"]["getAncestors"]>,
  seen: ReadonlySet<unknown>,
): boolean {
  const parent = chain.at(-1);
  if (parent?.type === "VariableDeclarator") {
    return (
      parent.id.type === "Identifier" &&
      referencesSafe(context.sourceCode.getScope(parent), parent.id.name, context, seen)
    );
  }
  if (parent?.type === "SpreadElement") {
    return true;
  }
  if (parent?.type === "MemberExpression") {
    return containsRange(parent.object, reference.identifier) && memberReferenceSafe(chain, parent);
  }
  if (parent?.type === "ForOfStatement" || parent?.type === "ForInStatement") {
    return containsRange(parent.right, reference.identifier);
  }
  return aggregateCallSafe(context, parent, reference);
}

function aggregateCallSafe(
  context: Rule.RuleContext,
  parent: ReturnType<Rule.RuleContext["sourceCode"]["getAncestors"]>[number] | undefined,
  reference: Scope.Reference,
): boolean {
  return (
    parent?.type === "CallExpression" &&
    aggregateArgument(
      calleeBinding(context.sourceCode.getScope(parent), parent.callee),
      parent.arguments[0]?.range,
      reference.identifier.range,
    )
  );
}

function aggregateArgument(
  resolved: ReturnType<typeof calleeBinding>,
  argument: readonly [number, number] | undefined,
  reference: readonly [number, number] | undefined,
): boolean {
  return (
    resolved.binding.kind === "native" &&
    /^\.(?:all|allSettled|any|race)$/u.test(resolved.suffix) &&
    argument !== undefined &&
    reference !== undefined &&
    reference[0] >= argument[0] &&
    reference[1] <= argument[1]
  );
}

const mutatingArrayMethods = new Set([
  "copyWithin",
  "fill",
  "pop",
  "push",
  "reverse",
  "shift",
  "sort",
  "splice",
  "unshift",
]);

type AstNode = ReturnType<Rule.RuleContext["sourceCode"]["getAncestors"]>[number];

function containsRange(
  outer: { readonly range?: readonly [number, number] | undefined } | null | undefined,
  inner: { readonly range?: readonly [number, number] | undefined } | null | undefined,
): boolean {
  return (
    outer?.range !== undefined &&
    inner?.range !== undefined &&
    inner.range[0] >= outer.range[0] &&
    inner.range[1] <= outer.range[1]
  );
}

function staticMemberName(member: AstNode): string | undefined {
  if (member.type !== "MemberExpression") {
    return;
  }
  if (member.computed) {
    return member.property.type === "Literal" && typeof member.property.value === "string"
      ? member.property.value
      : undefined;
  }
  return member.property.type === "Identifier" ? member.property.name : undefined;
}

function isPatternTarget(node: AstNode | undefined, member: AstNode): boolean {
  if (node === undefined) {
    return false;
  }
  if (
    node.type === "ArrayPattern" ||
    node.type === "ObjectPattern" ||
    node.type === "RestElement"
  ) {
    return true;
  }
  if (node.type === "Property") {
    return containsRange(node.value, member);
  }
  return node.type === "AssignmentPattern" && containsRange(node.left, member);
}

function assignmentTarget(chain: readonly AstNode[], member: AstNode): boolean {
  let index = chain.length - 2;
  while (index >= 0 && isPatternTarget(chain[index], member)) {
    index -= 1;
  }
  if (index < 0) {
    return false;
  }
  const target = chain[index];
  if (target === undefined) {
    return false;
  }
  return (
    (target.type === "AssignmentExpression" && containsRange(target.left, member)) ||
    ((target.type === "ForOfStatement" || target.type === "ForInStatement") &&
      containsRange(target.left, member))
  );
}

function memberReferenceSafe(chain: readonly AstNode[], member: AstNode): boolean {
  const next = chain.at(-2);
  if (next === undefined) {
    return true;
  }
  if (
    assignmentTarget(chain, member) ||
    (next.type === "UpdateExpression" && containsRange(next.argument, member)) ||
    (next.type === "UnaryExpression" &&
      next.operator === "delete" &&
      containsRange(next.argument, member))
  ) {
    return false;
  }
  if (next.type === "CallExpression" && containsRange(next.callee, member)) {
    const name = staticMemberName(member);
    return name !== undefined && !mutatingArrayMethods.has(name);
  }
  return true;
}
