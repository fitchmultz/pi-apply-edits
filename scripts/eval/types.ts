import { Type, type Static } from "typebox";

export type ArmName = "baseline" | "candidate";
export type ModelId = string;

export interface EvalArm {
  readonly name: ArmName;
  readonly extensionPath: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface TaskWorkspace {
  readonly workdir: string;
  readonly clean: () => Promise<void>;
}

export interface TaskVerification {
  readonly passed: boolean;
  readonly behaviorPassed: boolean;
  readonly unexpectedFiles: readonly string[];
  readonly missingEdits: readonly string[];
  readonly behaviorError?: string;
}

export interface EvalTask {
  readonly id: string;
  readonly prompt: string;
  readonly createWorkspace: (signal?: AbortSignal) => Promise<TaskWorkspace>;
  readonly verify: (
    workdir: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<TaskVerification>;
}

export interface EvalCell {
  readonly arm: ArmName;
  readonly model: ModelId;
  readonly task: string;
  readonly runIndex: number;
}

export interface MetricTotals {
  readonly editCalls: number;
  readonly editFailures: number;
  readonly partialFailures: number;
  readonly unfinishedEdits: number;
  readonly toolFailures: number;
  readonly firstTryEditCalls: number;
  readonly firstTryEditSuccesses: number;
  readonly retryCount: number;
  readonly postErrorReads: number;
  readonly bashEditFallbacks: number;
  readonly turns: number;
  readonly assistantMessages: number;
  readonly assistantErrors: number;
  readonly missingUsage: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly toolBreakdown: Readonly<Record<string, number>>;
  readonly errorCategories: Readonly<Record<string, number>>;
}

export interface RunMetrics extends MetricTotals {
  readonly assistantError?: string;
  readonly models: readonly string[];
  readonly responseModels: readonly string[];
  readonly firstEditTurn?: number;
  readonly firstEditFailures: number;
  readonly usageComplete: boolean;
}

export const observationSchema = Type.Object(
  {
    host: Type.String(),
    model: Type.String(),
    thinking: Type.String(),
    toolsMatch: Type.Boolean(),
    extensionMatch: Type.Boolean(),
    mutationTurns: Type.Integer(),
    bypassTurns: Type.Integer(),
    unattributedTurns: Type.Integer(),
    firstMutationShell: Type.Union([
      Type.Literal("none"),
      Type.Literal("bypass"),
      Type.Literal("unattributed"),
    ]),
    firstMutationTurn: Type.Union([Type.Integer(), Type.Null()]),
  },
  { additionalProperties: false },
);
export type Observation = Readonly<Static<typeof observationSchema>>;

export interface RunResult extends EvalCell {
  readonly wallTimeMs: number;
  readonly metrics: RunMetrics;
  readonly verification: TaskVerification;
  readonly firstMutation?: TaskVerification;
  readonly observation?: Observation;
  readonly passed: boolean;
  readonly processError?: string;
}

export interface ArmAggregate {
  readonly runs: number;
  readonly passes: number;
  readonly passRate: number;
  readonly firstPasses: number;
  readonly firstPassRate: number | null;
  readonly noRecoveryPasses: number;
  readonly recovered: number;
  readonly recoveredPartial: number;
  readonly bypassRuns: number;
  readonly shellAssistedPasses: number;
  readonly unattributedRuns: number;
  readonly unattributedPasses: number;
  readonly acceptedButIncorrect: number;
  readonly acceptedThenCompleted: number;
  readonly incompleteUsageRuns: number;
  readonly tokensPerSuccess: number | null;
  readonly observedTokensPerSuccess: number | null;
  readonly wrongFileRuns: number;
  readonly processErrors: number;
  readonly wallTimeMs: number;
  readonly metrics: MetricTotals;
}

export interface Comparison {
  readonly baseline: ArmAggregate;
  readonly candidate: ArmAggregate;
  readonly delta: {
    readonly passRate: number;
    readonly firstPassRate: number | null;
    readonly tokensPerSuccess: number | null;
    readonly wrongFileRuns: number;
    readonly wallTimeMs: number;
    readonly metrics: MetricTotals;
  };
}

export interface ModelAggregate extends Comparison {
  readonly model: ModelId;
}

export interface GateThresholds {
  /** Maximum absolute drop in first mutation turn correctness, in percentage points. */
  readonly firstTryDropPp: number;
  /** Maximum relative increase in summed wall time or total tokens, in percent. */
  readonly wallTimeIncreasePct: number;
  readonly tokenIncreasePct: number;
}

export interface ModelGateResult {
  readonly model: ModelId;
  readonly passed: boolean;
  readonly reasons: readonly string[];
}

export interface RegressionGate {
  readonly passed: boolean;
  readonly thresholds: GateThresholds;
  readonly models: readonly ModelGateResult[];
}

export interface EvalReport {
  readonly overall: Comparison;
  readonly models: readonly ModelAggregate[];
  readonly gate: RegressionGate;
}

export interface EvalRunMetadata {
  readonly startedAt: string;
  readonly thinking: string;
  readonly tools: readonly string[];
  readonly repeats: number;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly models: readonly ModelId[];
  readonly tasks: readonly string[];
  readonly arms: readonly {
    readonly name: ArmName;
    readonly extensionPath: string;
    readonly environmentKeys: readonly string[];
  }[];
}

export const DEFAULT_TIMEOUT_MS = 180_000;
