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
  readonly createWorkspace: () => Promise<TaskWorkspace>;
  readonly verify: (workdir: string, timeoutMs?: number) => Promise<TaskVerification>;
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
  readonly firstTryEditCalls: number;
  readonly firstTryEditSuccesses: number;
  readonly retryCount: number;
  readonly postErrorReads: number;
  readonly bashEditFallbacks: number;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly toolBreakdown: Readonly<Record<string, number>>;
  readonly errorCategories: Readonly<Record<string, number>>;
}

export interface RunMetrics extends MetricTotals {
  readonly assistantError?: string;
}

export interface RunResult extends EvalCell {
  readonly wallTimeMs: number;
  readonly metrics: RunMetrics;
  readonly verification: TaskVerification;
  readonly passed: boolean;
  readonly processError?: string;
}

export interface ArmAggregate {
  readonly runs: number;
  readonly passes: number;
  readonly passRate: number;
  readonly firstTryAcceptance: number | null;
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
    readonly firstTryAcceptance: number | null;
    readonly wrongFileRuns: number;
    readonly wallTimeMs: number;
    readonly metrics: MetricTotals;
  };
}

export interface ModelAggregate extends Comparison {
  readonly model: ModelId;
}

export interface GateThresholds {
  /** Maximum absolute drop in first-try acceptance, in percentage points. */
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
