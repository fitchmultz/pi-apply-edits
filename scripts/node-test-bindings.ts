import type { Scope } from "eslint";
import type { CallBinding } from "./test-flow.ts";

export interface ExpressionView {
  readonly type: string;
  readonly range?: readonly [number, number] | undefined;
  readonly name?: string;
  readonly object?: ExpressionView;
  readonly property?: ExpressionView;
  readonly computed?: boolean;
  readonly value?: unknown;
  readonly expression?: ExpressionView | boolean | undefined;
  readonly expressions?: readonly ExpressionView[] | undefined;
  readonly quasis?:
    | readonly { readonly value?: { readonly cooked?: string | null | undefined } }[]
    | undefined;
}

type InternalBinding =
  | CallBinding
  | { readonly kind: "global"; readonly name: "globalThis"; readonly member?: string | undefined };

function normalizeGlobalBinding(
  binding: InternalBinding,
  suffix: string,
): { readonly binding: InternalBinding; readonly suffix: string } {
  if (binding.kind !== "global") {
    return { binding, suffix };
  }
  const match = /^(?:\.globalThis)*\.Promise(\..*)?$/u.exec(suffix);
  if (match !== null) {
    return { binding: { kind: "native", name: "Promise" }, suffix: match[1] ?? "" };
  }
  return { binding, suffix };
}

function resolveCalleeBinding(
  scope: Scope.Scope,
  input: ExpressionView,
  seen: ReadonlySet<unknown> = new Set(),
): { readonly binding: InternalBinding; readonly suffix: string } {
  const { callee, members } = calleeParts(input);
  if (callee === undefined) {
    return { binding: { kind: "unknown", name: "" }, suffix: "" };
  }
  const binding: InternalBinding =
    callee.type === "Identifier" && callee.name !== undefined
      ? findBinding(scope, callee.name, seen)
      : ({
          kind: "function",
          name: "",
          target: functionTarget(scope, callee),
        } satisfies CallBinding);
  const suffix = (binding.member ?? "") + (members.length > 0 ? `.${members.join(".")}` : "");
  return normalizeGlobalBinding(binding, suffix);
}

export function calleeBinding(
  scope: Scope.Scope,
  input: ExpressionView,
  seen: ReadonlySet<unknown> = new Set(),
): { readonly binding: CallBinding; readonly suffix: string } {
  const resolved = resolveCalleeBinding(scope, input, seen);
  if (resolved.binding.kind === "global") {
    return {
      binding: { kind: "unknown", name: resolved.binding.name },
      suffix: resolved.suffix,
    };
  }
  return { binding: resolved.binding, suffix: resolved.suffix };
}

export function unwrapTransparent(node: ExpressionView): ExpressionView {
  let current = node;
  let next = transparentExpression(current);
  while (next !== undefined) {
    current = next;
    next = transparentExpression(current);
  }
  return current;
}

function validMemberName(name: string | undefined): string | undefined {
  return name !== undefined && name.length > 0 && !name.includes(".") ? name : undefined;
}

function staticTemplateText(node: ExpressionView): string | undefined {
  if (node.type !== "TemplateLiteral" || (node.expressions?.length ?? 0) !== 0) {
    return undefined;
  }
  const cooked = node.quasis?.[0]?.value?.cooked;
  return typeof cooked === "string" ? validMemberName(cooked) : undefined;
}

export function staticPropertyName(
  node: ExpressionView | undefined,
  computed = false,
): string | undefined {
  if (node === undefined) {
    return undefined;
  }
  const target = computed ? unwrapTransparent(node) : node;
  if (!computed && target.type === "Identifier") {
    return validMemberName(target.name);
  }
  if (target.type === "Literal" && typeof target.value === "string") {
    return validMemberName(target.value);
  }
  return staticTemplateText(target);
}

function calleeParts(input: ExpressionView): {
  readonly callee?: ExpressionView;
  readonly members: readonly string[];
} {
  let callee = unwrapTransparent(input);
  const members: string[] = [];
  while (callee.type === "MemberExpression") {
    const name = staticPropertyName(callee.property, callee.computed === true);
    if (name === undefined || callee.object === undefined) {
      return { members };
    }
    members.unshift(name);
    callee = unwrapTransparent(callee.object);
  }
  return { callee, members };
}

export function transparentExpression(node: ExpressionView): ExpressionView | undefined {
  return [
    "TSAsExpression",
    "TSSatisfiesExpression",
    "TSNonNullExpression",
    "TSTypeAssertion",
    "ChainExpression",
  ].includes(node.type) && typeof node.expression !== "boolean"
    ? node.expression
    : undefined;
}

