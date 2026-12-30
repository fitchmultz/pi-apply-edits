import { type Program, Visitor } from "oxc-parser";

interface Span {
  readonly start: number;
  readonly end: number;
}
interface Owner extends Span {
  readonly label: string;
}
interface Operations {
  readonly owners: readonly Owner[];
  readonly calls: readonly Span[];
  readonly variants: readonly Span[];
}

export function collectOperations(source: string, program: Program): Operations {
  const owners: Owner[] = [];
  const calls: Span[] = [];
  const variants: Span[] = [];
  const text = (node: Span): string => siteText(source, node);
  new Visitor({
    FunctionDeclaration(node) {
      if (node.id !== null) {
        owners.push({ ...node, label: `function ${node.id.name}` });
      }
    },
    Property(node) {
      if (node.method && node.key.type === "Identifier") {
        owners.push({ ...node, label: `method ${node.key.name}` });
      }
    },
    MethodDefinition(node) {
      if (node.key.type === "Identifier" || node.key.type === "PrivateIdentifier") {
        owners.push({ ...node, label: `method ${node.key.name}` });
      }
    },
    CallExpression(node) {
      calls.push(node);
      const callee = node.callee;
      let name = "";
      if (callee.type === "Identifier") {
        name = callee.name;
      }
      if (callee.type === "MemberExpression" && callee.property.type === "Identifier") {
        name = callee.property.name;
      }
      const first = node.arguments[0];
      if (["nodeTest", "test"].includes(name) && first !== undefined) {
        owners.push({ ...node, label: `test ${text(first)}` });
      }
    },
    IfStatement(node) {
      owners.push({ ...node.consequent, label: `if ${text(node.test)}` });
      if (node.alternate !== null) {
        variants.push(node);
        owners.push({ ...node.alternate, label: `else ${text(node.test)}` });
      }
    },
    SwitchStatement(node) {
      if (node.cases.some((branch) => branch.test === null)) {
        variants.push(node);
      }
    },
    SwitchCase(node) {
      owners.push({ ...node, label: node.test === null ? "default" : `case ${text(node.test)}` });
    },
  }).visit(program);
  return { owners, calls, variants };
}

function siteText(source: string, node: Span): string {
  return source.slice(node.start, node.end).replace(/\s+/gu, " ").trim();
}

/** File + enclosing test/function + branch + actual operation, independent of line numbers. */
export function exceptionSite(
  operations: Operations,
  source: string,
  offset: number,
): string | undefined {
  const nextLine = source.indexOf("\n", offset);
  if (nextLine < 0) {
    return undefined;
  }
  const start = nextLine + 1;
  const newline = source.indexOf("\n", start);
  const end = newline < 0 ? source.length : newline;
  const { owners, calls, variants } = operations;
  const targets = calls
    .filter((call) => call.start >= start && call.start < end)
    .sort((a, b) => a.start - b.start);
  const target = targets[0];
  if (target === undefined || targets.some((operation) => operation.start > target.end)) {
    return;
  }
  // The plugin additionally proves assertion ownership on every arm.
  if (!variants.some((variant) => variant.start <= target.start && variant.end >= target.end)) {
    return;
  }
  const context = owners
    .filter((owner) => owner.start <= target.start && owner.end >= target.end)
    .sort((a, b) => (a.start === b.start ? b.end - a.end : a.start - b.start))
    .map((owner) => owner.label);
  return [...context, siteText(source, target)].join(" > ");
}
