import type { RuleMeta } from "@oxlint/plugins";
import type { Rule } from "eslint";
import { NodeTestCollector, type AssertionRule } from "./node-test-collector.ts";

// Share one Oxc traversal per program. Each diagnostic still belongs to its own
// rule context, so a conditional-assertion directive cannot hide an empty arm.
const programs = new WeakMap<Rule.RuleContext["sourceCode"]["ast"], NodeTestCollector>();

function assertionRule(rule: AssertionRule): Rule.RuleModule {
  return {
    meta: { type: "problem", schema: [] } satisfies RuleMeta,
    create(context) {
      const { ast } = context.sourceCode;
      const existing = programs.get(ast);
      if (existing !== undefined) {
        existing.rules.set(rule, context);
        return {};
      }
      const collector = new NodeTestCollector(context);
      collector.rules.set(rule, context);
      programs.set(ast, collector);
      return collector.listeners();
    },
  };
}

export default {
  meta: { name: "node-test" },
  rules: {
    "expect-assertions": assertionRule("expect-assertions"),
    "no-conditional-assertions": assertionRule("no-conditional-assertions"),
    "valid-exceptions": assertionRule("valid-exceptions"),
  },
};
