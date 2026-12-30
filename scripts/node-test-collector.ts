import type { Rule, Scope } from "eslint";
import type * as ESTree from "estree";
import { dirname } from "node:path";
import { hasConditionalDirective } from "./lint-directives.ts";
import {
  assertionSites,
  canonicalPath,
  normalizedFlow,
  ownedFunctions,
} from "./node-test-ownership.ts";
import { calleeBinding, callbackTargets, staticPropertyName } from "./node-test-bindings.ts";
import {
  callChain,
  parallelTarget,
  promiseCallbacks,
  promiseExpression,
  promiseMethod,
  promiseReturnFacts,
  promiseSources,
  rejectionHandlers,
  savedPromise,
  settlingConsumer,
} from "./node-test-promises.ts";
import { arrayLength } from "./node-test-arrays.ts";
import {
  controlFacts,
  failClosed,
  exhaustive,
  nonemptyLiteral,
  stableOperand,
  type ControlView,
} from "./test-controls.ts";
import {
  flowSummaries,
  assertionCall,
  ownsAssertions,
  regionExits,
  testCall,
  subtestCall,
  type RawCallEvent,
  type RawFunctionFlow,
  type ResolvedCallEvent,
  type ResolvedFunctionFlow,
  type FlowSummary,
  type FlowRegion,
  type ReturnSite,
  type Registration,
  type TestWrapper,
  type AssertionHelper,
} from "./test-flow.ts";

interface SegmentState {
  readonly id: string;
  readonly previous: readonly string[];
  readonly events: RawCallEvent[];
}
interface FrameState {
  readonly id: string;
  readonly start: number;
  readonly parameterCount: number;
  readonly function: boolean;
  readonly generator: boolean;
  promise: boolean;
  readonly promiseReturns: Set<number>;
  readonly promiseParameters: Set<number>;
  readonly segments: Map<string, SegmentState>;
  readonly active: Set<string>;
  returns: string[];
  throws: string[];
  readonly regions: Map<number, FlowRegion>;
  readonly returnSites: ReturnSite[];
  readonly iterations: FlowRegion[];
}

export type AssertionRule = "expect-assertions" | "no-conditional-assertions" | "valid-exceptions";

/** Oxc owns scopes and code paths; this per-file collector owns only copied IDs and events. */
export class NodeTestCollector {
  readonly rules = new Map<AssertionRule, Rule.RuleContext>();
  private readonly context: Rule.RuleContext;
  private readonly helpers: readonly AssertionHelper[];
  private readonly frames: FrameState[] = [];
  private readonly stack: FrameState[] = [];
  private readonly registrations: Registration[] = [];
  private readonly pendingCalls = new Set<number>();
  private readonly wrappers: readonly TestWrapper[];

  constructor(context: Rule.RuleContext) {
    this.context = context;
    const editing = canonicalPath(context.cwd, "test/editing-support.ts");
    const probes = canonicalPath(context.cwd, "test/quality-probe-support.ts");
    const racing = canonicalPath(context.cwd, "test/racing.ts");
    this.helpers = [
      { source: editing, name: "assertFailure" },
      { source: probes, name: "expectDiagnostics" },
    ];
    this.wrappers = [
      { source: editing, name: "inTemporaryDirectory", callback: 0 },
      { source: probes, name: "inProbe", callback: 1 },
      { source: racing, name: "withRacingFileSystem", callback: 1 },
      { source: racing, name: "withRacingEditing", callback: 1 },
    ];
  }

  listeners(): Rule.RuleListener {
    return {
      onCodePathStart: this.start,
      onCodePathEnd: this.end,
      onCodePathSegmentStart: this.segmentStart,
      onCodePathSegmentEnd: this.segmentEnd,
      CallExpression: this.call,
      AwaitExpression: this.consume,
      "ReturnStatement:exit": this.consumeReturn,
      "ArrowFunctionExpression:exit": this.consumeArrow,
      "Program:exit": this.report,
      "BlockStatement:exit": this.regionEnd,
      "ExpressionStatement:exit": this.regionEnd,
      "IfStatement:exit": this.regionEnd,
      "TryStatement:exit": this.regionEnd,
      "SwitchStatement:exit": this.regionEnd,
      "SwitchCase:exit": this.regionEnd,
      "ForInStatement:exit": this.regionEnd,
      "ForStatement:exit": this.regionEnd,
      "WhileStatement:exit": this.regionEnd,
      "DoWhileStatement:exit": this.regionEnd,
      "LabeledStatement:exit": this.regionEnd,
      "CallExpression:exit": this.regionEnd,
      "ForOfStatement:exit": this.loopEnd,
      ReturnStatement: this.returnSite,
      BreakStatement: this.loopJumpSite,
      ContinueStatement: this.loopJumpSite,
    };
  }

