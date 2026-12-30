export interface CallBinding {
  readonly kind: "import" | "function" | "parameter" | "unknown" | "native";
  readonly name: string;
  readonly source?: string | undefined;
  readonly target?: number | undefined;
  readonly parameter?: number;
  readonly owner?: number | undefined;
  readonly member?: string | undefined;
}
export interface ConditionalControl {
  readonly parts: readonly number[];
  readonly exhaustive: boolean;
  readonly guard?: number | undefined;
  readonly compared?: readonly [string, string] | undefined;
}
interface CallSite {
  readonly offset: number;
  readonly end: number;
  readonly line: number;
  readonly binding: CallBinding;
  readonly suffix: string;
  readonly callbacks: ReadonlyMap<number, number>;
  readonly conditional: boolean;
  readonly parallel?: number | undefined;
  readonly arguments: readonly string[];
  readonly stableArguments: boolean;
  readonly controls: readonly ConditionalControl[];
}
interface CollectionContext {
  readonly handlers: readonly number[];
  readonly catches: readonly number[];
  readonly finalizers: readonly number[];
  readonly settles: boolean;
}
export type PromiseMethod = "then" | "catch" | "finally";
export interface PromiseSource {
  readonly target: number;
  readonly callbacks: ReadonlyMap<number, number>;
}
export interface RawCallEvent extends CallSite, CollectionContext {
  readonly collection:
    | {
        readonly kind: "call";
        readonly deferred: boolean;
        readonly promise: boolean;
        readonly promiseMethod: PromiseMethod | undefined;
        readonly promiseCallbacks: readonly number[] | undefined;
        readonly promiseSources: readonly PromiseSource[];
      }
    | { readonly kind: "consumer"; readonly producers: readonly number[] };
}
export type CallEvidence =
  | { readonly kind: "immediate" }
  | { readonly kind: "deferred" }
  | { readonly kind: "consumed"; readonly producer: number };
export interface ResolvedCallEvent extends CallSite {
  readonly evidence: CallEvidence;
  readonly caught: boolean;
  readonly promiseCallbacks: readonly number[] | undefined;
}
interface SegmentLinks {
  readonly id: string;
  readonly previous: readonly string[];
}
interface RawFlowSegment extends SegmentLinks {
  readonly events: readonly RawCallEvent[];
}
interface ResolvedFlowSegment extends SegmentLinks {
  readonly events: readonly ResolvedCallEvent[];
}
export interface FlowRegion {
  readonly start: number;
  readonly end: number;
  readonly exits: readonly string[];
  readonly after?: readonly string[];
}
export interface ReturnSite {
  readonly offset: number;
  readonly segments: readonly string[];
  readonly targetLoop?: readonly [number, number] | undefined;
}
interface FunctionFacts {
  readonly start: number;
  /** May return a Promise; this is not proof of assertions or callback execution. */
  readonly promise: boolean;
  readonly generator?: boolean | undefined;
  readonly returns: readonly string[];
  readonly parameterCount: number;
  readonly regions: readonly FlowRegion[];
  readonly returnSites: readonly ReturnSite[];
  readonly throws: readonly string[];
  readonly iterations: readonly FlowRegion[];
}
export interface RawFunctionFlow extends FunctionFacts {
  readonly promiseReturns: readonly number[];
  readonly promiseParameters: readonly number[];
  readonly segments: readonly RawFlowSegment[];
}
export interface ResolvedFunctionFlow extends FunctionFacts {
  readonly segments: readonly ResolvedFlowSegment[];
}
export interface Registration {
  readonly offset: number;
  readonly line: number;
  readonly target?: number | undefined;
}
export interface FlowSummary {
  readonly asserts: boolean;
  readonly asynchronousCallbacks: ReadonlySet<number>;
  readonly synchronousCallbacks: ReadonlySet<number>;
  readonly calledCallbacks: ReadonlySet<number>;
  readonly promise: boolean;
}

export interface AssertionHelper {
  readonly source: string;
  readonly name: string;
}

export interface TestWrapper {
  readonly source: string;
  readonly name: string;
  readonly callback: number;
}

const methods = new Set([
  "ok",
  "fail",
  "equal",
  "notEqual",
  "strictEqual",
  "notStrictEqual",
  "deepEqual",
  "notDeepEqual",
  "deepStrictEqual",
  "notDeepStrictEqual",
  "partialDeepStrictEqual",
  "throws",
  "doesNotThrow",
  "rejects",
  "doesNotReject",
  "ifError",
  "match",
  "doesNotMatch",
]);

