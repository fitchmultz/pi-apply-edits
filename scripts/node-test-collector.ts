import type { Rule, Scope } from "eslint";
import { dirname } from "node:path";
import { hasConditionalDirective } from "./lint-directives.ts";
import {
  assertionSites,
  canonicalPath,
  normalizedFlow,
  ownedFunctions,
} from "./node-test-ownership.ts";
import { calleeBinding, callbackTargets } from "./node-test-bindings.ts";
import {
  callChain,
  parallelTarget,
  promiseCallbacks,
  promiseExpression,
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
      "IfStatement:exit": this.regionEnd,
      "SwitchCase:exit": this.regionEnd,
      "CallExpression:exit": this.regionEnd,
      "ForOfStatement:exit": this.loopEnd,
      ReturnStatement: this.returnSite,
      BreakStatement: this.returnSite,
      ContinueStatement: this.returnSite,
    };
  }

  private readonly start: NonNullable<Rule.RuleListener["onCodePathStart"]> = (path, node) => {
    const frame: FrameState = {
      id: path.id,
      start: node.range?.[0] ?? 0,
      parameterCount: "params" in node && Array.isArray(node.params) ? node.params.length : 0,
      function: path.origin === "function",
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

  private readonly loopEnd = (node: ControlView): void => {
    const frame = this.stack.at(-1);
    const body = node.body !== undefined && "type" in node.body ? node.body.range : undefined;
    if (frame === undefined || body === undefined || !nonemptyLiteral(node.right)) {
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
        promiseCallbacks: promiseCallbacks(scope, node),
        promiseSources: promiseSources(scope, node),
        deferred: savedPromise(scope, node, local),
        promise: promiseExpression(scope, node),
      },
      ...controlFacts(local, this.context.sourceCode.text, node.range),
      settles: settlingConsumer(scope, local, this.context),
      handlers: rejectionHandlers(scope, local),
      parallel: parallelTarget(scope, node, resolved, local),
      arguments: node.arguments.map((argument) => this.context.sourceCode.getText(argument)),
      stableArguments: node.arguments.every(stableOperand),
    };
    for (const id of frame.active) {
      frame.segments.get(id)?.events.push(event);
    }
    if (testCall(binding, resolved.suffix)) {
      this.registrations.push({
        offset: event.offset,
        line: event.line,
        target: callbacks.get(node.arguments.length - 1),
      });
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
      ...controlFacts(local, this.context.sourceCode.text, range),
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
    const events = new Map(
      flows
        .flatMap((flow) => flow.segments.flatMap((segment) => segment.events))
        .map((event) => [event.offset, event]),
    );
    const registered = new Set(this.registrations.map((entry) => entry.offset));
    let previousSize;
    do {
      previousSize = contexts.size;
      for (const event of events.values()) {
        if (registered.has(event.offset) || !subtestCall(event, contexts)) {
          continue;
        }
        registered.add(event.offset);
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

function regionExits(region: FlowRegion, sites: readonly ReturnSite[]): readonly string[] {
  return [
    ...region.exits,
    ...sites
      .filter((site) => site.offset >= region.start && site.offset <= region.end)
      .flatMap((site) => site.segments),
  ];
}