  private readonly start: NonNullable<Rule.RuleListener["onCodePathStart"]> = (path, node) => {
    const frame: FrameState = {
      id: path.id,
      start: node.range?.[0] ?? 0,
      parameterCount: "params" in node && Array.isArray(node.params) ? node.params.length : 0,
      function: path.origin === "function",
      generator: "generator" in node && node.generator === true,
      promise: "async" in node && node.async === true,
      promiseReturns: new Set(),
      promiseParameters: new Set(),
      segments: new Map(),
      active: new Set(),
      returns: [],
      throws: [],
      regions: new Map(),
      returnSites: [],
      iterations: [],
    };
    this.frames.push(frame);
    this.stack.push(frame);
    if (node.type === "ArrowFunctionExpression" && node.expression) {
      this.returnFacts(this.context.sourceCode.getScope(node.body), node.body);
    }
  };

  private readonly end: NonNullable<Rule.RuleListener["onCodePathEnd"]> = (path) => {
    const frame = this.stack.pop();
    if (frame?.id !== path.id) {
      throw new Error("Oxc code-path ownership changed unexpectedly");
    }
    frame.returns = path.returnedSegments
      .filter((segment) => segment.reachable)
      .map((segment) => segment.id);
    frame.throws = path.thrownSegments
      .filter((segment) => segment.reachable)
      .map((segment) => segment.id);
    // Oxc completes loop back-edges after segment-start notifications.
    const pending = [...path.returnedSegments, ...path.thrownSegments];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const segment = pending.pop();
      if (segment === undefined || seen.has(segment.id)) {
        continue;
      }
      seen.add(segment.id);
      const state = frame.segments.get(segment.id);
      if (state !== undefined) {
        frame.segments.set(segment.id, {
          ...state,
          previous: segment.prevSegments
            .filter((previous) => previous.reachable)
            .map((previous) => previous.id),
        });
      }
      pending.push(...segment.prevSegments);
    }
  };

  private readonly segmentStart: NonNullable<Rule.RuleListener["onCodePathSegmentStart"]> = (
    segment,
  ) => {
    const frame = this.stack.at(-1);
    if (frame === undefined) {
      throw new Error("Oxc emitted a segment without an owner");
    }
    frame.active.add(segment.id);
    frame.segments.set(segment.id, {
      id: segment.id,
      previous: segment.prevSegments
        .filter((previous) => previous.reachable)
        .map((previous) => previous.id),
      events: [],
    });
  };

  private readonly segmentEnd: NonNullable<Rule.RuleListener["onCodePathSegmentEnd"]> = (
    segment,
  ) => {
    this.stack.at(-1)?.active.delete(segment.id);
  };

  private readonly regionEnd = (node: {
    readonly range?: readonly [number, number] | undefined;
  }): void => {
    if (node.range === undefined) {
      return;
    }
    this.stack.at(-1)?.regions.set(node.range[0], {
      start: node.range[0],
      end: node.range[1],
      exits: [...(this.stack.at(-1)?.active ?? [])],
    });
  };

  private readonly returnSite = (node: {
    readonly range?: readonly [number, number] | undefined;
  }): void => {
    if (node.range !== undefined) {
      this.stack.at(-1)?.returnSites.push({
        offset: node.range[0],
        segments: [...(this.stack.at(-1)?.active ?? [])],
      });
    }
  };

  private readonly loopJumpSite = (
    node: ESTree.BreakStatement | ESTree.ContinueStatement,
  ): void => {
    const frame = this.stack.at(-1);
    if (frame === undefined || node.range === undefined) {
      return;
    }
    const target = jumpTarget(node, this.context.sourceCode.getAncestors(node));
    frame.returnSites.push({
      offset: node.range[0],
      segments: [...frame.active],
      ...(target === undefined ? {} : { targetLoop: target }),
    });
  };

  private readonly loopEnd = (node: ESTree.ForOfStatement): void => {
    this.regionEnd(node);
    const frame = this.stack.at(-1);
    const body = node.body.range;
    if (
      frame === undefined ||
      body === undefined ||
      !nonemptyLiteral(this.context.sourceCode.getScope(node), this.context, node.right)
    ) {
      return;
    }
    const region = frame.regions.get(body[0]);
    if (region !== undefined) {
      frame.iterations.push({
        ...region,
        exits: regionExits(region, frame.returnSites),
        after: [...frame.active],
      });
    }
  };

  private readonly call: NonNullable<Rule.RuleListener["CallExpression"]> = (node) => {
    const frame = this.stack.at(-1);
    if (frame === undefined || node.range === undefined) {
      return;
    }
    const scope = this.context.sourceCode.getScope(node);
    const resolved = calleeBinding(scope, node.callee);
    const binding =
      resolved.binding.source?.startsWith(".") === true
        ? {
            ...resolved.binding,
            source: canonicalPath(dirname(this.context.filename), resolved.binding.source),
          }
        : resolved.binding;
    const callbacks = callbackTargets(scope, node.arguments);
    const ancestors = this.context.sourceCode.getAncestors(node);
    const boundary = ancestors.findLastIndex((ancestor) =>
      ["FunctionExpression", "FunctionDeclaration", "ArrowFunctionExpression"].includes(
        ancestor.type,
      ),
    );
    const local = ancestors.slice(boundary + 1);
    const event: RawCallEvent = {
      offset: node.range[0],
      end: node.range[1],
      line: node.loc?.start.line ?? 1,
      binding,
      suffix: resolved.suffix,
      callbacks,
      collection: {
        kind: "call",
        promiseMethod: promiseMethod(node),
        promiseCallbacks: promiseCallbacks(scope, node),
        promiseSources: promiseSources(scope, node),
        deferred: savedPromise(scope, node, local),
        promise: promiseExpression(scope, node),
      },
      ...controlFacts(scope, this.context, local, this.context.sourceCode.text, node.range),
      settles: settlingConsumer(scope, local, this.context),
      handlers: rejectionHandlers(scope, local),
      parallel: parallelTarget(scope, this.context, node, resolved, local),
      arguments: node.arguments.map((argument) => this.context.sourceCode.getText(argument)),
      stableArguments: node.arguments.every(stableOperand),
    };
    for (const id of frame.active) {
      frame.segments.get(id)?.events.push(event);
    }
    const lastCallback = callbacks.get(node.arguments.length - 1);
    const pending =
      callbacks.size === 0 && pendingRegistration(node, resolved.suffix, lastCallback);
    if (pending) {
      this.pendingCalls.add(event.offset);
    }
    if (testCall(binding, resolved.suffix)) {
      if (!pending) {
        this.registrations.push({
          offset: event.offset,
          line: event.line,
          target: lastCallback,
        });
      }
    }
  };

  private readonly consume: NonNullable<Rule.RuleListener["AwaitExpression"]> = (node) => {
    this.consumeValue(
      this.context.sourceCode.getScope(node),
      node.argument,
      this.context.sourceCode.getAncestors(node),
      node.range,
    );
  };

  private readonly consumeReturn: NonNullable<Rule.RuleListener["ReturnStatement"]> = (node) => {
    const scope = this.context.sourceCode.getScope(node);
    this.returnFacts(scope, node.argument ?? undefined);
    this.consumeValue(scope, node.argument, this.context.sourceCode.getAncestors(node), node.range);
    this.regionEnd(node);
  };

  private readonly consumeArrow: NonNullable<Rule.RuleListener["ArrowFunctionExpression"]> = (
    node,
  ) => {
    if (node.expression) {
      this.consumeValue(
        this.context.sourceCode.getScope(node.body),
        node.body,
        [],
        node.body.range,
      );
    }
  };

  private returnFacts(scope: Scope.Scope, argument: ControlView | undefined): void {
    const frame = this.stack.at(-1);
    if (frame !== undefined) {
      const facts = promiseReturnFacts(scope, argument, frame.start);
      frame.promise = frame.promise || facts.promise;
      facts.returns.forEach((offset) => {
        frame.promiseReturns.add(offset);
      });
      facts.parameters.forEach((index) => {
        frame.promiseParameters.add(index);
      });
    }
  }

  private consumeValue(
    scope: Scope.Scope,
    argument: ControlView | null | undefined,
    ancestors: readonly ControlView[],
    range: readonly [number, number] | undefined,
  ): void {
    const frame = this.stack.at(-1);
    if (frame === undefined || range === undefined || argument === null || argument === undefined) {
      return;
    }
    const boundary = ancestors.findLastIndex((ancestor) =>
      ["FunctionExpression", "FunctionDeclaration", "ArrowFunctionExpression"].includes(
        ancestor.type,
      ),
    );
    const local = ancestors.slice(boundary + 1);
    const chain = callChain(scope, argument);
    const event: RawCallEvent = {
      offset: range[0],
      end: range[1],
      line: this.context.sourceCode.getLocFromIndex(range[0]).line,
      binding: { kind: "unknown", name: "" },
      suffix: "",
      callbacks: new Map(),
      ...controlFacts(scope, this.context, local, this.context.sourceCode.text, range),
      handlers: [
        ...rejectionHandlers(scope, local),
        ...chain.flatMap((call) => rejectionHandlers(call.scope, [call.node])),
      ],
      settles:
        arrayLength(scope, argument) !== undefined ||
        settlingConsumer(scope, local, this.context) ||
        chain.some((call) => settlingConsumer(call.scope, [call.node], this.context)),
      collection: {
        kind: "consumer",
        producers: chain.flatMap((call) =>
          call.node.range === undefined ? [] : [call.node.range[0]],
        ),
      },
      arguments: [],
      stableArguments: false,
    };
    for (const id of frame.active) {
      frame.segments.get(id)?.events.push(event);
    }
  }

  private readonly report: NonNullable<Rule.RuleListener["Program:exit"]> = () => {
    if (this.registrations.length === 0) {
      return;
    }
    const raw: RawFunctionFlow[] = this.frames
      .filter((frame) => frame.function)
      .map((frame) => ({
        start: frame.start,
        promise: frame.promise,
        generator: frame.generator,
        promiseReturns: [...frame.promiseReturns],
        promiseParameters: [...frame.promiseParameters],
        parameterCount: frame.parameterCount,
        segments: [...frame.segments.values()],
        returns: frame.returns,
        regions: [...frame.regions.values()],
        returnSites: frame.returnSites,
        throws: frame.throws,
        iterations: frame.iterations,
      }));
    const flows = raw.map((flow) => normalizedFlow(flow, raw));
    this.registerSubtests(flows);
    const summaries = flowSummaries(flows, this.registrations, this.helpers, this.wrappers);
    const contexts = new Set(
      this.registrations.flatMap((registration) =>
        registration.target === undefined ? [] : [registration.target],
      ),
    );
    this.checkPassingPaths(summaries);
    this.checkConditionalAssertions(flows, summaries, contexts);
  };

  private registerSubtests(flows: readonly ResolvedFunctionFlow[]): void {
    const contexts = new Set(
      this.registrations.flatMap((entry) => (entry.target === undefined ? [] : [entry.target])),
    );
    const events = flows.flatMap((flow) => flow.segments.flatMap((segment) => segment.events));
    const registered = new Set(this.registrations.map((entry) => entry.offset));
    let previousSize;
    do {
      previousSize = contexts.size;
      for (const event of events) {
        if (registered.has(event.offset) || !subtestCall(event, contexts)) {
          continue;
        }
        registered.add(event.offset);
        if (this.pendingCalls.has(event.offset)) {
          continue;
        }
        const target = [...event.callbacks.values()].at(-1);
        this.registrations.push({ offset: event.offset, line: event.line, target });
        if (target !== undefined) {
          contexts.add(target);
        }
      }
    } while (contexts.size !== previousSize);
  }

  private checkPassingPaths(summaries: ReadonlyMap<number, FlowSummary>): void {
    for (const registration of this.registrations) {
      if (
        registration.target === undefined ||
        summaries.get(registration.target)?.asserts !== true
      ) {
        this.rules.get("expect-assertions")?.report({
          loc: { line: registration.line, column: 0 },
          message:
            "Every passing node:test path must execute assertions; unsupported callback references cannot silently pass",
        });
      }
    }
  }

  private checkConditionalAssertions(
    flows: readonly ResolvedFunctionFlow[],
    summaries: ReadonlyMap<number, FlowSummary>,
    contexts: ReadonlySet<number>,
  ): void {
    const owned = ownedFunctions(flows, contexts, summaries, {
      tests: contexts,
      wrappers: this.wrappers,
      helpers: this.helpers,
    });
    for (const flow of flows.filter((candidate) => owned.has(candidate.start))) {
      for (const event of assertionSites(flow)) {
        this.checkSite(event, flow, summaries, contexts);
      }
    }
  }

  private checkSite(
    event: ResolvedCallEvent,
    flow: ResolvedFunctionFlow,
    summaries: ReadonlyMap<number, FlowSummary>,
    contexts: ReadonlySet<number>,
  ): void {
    const proven = failClosed(event, flow, this.context.sourceCode.text, this.helpers);
    const context = { tests: contexts, helpers: this.helpers, wrappers: this.wrappers };
    const bearing = assertionCall(event, this.helpers) || ownsAssertions(event, summaries, context);
    if (!event.conditional || !bearing || proven) {
      return;
    }
    if (
      hasConditionalDirective(this.context.sourceCode, event.line) &&
      !exhaustive(event, flow, summaries, context)
    ) {
      this.rules.get("valid-exceptions")?.report({
        loc: { line: event.line, column: 0 },
        message:
          "Conditional assertion suppression does not prove exhaustive variant coverage or fail-closed narrowing",
      });
    }
    if (event.suffix !== ".skip") {
      this.rules.get("no-conditional-assertions")?.report({
        loc: { line: event.line, column: 0 },
        message: "Conditional assertions require exhaustive variant or fail-closed proof",
      });
    }
  }
}