export function exitsRegion(region: FlowRegion, site: ReturnSite): boolean {
  return (
    site.offset >= region.start &&
    site.offset <= region.end &&
    (site.targetLoop === undefined ||
      site.targetLoop[0] < region.start ||
      site.targetLoop[1] > region.end)
  );
}

export function regionExits(region: FlowRegion, sites: readonly ReturnSite[]): readonly string[] {
  return [
    ...region.exits,
    ...sites.filter((site) => exitsRegion(region, site)).flatMap((site) => site.segments),
  ];
}

export function assertionCall(event: CallSite, helpers: readonly AssertionHelper[]): boolean {
  if (event.binding.kind !== "import") {
    return false;
  }
  if (
    helpers.some(
      (helper) => helper.name === event.binding.name && helper.source === event.binding.source,
    )
  ) {
    return event.suffix.length === 0;
  }
  if (event.binding.source !== "node:assert" && event.binding.source !== "node:assert/strict") {
    return false;
  }
  if (
    event.binding.name !== "default" &&
    event.binding.name !== "*" &&
    event.binding.name !== "strict"
  ) {
    return methods.has(event.binding.name) && event.suffix.length === 0;
  }
  const member = event.suffix.replace(/^(?:\.strict)+(?=\.|$)/u, "").replace(/^\./u, "");
  return member.length === 0 || methods.has(member);
}

export function testCall(binding: CallBinding, suffix: string): boolean {
  if (binding.kind !== "import" || binding.source !== "node:test") {
    return false;
  }
  if (binding.name === "*") {
    return /^\.(?:(?:test|it)(?:\.(?:only|skip|todo))?|only)$/u.test(suffix);
  }
  if (binding.name === "only") {
    return suffix === "";
  }
  return (
    ["default", "test", "it"].includes(binding.name) && /^(?:\.(?:only|skip|todo))?$/u.test(suffix)
  );
}

export function subtestCall(event: CallSite, contexts: ReadonlySet<number>): boolean {
  return (
    event.binding.kind === "parameter" &&
    event.binding.parameter === 0 &&
    event.binding.owner !== undefined &&
    contexts.has(event.binding.owner) &&
    event.suffix === ".test"
  );
}

export function flowSummaries(
  flows: readonly ResolvedFunctionFlow[],
  registrations: readonly Registration[],
  helpers: readonly AssertionHelper[],
  wrappers: readonly TestWrapper[],
): ReadonlyMap<number, FlowSummary> {
  const summaries = new Map<number, FlowSummary>();
  const contexts = new Set(
    registrations.flatMap((registration) =>
      registration.target === undefined ? [] : [registration.target],
    ),
  );
  const context = { tests: contexts, helpers, wrappers };
  for (const flow of flows) {
    const parameters = Array.from({ length: flow.parameterCount }, (_, index) => index);
    const invoked = (event: ResolvedCallEvent, index: number): boolean =>
      parameterCall(event, flow.start, index) && !event.caught;
    summaries.set(flow.start, {
      asserts: false,
      promise: flow.promise,
      synchronousCallbacks: new Set(
        parameters.filter((index) => proves(flow, (event) => invoked(event, index))),
      ),
      asynchronousCallbacks: new Set(
        parameters.filter((index) =>
          proves(flow, (event) => event.evidence.kind !== "deferred" && invoked(event, index)),
        ),
      ),
      calledCallbacks: new Set(
        flow.segments
          .flatMap((segment) => segment.events)
          .flatMap((event) =>
            event.binding.parameter !== undefined &&
            parameterCall(event, flow.start, event.binding.parameter)
              ? [event.binding.parameter]
              : [],
          ),
      ),
    });
  }
  // Only assertion ownership depends on other functions' summaries. It can
  // propagate from a helper to its callers, but cannot be revoked.
  let changed;
  do {
    changed = false;
    for (const flow of flows) {
      const summary = summaries.get(flow.start);
      if (
        summary?.asserts === false &&
        flow.generator !== true &&
        proves(flow, (event) => ownsAssertions(event, summaries, context))
      ) {
        summaries.set(flow.start, { ...summary, asserts: true });
        changed = true;
      }
    }
  } while (changed);
  return summaries;
}

function parameterCall(event: ResolvedCallEvent, owner: number, index: number): boolean {
  return (
    event.binding.kind === "parameter" &&
    event.binding.owner === owner &&
    event.binding.parameter === index &&
    event.suffix.length === 0
  );
}