export function functionTarget(scope: Scope.Scope, node: ExpressionView): number | undefined {
  const expression = transparentExpression(node);
  if (expression !== undefined) {
    return functionTarget(scope, expression);
  }
  if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
    return node.range?.[0];
  }
  if (node.type === "Identifier" && node.name !== undefined) {
    const binding = findBinding(scope, node.name);
    return binding.kind === "global" ? undefined : binding.target;
  }
  return;
}

function isValueDefinition(definition: {
  readonly type: string;
  readonly node: { readonly type: string };
}): boolean {
  return definition.type !== "Type" && definition.node.type !== "TSDeclareFunction";
}

function uniqueDefinition(variable: Scope.Variable | undefined): Scope.Definition | undefined {
  if (variable === undefined) {
    return undefined;
  }
  const definitions = variable.defs.filter((definition) => isValueDefinition(definition));
  return definitions.length === 1 ? definitions[0] : undefined;
}

export function isUnshadowedGlobal(initial: Scope.Scope, name: string): boolean {
  let scope: Scope.Scope | null = initial;
  while (scope !== null) {
    const variable = scope.set.get(name);
    if (variable !== undefined) {
      return (
        variable.defs.length === 0 &&
        !variable.references.some((reference) => reference.isWrite() && !reference.init)
      );
    }
    scope = scope.upper;
  }
  return true;
}

interface VariableView extends ExpressionView {
  readonly init?: ExpressionView | null | undefined;
}
/** Only immutable local declarations can carry a saved call's identity. */
export function bindingValue(
  initial: Scope.Scope,
  name: string,
): { readonly scope: Scope.Scope; readonly value: ExpressionView } | undefined {
  let scope: Scope.Scope | null = initial;
  while (scope !== null) {
    const variable = scope.set.get(name);
    if (variable === undefined) {
      scope = scope.upper;
      continue;
    }
    if (variable.references.some((reference) => reference.isWrite() && !reference.init)) {
      return;
    }
    return declarationValue(variable.scope, name);
  }
  return;
}

function declarationValue(
  scope: Scope.Scope,
  name: string,
): { readonly scope: Scope.Scope; readonly value: ExpressionView } | undefined {
  const definition = uniqueDefinition(scope.set.get(name));
  if (definition?.type === "Variable") {
    return definition.node.id.type !== "Identifier" ||
      definition.node.init === null ||
      definition.node.init === undefined
      ? undefined
      : { scope, value: definition.node.init };
  }
  if (definition?.type === "Parameter") {
    return { scope, value: definition.name };
  }
  return definition?.type === "FunctionName" ? { scope, value: definition.node } : undefined;
}

function variableTarget(scope: Scope.Scope, node: VariableView): number | undefined {
  if (node.init === null || node.init === undefined) {
    return;
  }
  return functionTarget(scope, node.init);
}

export function callbackTargets(
  scope: Scope.Scope,
  nodes: readonly ExpressionView[],
): ReadonlyMap<number, number> {
  const callbacks = new Map<number, number>();
  nodes.forEach((argument, index) => {
    const target = functionTarget(scope, argument);
    if (target !== undefined) {
      callbacks.set(index, target);
    }
  });
  return callbacks;
}

interface ImportView extends ExpressionView {
  readonly imported?: ExpressionView;
}
function importName(node: ImportView): string {
  if (node.type === "ImportNamespaceSpecifier") {
    return "*";
  }
  if (node.type !== "ImportSpecifier") {
    return "default";
  }
  return (
    node.imported?.name ?? (typeof node.imported?.value === "string" ? node.imported.value : "")
  );
}

function globalBinding(name: string): InternalBinding {
  if (name === "Promise") {
    return { kind: "native", name };
  }
  if (name === "globalThis") {
    return { kind: "global", name };
  }
  return { kind: "unknown", name };
}

function findBinding(
  initial: Scope.Scope,
  name: string,
  seen: ReadonlySet<unknown> = new Set(),
): InternalBinding {
  let scope: Scope.Scope | null = initial;
  while (scope !== null) {
    const variable = scope.set.get(name);
    if (variable === undefined) {
      scope = scope.upper;
      continue;
    }
    if (
      seen.has(variable) ||
      variable.references.some((reference) => reference.isWrite() && !reference.init)
    ) {
      return { kind: "unknown", name };
    }
    return variableBinding(scope, name, seen);
  }
  return globalBinding(name);
}