interface ObjectExpressionNode extends ControlView {
  readonly type: "ObjectExpression";
  readonly properties?: readonly ControlView[] | undefined;
}

interface PropertyNode extends ControlView {
  readonly type: "Property";
  readonly kind?: string | undefined;
  readonly key?: ControlView | undefined;
  readonly value?: ControlView | undefined;
}

function isObjectExpression(node: ControlView): node is ObjectExpressionNode {
  return node.type === "ObjectExpression";
}

function isPropertyNode(node: ControlView): node is PropertyNode {
  return node.type === "Property";
}

function isTruthyPendingValue(value: ControlView | undefined): boolean {
  return (
    value?.type === "Literal" &&
    (value.value === true || (typeof value.value === "string" && value.value.length > 0))
  );
}

function pendingOptionsObject(object: ObjectExpressionNode): boolean {
  let skip = false;
  let todo = false;
  for (const entry of object.properties ?? []) {
    if (!isPropertyNode(entry) || entry.kind === "get" || entry.kind === "set") {
      return false;
    }
    const name = staticPropertyName(entry.key, entry.computed === true);
    if (name === undefined) {
      return false;
    }
    if (name === "skip") {
      skip = isTruthyPendingValue(entry.value);
    } else if (name === "todo") {
      todo = isTruthyPendingValue(entry.value);
    }
  }
  return skip || todo;
}