export function proves(
  flow: ResolvedFunctionFlow,
  satisfies: (event: ResolvedCallEvent) => boolean,
): boolean {
  const cache = new Map<string, boolean>();
  const proveRegion = (
    current: ResolvedFunctionFlow,
    predicate: (event: ResolvedCallEvent) => boolean,
  ): boolean => {
    if (current.returns.length === 0) {
      return false;
    }
    // Must-analysis uses the greatest fixed point so loop back-edges cannot erase an entry guarantee.
    const guaranteed = new Map(current.segments.map((segment) => [segment.id, true]));
    const iterations = current.iterations.filter((region) => {
      const key = `${region.start}:${region.end}`;
      const cached = cache.get(key);
      if (cached !== undefined) {
        return cached;
      }
      const result = proveRegion(
        {
          ...current,
          returns: region.exits,
          iterations: current.iterations.filter(
            (nested) => nested.start > region.start && nested.end <= region.end,
          ),
        },
        (event) => event.offset >= region.start && event.end <= region.end && satisfies(event),
      );
      cache.set(key, result);
      return result;
    });
    let changed;
    do {
      changed = false;
      for (const segment of current.segments) {
        if (guaranteed.get(segment.id) === false) {
          continue;
        }
        const direct =
          segment.events.some(predicate) ||
          iterations.some((region) => region.after?.includes(segment.id) === true);
        const inherited =
          segment.previous.length > 0 &&
          segment.previous.every((id) => guaranteed.get(id) === true);
        if (!direct && !inherited) {
          guaranteed.set(segment.id, false);
          changed = true;
        }
      }
    } while (changed);
    return current.returns.every((id) => guaranteed.get(id) === true);
  };
  return proveRegion(flow, satisfies);
}

function skipsOwnedTest(event: ResolvedCallEvent, contexts: ReadonlySet<number>): boolean {
  return (
    event.binding.kind === "parameter" &&
    event.binding.parameter === 0 &&
    event.binding.owner !== undefined &&
    contexts.has(event.binding.owner) &&
    event.suffix === ".skip"
  );
}

function callbackAsserts(
  event: ResolvedCallEvent,
  index: number,
  summaries: ReadonlyMap<number, FlowSummary>,
): boolean {
  const target = event.callbacks.get(index);
  return target !== undefined && summaries.get(target)?.asserts === true;
}

export interface AssertionContext {
  readonly tests: ReadonlySet<number>;
  readonly helpers: readonly AssertionHelper[];
  readonly wrappers: readonly TestWrapper[];
}

export function ownsAssertions(
  event: ResolvedCallEvent,
  summaries: ReadonlyMap<number, FlowSummary>,
  context: AssertionContext,
): boolean {
  if (event.evidence.kind === "deferred") {
    return false;
  }
  if (directAssertions(event, context)) {
    return true;
  }
  if (subtestCall(event, context.tests) && !event.caught) {
    return [...event.callbacks.values()].some((target) => summaries.get(target)?.asserts === true);
  }
  if (event.parallel !== undefined && !event.caught) {
    return summaries.get(event.parallel)?.asserts === true;
  }
  return delegatedAssertions(event, summaries, context.wrappers);
}

function directAssertions(event: ResolvedCallEvent, context: AssertionContext): boolean {
  return (
    (assertionCall(event, context.helpers) && !event.caught) || skipsOwnedTest(event, context.tests)
  );
}

function delegatedAssertions(
  event: ResolvedCallEvent,
  summaries: ReadonlyMap<number, FlowSummary>,
  wrappers: readonly TestWrapper[],
): boolean {
  if (event.caught || event.suffix.length > 0) {
    return false;
  }
  const wrapper = wrappers.find(
    (entry) =>
      event.binding.kind === "import" &&
      event.binding.source === entry.source &&
      event.binding.name === entry.name,
  );
  if (wrapper !== undefined) {
    return callbackAsserts(event, wrapper.callback, summaries);
  }
  if (event.binding.target === undefined) {
    return false;
  }
  const summary = summaries.get(event.binding.target);
  if (summary?.asserts === true) {
    return true;
  }
  return [...(summary?.calledCallbacks ?? [])].some((index) => {
    const callback = summaries.get(event.callbacks.get(index) ?? -1);
    const guaranteed =
      callback?.promise === true ? summary?.asynchronousCallbacks : summary?.synchronousCallbacks;
    return guaranteed?.has(index) === true && callback?.asserts === true;
  });
}