function variableBinding(
  scope: Scope.Scope,
  name: string,
  seen: ReadonlySet<unknown>,
): InternalBinding {
  const variable = scope.set.get(name);
  if (variable === undefined) {
    return { kind: "unknown", name };
  }
  if (variable.defs.length === 0) {
    return globalBinding(name);
  }
  const definition = uniqueDefinition(variable);
  const visited = new Set(seen);
  visited.add(variable);
  if (
    definition?.type === "Variable" &&
    definition.node.init !== null &&
    definition.node.init !== undefined
  ) {
    const member = patternMember(definition.node.id, name);
    if (member === undefined) {
      return { kind: "unknown", name };
    }
    const init = unwrapTransparent(definition.node.init);
    if (init.type === "Identifier" || init.type === "MemberExpression") {
      const result = resolveCalleeBinding(variable.scope, init, visited);
      const normalized = normalizeGlobalBinding(result.binding, result.suffix + member);
      return { ...normalized.binding, member: normalized.suffix };
    }
  }
  return declaredBinding(variable.scope, name);
}

function declaredBinding(scope: Scope.Scope, name: string): CallBinding {
  const definition = uniqueDefinition(scope.set.get(name));
  if (definition === undefined) {
    return { kind: "unknown", name };
  }
  switch (definition.type) {
    case "ImportBinding":
      return {
        kind: "import",
        name: importName(definition.node),
        source:
          typeof definition.parent.source.value === "string"
            ? definition.parent.source.value
            : undefined,
      };
    case "FunctionName":
      return { kind: "function", name, target: definition.node.range?.[0] };
    case "Variable":
      return {
        kind: "function",
        name,
        target:
          definition.node.id.type === "Identifier"
            ? variableTarget(scope, definition.node)
            : undefined,
      };
    case "Parameter":
      return parameterBinding(name, definition.node, definition.name);
    case "CatchClause":
    case "ClassName":
    case "ImplicitGlobalVariable":
    case "TDZ":
      return { kind: "unknown", name };
  }
  return { kind: "unknown", name };
}

interface ParameterOwner extends ExpressionView {
  readonly params: readonly ExpressionView[];
}
interface PatternView extends ExpressionView {
  readonly left?: PatternView | undefined;
  readonly properties?: readonly {
    readonly type: string;
    readonly computed?: boolean;
    readonly key?: ExpressionView;
    readonly value?: ExpressionView;
  }[];
}

function patternMember(pattern: PatternView, name: string): string | undefined {
  if (pattern.type === "Identifier") {
    return pattern.name === name ? "" : undefined;
  }
  if (pattern.type !== "ObjectPattern") {
    return undefined;
  }
  const property = pattern.properties?.find(
    (entry) =>
      entry.type === "Property" && entry.value?.type === "Identifier" && entry.value.name === name,
  );
  if (property === undefined) {
    return undefined;
  }
  const key = staticPropertyName(property.key, property.computed === true);
  return key === undefined ? undefined : `.${key}`;
}

function unwrapParameterPattern(pattern: PatternView, rangeStart: number): PatternView {
  return pattern.type === "AssignmentPattern" &&
    pattern.left?.type === "Identifier" &&
    pattern.left.range?.[0] === rangeStart
    ? pattern.left
    : pattern;
}

function parameterBinding(
  name: string,
  node: ParameterOwner,
  identifier: ExpressionView,
): CallBinding {
  const range = identifier.range;
  if (range === undefined) {
    return { kind: "unknown", name };
  }
  const parameter = node.params.findIndex(
    (entry) =>
      entry.range !== undefined && range[0] >= entry.range[0] && range[1] <= entry.range[1],
  );
  if (parameter < 0) {
    return { kind: "unknown", name };
  }
  const rawPattern: PatternView | undefined = node.params.at(parameter);
  if (rawPattern === undefined) {
    return { kind: "unknown", name };
  }
  const pattern = unwrapParameterPattern(rawPattern, range[0]);
  if (pattern.type === "Identifier") {
    return { kind: "parameter", name, owner: node.range?.[0], parameter, member: undefined };
  }
  if (pattern.type !== "ObjectPattern") {
    return { kind: "unknown", name };
  }
  const property = pattern.properties?.find(
    (entry) =>
      entry.type === "Property" &&
      entry.value?.type === "Identifier" &&
      entry.value.range?.[0] === range[0],
  );
  const key =
    property === undefined
      ? undefined
      : staticPropertyName(property.key, property.computed === true);
  if (key === undefined) {
    return { kind: "unknown", name };
  }
  return {
    kind: "parameter",
    name,
    owner: node.range?.[0],
    parameter,
    member: `.${key}`,
  };
}
