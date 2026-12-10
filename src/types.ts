export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type StepInfo = { readonly action: string; readonly kind: 'action' | 'environment'; readonly param?: JsonValue };
export type TraceStep = StepInfo;
export type ActionSpec<W, P = unknown> = { params?(w: W): readonly P[]; when?(w: W, p: P): boolean; next(w: W, p: P): W };
export type InvariantSpec<W> = { readonly claim: string; holds(w: W): boolean };
export type StepInvariantSpec<W> = { readonly claim: string; holds(prev: W, step: StepInfo, next: W): boolean };
export type ReachableSpec<W> = { readonly claim: string; goal(w: W): boolean };
export type FaultSpec = { readonly swap: Readonly<Record<string, (...args: never[]) => unknown>>; readonly breaks: readonly string[] };

export type ModelSpec<W> = {
  readonly subjects: Readonly<Record<string, Record<string, unknown>>>;
  readonly init: readonly W[];
  readonly actions: Readonly<Record<string, ActionSpec<W>>>;
  readonly environment?: Readonly<Record<string, ActionSpec<W>>>;
  readonly invariants: Readonly<Record<string, InvariantSpec<W>>>;
  readonly steps?: Readonly<Record<string, StepInvariantSpec<W>>>;
  readonly reachable?: Readonly<Record<string, ReachableSpec<W>>>;
  readonly faults: Readonly<Record<string, FaultSpec>>;
  bound?(w: W): boolean;
  terminal?(w: W): boolean;
  readonly maxStates?: number;
};

export type Model<W> = { readonly spec: ModelSpec<W> };
export type Trace<W = JsonValue> = { readonly init: W; readonly steps: readonly TraceStep[]; readonly fault?: string };
export type PropertyViolation<W = JsonValue> = {
  readonly property: string;
  readonly kind: 'invariant' | 'step' | 'reachable' | 'deadlock';
  readonly claim: string;
  readonly trace: Trace<W>;
};
export type FailureKind = 'invariant' | 'step' | 'reachable' | 'deadlock' | 'soundness' | 'purity' | 'determinism' | 'vacuity' | 'fault' | 'limit';
export type CheckFailure = { readonly kind: FailureKind; readonly message: string; readonly property?: string; readonly trace?: Trace };
export type FaultReport<W = JsonValue> = { readonly broken: readonly string[]; readonly violations: Readonly<Record<string, PropertyViolation<W>>> };

type CheckResultBase<W> = {
  readonly states: number;
  readonly edges: number;
  readonly subjects: Readonly<Record<string, readonly string[]>>;
  readonly faults: Readonly<Record<string, FaultReport<W>>>;
};

export type CheckResult<W = JsonValue> =
  | (CheckResultBase<W> & {
      readonly verdict: 'verified';
      readonly truncatedByBound: 0;
      readonly violations: readonly [];
      readonly failures: readonly [];
    })
  | (CheckResultBase<W> & {
      readonly verdict: 'verified_within_bound';
      readonly truncatedByBound: number;
      readonly violations: readonly [];
      readonly failures: readonly [];
    })
  | (CheckResultBase<W> & {
      readonly verdict: 'counterexample';
      readonly truncatedByBound: number;
      readonly violations: readonly PropertyViolation<W>[];
      readonly failures: readonly CheckFailure[];
    })
  | (CheckResultBase<W> & {
      readonly verdict: 'invalid_model';
      readonly truncatedByBound: number;
      readonly violations: readonly PropertyViolation<W>[];
      readonly failures: readonly CheckFailure[];
    });

export type ReplayResult<W> =
  | { readonly status: 'ok'; readonly finalState: W }
  | { readonly status: 'violated'; readonly finalState: W; readonly violated: readonly string[] }
  | { readonly status: 'error'; readonly finalState: W; readonly violated: readonly string[]; readonly error: string };