function pendingRegistration(
  node: ControlView,
  suffix: string,
  target: number | undefined,
): boolean {
  if (target !== undefined) {
    return false;
  }
  const args = node.arguments ?? [];
  if (args.some((argument) => argument.type === "SpreadElement")) {
    return false;
  }
  if (suffix.endsWith(".todo") || suffix.endsWith(".skip")) {
    return true;
  }
  return args.some((argument) => isObjectExpression(argument) && pendingOptionsObject(argument));
}

const loopStatementTypes = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

function jumpTarget(
  node: ESTree.BreakStatement | ESTree.ContinueStatement,
  ancestors: readonly ESTree.Node[],
): readonly [number, number] | undefined {
  const label = node.label?.name;
  if (label !== undefined) {
    for (let index = ancestors.length - 1; index >= 0; index -= 1) {
      const ancestor = ancestors[index];
      if (ancestor?.type === "LabeledStatement" && ancestor.label.name === label) {
        return ancestor.body.range ?? ancestor.range;
      }
    }
    return;
  }
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const ancestor = ancestors[index];
    if (ancestor === undefined) {
      continue;
    }
    if (node.type === "BreakStatement" && ancestor.type === "SwitchStatement") {
      return ancestor.range;
    }
    if (loopStatementTypes.has(ancestor.type)) {
      return ancestor.range;
    }
  }
  return;
}
