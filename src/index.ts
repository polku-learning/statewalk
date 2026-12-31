import { brandModel } from './brand.js';

declare const usesBrand: unique symbol;
declare const modelBrand: unique symbol;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type JsonCompatible<T> = T extends JsonValue
  ? T
  : T extends readonly (infer U)[]
    ? readonly JsonCompatible<U>[]
    : T extends (...args: readonly never[]) => unknown
      ? never
      : T extends
            | Date
            | RegExp
            | Map<unknown, unknown>
            | Set<unknown>
            | WeakMap<object, unknown>
            | WeakSet<object>
            | Error
            | Promise<unknown>
        ? never
        : T extends object
          ? { readonly [K in keyof T]: K extends string ? JsonCompatible<T[K]> : never }
          : never;

export type UsesSubject<T extends Record<string, unknown> = Record<string, unknown>> = T & {
  readonly [usesBrand]: true;
};

type FnValue = (...args: never[]) => unknown;
type SubjectMap = Readonly<Record<string, UsesSubject<Record<string, unknown>>>>;

type SubjectSwapEntries<S extends Readonly<Record<string, Record<string, unknown>>>> = {
  [SK in keyof S & string]: string extends keyof S[SK]
    ? { readonly key: `${SK}.${string}`; readonly fn: FnValue }
    : {
        [FK in keyof S[SK] & string]: S[SK][FK] extends FnValue
          ? { readonly key: `${SK}.${FK}`; readonly fn: S[SK][FK] }
          : never;
      }[keyof S[SK] & string];
}[keyof S & string];

export type SubjectSwaps<S extends Readonly<Record<string, Record<string, unknown>>>> =
  string extends keyof S
    ? Readonly<Record<string, FnValue>>
    : {
        readonly [E in SubjectSwapEntries<S> as E['key']]: E['fn'];
      };

export type StepInfo<ActionName extends string = string, EnvName extends string = string> =
  | { readonly kind: 'action'; readonly action: ActionName; readonly param?: JsonValue }
  | { readonly kind: 'environment'; readonly action: EnvName; readonly param?: JsonValue };
export type TraceStep = StepInfo;

export type ActionSpec<W, P = unknown> = {
  readonly params?: (w: W) => readonly P[];
  readonly when?: (w: W, p: NoInfer<P>) => boolean;
  readonly next: (w: W, p: NoInfer<P>) => W;
};

type ResolveActionParam<P> = [unknown] extends [P] ? undefined : P;

type TypedActionSpec<W, P, IsWide extends boolean = false> = {
  readonly params?: (w: W) => readonly P[];
  readonly when?: (w: W, p: NoInfer<IsWide extends true ? never : ResolveActionParam<P>>) => boolean;
  readonly next: (w: W, p: NoInfer<IsWide extends true ? never : ResolveActionParam<P>>) => W;
} & ([unknown] extends [NoInfer<P>]
  ? unknown
  : NoInfer<P> extends JsonCompatible<NoInfer<P>>
    ? unknown
    : { readonly params?: (w: W) => readonly JsonCompatible<NoInfer<P>>[] });

export type InvariantSpec<W> = {
  readonly claim: string;
  readonly holds: (w: W) => boolean;
};
export type StepInvariantSpec<W, ActionName extends string = string, EnvName extends string = string> = {
  readonly claim: string;
  readonly holds: (prev: W, step: StepInfo<ActionName, EnvName>, next: W) => boolean;
};
export type ReachableSpec<W> = {
  readonly claim: string;
  readonly goal: (w: W) => boolean;
};
export type FaultSpec<
  Swaps extends Readonly<Record<string, FnValue>> = Readonly<Record<string, FnValue>>,
  BreakName extends string = string,
> = {
  readonly swap: Partial<Swaps>;
  readonly breaks: readonly BreakName[];
};

export type ModelSpec<W = JsonValue> = {
  readonly subjects: SubjectMap;
  readonly init: readonly W[];
  readonly actions: Readonly<Record<string, ActionSpec<W>>>;
  readonly environment?: Readonly<Record<string, ActionSpec<W>>>;
  readonly invariants: Readonly<Record<string, InvariantSpec<W>>>;
  readonly steps?: Readonly<Record<string, StepInvariantSpec<W>>>;
  readonly reachable?: Readonly<Record<string, ReachableSpec<W>>>;
  readonly faults: Readonly<Record<string, FaultSpec>>;
  readonly bound?: (w: W) => boolean;
  readonly terminal?: (w: W) => boolean;
  readonly maxStates?: number;
};

type TypedModelSpec<
  W,
  S extends SubjectMap,
  ActionKey extends string,
  A extends Readonly<Record<string, unknown>>,
  EnvKey extends string,
  E extends Readonly<Record<string, unknown>>,
  InvKey extends string,
  StepKey extends string,
  ReachKey extends string,
> = {
  readonly subjects: S;
  readonly init: readonly W[];
  readonly actions: Readonly<Record<ActionKey, { readonly next: (...args: readonly never[]) => W }>> & {
    readonly [K in keyof A]: TypedActionSpec<W, A[K], string extends keyof A ? true : false>;
  };
  readonly environment?: Readonly<Record<EnvKey, { readonly next: (...args: readonly never[]) => W }>> & {
    readonly [K in keyof E]: TypedActionSpec<W, E[K], string extends keyof E ? true : false>;
  };
  readonly invariants: Readonly<Record<InvKey, InvariantSpec<W>>>;
  readonly steps?: string extends NoInfer<ActionKey>
    ? Readonly<Record<string, StepInvariantSpec<W>>>
    : Readonly<Record<StepKey, StepInvariantSpec<W, NoInfer<ActionKey>, NoInfer<EnvKey>>>>;
  readonly reachable?: string extends NoInfer<ActionKey>
    ? Readonly<Record<string, ReachableSpec<W>>>
    : Readonly<Record<ReachKey, ReachableSpec<W>>>;
  readonly faults: Readonly<
    Record<
      string,
      FaultSpec<SubjectSwaps<NoInfer<S>>, NoInfer<InvKey | StepKey | ReachKey> | 'deadlock'>
    >
  >;
  readonly bound?: (w: W) => boolean;
  readonly terminal?: (w: W) => boolean;
  readonly maxStates?: number;
};

export type Model<W = JsonValue> = {
  readonly spec: ModelSpec<W>;
  readonly [modelBrand]: true;
};
export type Trace<W = JsonValue> = {
  readonly init: W;
  readonly steps: readonly TraceStep[];
  readonly fault?: string;
};
export type PropertyViolation<W = JsonValue> = {
  readonly property: string;
  readonly kind: 'invariant' | 'step' | 'reachable' | 'deadlock';
  readonly claim: string;
  readonly trace: Trace<W>;
};
export type FailureKind =
  | 'invariant'
  | 'step'
  | 'reachable'
  | 'deadlock'
  | 'soundness'
  | 'purity'
  | 'determinism'
  | 'vacuity'
  | 'fault'
  | 'limit';
export type CheckFailure<W = JsonValue> =
  | {
      readonly kind: 'limit';
      readonly message: string;
      readonly property?: string;
      readonly trace: Trace<W>;
      readonly failedStep?: number;
    }
  | {
      readonly kind: Exclude<FailureKind, 'limit'>;
      readonly message: string;
      readonly property?: string;
      readonly trace?: Trace<W>;
      readonly failedStep?: number;
    };
export type FaultReport<W = JsonValue> = {
  readonly broken: readonly string[];
  readonly violations: Readonly<Record<string, PropertyViolation<W>>>;
};

type CheckResultBase<W> = {
  readonly states: number;
  readonly edges: number;
  readonly maxShortestSteps: number;
  readonly subjects: Readonly<Record<string, readonly string[]>>;
  readonly faults: Readonly<Record<string, FaultReport<W>>>;
  readonly unknownReachables: readonly string[];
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
      readonly failures: readonly CheckFailure<W>[];
    })
  | (CheckResultBase<W> & {
      readonly verdict: 'invalid_model';
      readonly truncatedByBound: number;
      readonly violations: readonly PropertyViolation<W>[];
      readonly failures: readonly CheckFailure<W>[];
    });

export type ReplayResult<W = JsonValue> =
  | { readonly status: 'ok'; readonly finalState: W; readonly states: readonly W[]; readonly unknownReachables: readonly string[] }
  | { readonly status: 'violated'; readonly finalState: W; readonly states: readonly W[]; readonly violated: readonly string[]; readonly unknownReachables: readonly string[] }
  | {
      readonly status: 'error';
      readonly finalState: W;
      readonly states: readonly W[];
      readonly violated: readonly string[];
      readonly error: string;
      readonly failedStep?: number;
      readonly unknownReachables: readonly string[];
    };

type ScopeGate = { active: boolean };
type SwapFn = (...args: readonly unknown[]) => unknown;
type HandleScope = {
  readonly gate: ScopeGate | null;
  readonly called: Set<string> | null;
  readonly overrides: ReadonlyMap<string, SwapFn> | null;
};
type UsesHandle = {
  readonly target: Record<string, unknown>;
  readonly pushScope: (scope: HandleScope) => void;
  readonly popScope: () => void;
};
type Hash4 = {
  readonly h0: number;
  readonly h1: number;
  readonly h2: number;
  readonly h3: number;
};
type ActionEntry<W> = {
  readonly name: string;
  readonly kind: 'action' | 'environment';
  readonly key: string;
  readonly keyHash: Hash4 | undefined;
  readonly spec: ActionSpec<W>;
};
type GraphNode<W> = {
  readonly id: number;
  state: W | undefined;
  key: string | undefined;
  readonly parentId: number | null;
  readonly viaStep: TraceStep | null;
};
type ActionStats = {
  fired: boolean;
  sawTrue: boolean;
  sawFalse: boolean;
  sawMultiFiredParams: boolean;
  sawFalseOnFiredParam: boolean;
  firedParamKeys: Set<string>;
  sawFalseParamKeys: Set<string>;
  sawSelfLoop: boolean;
  sawBoundPruned: boolean;
};
type TerminalStats = { sawTrue: boolean; sawFalse: boolean };
type PathSegment = string | number;
type EvaluatedTransition<W> = {
  readonly entry: ActionEntry<W>;
  readonly stepInfo: TraceStep;
  readonly paramKey: string;
  readonly nextState: W;
  readonly nextKey: string;
  readonly isSelfLoop: boolean;
};
type StateEvaluation = {
  readonly hasNonSelfOut: boolean;
  readonly truncatedByBound: boolean;
  readonly isTerminal: boolean;
  readonly isDeadlock: boolean;
  readonly stoppedEarly: boolean;
};
type FrozenKeyStaging = {
  readonly objs: object[];
  readonly keys: string[];
};
type EvalHooks = {
  readonly doubleCheck: boolean;
  readonly frozenKeys: WeakMap<object, string>;
  readonly frozenKeyStaging: FrozenKeyStaging;
  readonly checkTerminalSoundness: boolean;
  readonly runGuard: <T>(fn: () => T, label: string, extraStep?: TraceStep) => T;
  readonly runBool: (fn: () => unknown, label: string, extraStep?: TraceStep) => boolean;
  readonly failDeterminism: (label: string, extraStep?: TraceStep) => never;
  readonly failSoundness: (message: string) => never;
  readonly actionStats?: ReadonlyMap<string, ActionStats>;
  readonly terminalStats?: TerminalStats;
};
type ExploreMode =
  | { readonly kind: 'base' }
  | { readonly kind: 'reversed'; readonly referenceKeys: ReadonlyMap<string, number> }
  | {
      readonly kind: 'fault';
      readonly faultName: string;
      readonly stopWhenBroken: ReadonlySet<string>;
      readonly referenceKeys?: ReadonlyMap<string, number>;
    };
type ExploreOutcome<W> = {
  readonly states: number;
  readonly edges: number;
  readonly maxShortestSteps: number;
  readonly truncatedByBound: number;
  keyToId: ReadonlyMap<string, number> | undefined;
  readonly keyMismatch: boolean;
  readonly transitionDigest0: number;
  readonly transitionDigest1: number;
  readonly transitionDigest2: number;
  readonly transitionDigest3: number;
  readonly stoppedEarly: boolean;
  readonly unknownReachables: readonly string[];
  readonly violations: Map<string, PropertyViolation<W>>;
  readonly failures: CheckFailure<W>[];
  readonly actionStats: Map<string, ActionStats> | undefined;
  readonly terminalStats: TerminalStats | undefined;
  readonly initPaths: Map<string, readonly PathSegment[]> | undefined;
  readonly changedFields: Set<string> | undefined;
  readonly frozenInits: readonly W[];
};

class AbortExplore<W = JsonValue> extends Error {
  readonly failure: CheckFailure<W>;
  constructor(failure: CheckFailure<W>) {
    super(failure.message);
    this.failure = failure;
  }
}

const DEFAULT_MAX_STATES = 100_000;
const STRING_SEED_0 = 0x243f6a88;
const STRING_SEED_1 = 0x85a308d3;
const STRING_SEED_2 = 0x13198a2e;
const STRING_SEED_3 = 0x03707344;
const TRANSITION_SEED_0 = 0xa4093822;
const TRANSITION_SEED_1 = 0x299f31d0;
const TRANSITION_SEED_2 = 0x082efa98;
const TRANSITION_SEED_3 = 0xec4e6c89;
const STATE_SEED_0 = 0x452821e6;
const STATE_SEED_1 = 0x38d01377;
const STATE_SEED_2 = 0xbe5466cf;
const STATE_SEED_3 = 0x34e90c6c;
const GOAL_SEED_0 = 0xc0ac29b7;
const GOAL_SEED_1 = 0xc97c50dd;
const GOAL_SEED_2 = 0x3f84d5b5;
const GOAL_SEED_3 = 0xb5470917;
const usesHandles = new WeakMap<object, UsesHandle>();

function fmix32(z: number): number {
  let x = z | 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

function hashString4(s: string): Hash4 {
  const len = s.length;
  let h0 = fmix32(STRING_SEED_0 ^ len);
  let h1 = fmix32(STRING_SEED_1 ^ len);
  let h2 = fmix32(STRING_SEED_2 ^ len);
  let h3 = fmix32(STRING_SEED_3 ^ len);
  let i = 0;
  while (i + 1 < len) {
    const word = s.charCodeAt(i) | (s.charCodeAt(i + 1) << 16);
    h0 = fmix32(h0 ^ word);
    h1 = fmix32(h1 ^ word);
    h2 = fmix32(h2 ^ word);
    h3 = fmix32(h3 ^ word);
    i += 2;
  }
  if (i < len) {
    const tail = s.charCodeAt(i);
    h0 = fmix32(h0 ^ tail);
    h1 = fmix32(h1 ^ tail);
    h2 = fmix32(h2 ^ tail);
    h3 = fmix32(h3 ^ tail);
  }
  return { h0, h1, h2, h3 };
}

const EMPTY_PARAM_HASH = hashString4('');

function mixTransitionLane(seed: number, fromRefId: number, keyH: number, paramH: number, toRefId: number): number {
  let h = fmix32(seed ^ fromRefId);
  h = fmix32(h ^ keyH);
  h = fmix32(h ^ paramH);
  return fmix32(h ^ toRefId);
}

function mixStateOutcomeLane(seed: number, fromRefId: number, flags: number): number {
  return fmix32(fmix32(seed ^ fromRefId) ^ flags);
}

function mixGoalLane(seed: number, fromRefId: number, goalNameH: number, holds: number): number {
  return fmix32(fmix32(fmix32(seed ^ fromRefId) ^ goalNameH) ^ holds);
}

function resolveMaxStates(maxStates: number | undefined): { readonly value: number } | { readonly error: string } {
  if (maxStates === undefined) return { value: DEFAULT_MAX_STATES };
  if (typeof maxStates === 'number' && Number.isSafeInteger(maxStates) && maxStates >= 1) {
    return { value: maxStates };
  }
  return { error: `maxStates must be a positive safe integer, got ${String(maxStates)}` };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const EMPTY_INTERNAL_ARRAY: readonly never[] = Object.freeze([]);

function assertPlainArrayShape(
  value: readonly unknown[],
  len: number,
  path: readonly PathSegment[],
  label: string,
): void {
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`Array subclass not allowed at ${formatErrorPath(label, path)}`);
  }
  const keyCount = Reflect.ownKeys(value).length;
  if (keyCount !== len + 1) {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(`Symbol property not allowed at ${formatErrorPath(label, path)}`);
    }
    if (keyCount > len + 1) {
      throw new Error(`Extra array property not allowed at ${formatErrorPath(label, path)}`);
    }
  }
}

function readPlainArrayElement(
  value: readonly unknown[],
  index: number,
  path: readonly PathSegment[],
  label: string,
): unknown {
  const desc = Object.getOwnPropertyDescriptor(value, index);
  if (desc === undefined) throw new Error(`Sparse array hole at ${formatErrorPath(label, path)}[${index}]`);
  if (desc.get !== undefined || desc.set !== undefined) {
    throw new Error(`Accessor property not allowed at ${formatErrorPath(label, path)}[${index}]`);
  }
  if (!desc.enumerable) {
    throw new Error(`Non-enumerable property not allowed at ${formatErrorPath(label, path)}[${index}]`);
  }
  return desc.value;
}

function readOwnEnumerableDataValue(
  value: Record<string, unknown>,
  key: string,
  path: readonly PathSegment[],
  label: string,
): unknown {
  const desc = Object.getOwnPropertyDescriptor(value, key);
  if (desc === undefined) throw new Error(`Missing property descriptor at ${formatErrorPath(label, path)}.${key}`);
  if (desc.get !== undefined || desc.set !== undefined) {
    throw new Error(`Accessor property not allowed at ${formatErrorPath(label, path)}.${key}`);
  }
  if (!desc.enumerable) {
    throw new Error(`Non-enumerable property not allowed at ${formatErrorPath(label, path)}.${key}`);
  }
  return desc.value;
}

function formatErrorPath(label: string, path: readonly PathSegment[]): string {
  let out = label;
  for (let i = 0; i < path.length; i += 1) {
    const seg = path[i]!;
    if (typeof seg === 'number') {
      out += `[${seg}]`;
    } else if (SAFE_PATH_KEY.test(seg)) {
      out += `.${seg}`;
    } else {
      out += `[${JSON.stringify(seg)}]`;
    }
  }
  return out;
}

function createFrozenKeyStaging(): FrozenKeyStaging {
  return { objs: [], keys: [] };
}

function clearFrozenKeyStaging(staging: FrozenKeyStaging): void {
  staging.objs.length = 0;
  staging.keys.length = 0;
}

function commitFrozenKeyStaging(frozenKeys: WeakMap<object, string>, staging: FrozenKeyStaging): void {
  const { objs, keys } = staging;
  for (let i = 0; i < objs.length; i += 1) {
    frozenKeys.set(objs[i]!, keys[i]!);
  }
  objs.length = 0;
  keys.length = 0;
}

function freezeAndKeyValue(
  value: unknown,
  path: PathSegment[],
  label: string,
  seen: Set<object>,
  frozenKeys: WeakMap<object, string>,
  staging?: FrozenKeyStaging,
): { readonly value: unknown; readonly key: string } {
  if (value === null) return { value: null, key: 'null' };
  if (typeof value === 'boolean') return { value, key: value ? 'true' : 'false' };
  if (typeof value === 'string') return { value, key: JSON.stringify(value) };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${formatErrorPath(label, path)}: ${String(value)}`);
    const normalized = Object.is(value, -0) ? 0 : value;
    return { value: normalized, key: String(normalized) };
  }
  if (typeof value === 'object' && Object.isFrozen(value)) {
    const cached = frozenKeys.get(value);
    if (cached !== undefined) return { value, key: cached };
  }
  if (Array.isArray(value)) {
    const len = value.length;
    if (len === 0) {
      assertPlainArrayShape(value, 0, path, label);
      const frozen = Object.freeze([]);
      if (staging !== undefined) {
        staging.objs.push(frozen);
        staging.keys.push('[]');
      }
      return { value: frozen, key: '[]' };
    }
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    assertPlainArrayShape(value, len, path, label);
    seen.add(value);
    const out: unknown[] = new Array(len);
    let key = '[';
    for (let i = 0; i < len; i += 1) {
      const element = readPlainArrayElement(value, i, path, label);
      if (i > 0) key += ',';
      if (element === null) {
        out[i] = null;
        key += 'null';
      } else if (typeof element === 'boolean') {
        out[i] = element;
        key += element ? 'true' : 'false';
      } else if (typeof element === 'string') {
        out[i] = element;
        key += JSON.stringify(element);
      } else if (typeof element === 'number') {
        if (!Number.isFinite(element)) {
          throw new Error(`Non-finite number at ${formatErrorPath(label, path)}[${i}]: ${String(element)}`);
        }
        const normalized = Object.is(element, -0) ? 0 : element;
        out[i] = normalized;
        key += String(normalized);
      } else {
        path.push(i);
        const child = freezeAndKeyValue(element, path, label, seen, frozenKeys, staging);
        path.pop();
        out[i] = child.value;
        key += child.key;
      }
    }
    seen.delete(value);
    const frozen = Object.freeze(out);
    const fullKey = `${key}]`;
    if (staging !== undefined) {
      staging.objs.push(frozen);
      staging.keys.push(fullKey);
    }
    return { value: frozen, key: fullKey };
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(`Symbol property not allowed at ${formatErrorPath(label, path)}`);
    seen.add(value);
    const keys = Object.getOwnPropertyNames(value);
    const len = keys.length;
    const dst: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    if (len === 0) {
      seen.delete(value);
      const frozen = Object.freeze(dst);
      if (staging !== undefined) {
        staging.objs.push(frozen);
        staging.keys.push('{}');
      }
      return { value: frozen, key: '{}' };
    }
    if (len > 1) keys.sort();
    let key = '{';
    for (let i = 0; i < len; i += 1) {
      const k = keys[i]!;
      const propValue = readOwnEnumerableDataValue(value, k, path, label);
      path.push(k);
      const child = freezeAndKeyValue(propValue, path, label, seen, frozenKeys, staging);
      path.pop();
      if (k === '__proto__') {
        Object.defineProperty(dst, k, {
          value: child.value,
          enumerable: true,
          writable: false,
          configurable: false,
        });
      } else {
        dst[k] = child.value;
      }
      if (i > 0) key += ',';
      key += `${JSON.stringify(k)}:${child.key}`;
    }
    seen.delete(value);
    const frozen = Object.freeze(dst);
    const fullKey = `${key}}`;
    if (staging !== undefined) {
      staging.objs.push(frozen);
      staging.keys.push(fullKey);
    }
    return { value: frozen, key: fullKey };
  }
  throw new Error(`Non-JSON value at ${formatErrorPath(label, path)}: ${Object.prototype.toString.call(value)}`);
}

function freezeAndKey<T>(
  value: T,
  label: string,
  frozenKeys: WeakMap<object, string>,
  staging?: FrozenKeyStaging,
): { readonly value: T; readonly key: string } {
  if (staging !== undefined) clearFrozenKeyStaging(staging);
  const res = freezeAndKeyValue(value, [], label, new Set<object>(), frozenKeys, staging);
  return { value: res.value as T, key: res.key };
}

function validateAndKeyValue(
  value: unknown,
  path: PathSegment[],
  label: string,
  seen: Set<object>,
  frozenKeys: WeakMap<object, string>,
): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${formatErrorPath(label, path)}: ${String(value)}`);
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'object' && Object.isFrozen(value)) {
    const cached = frozenKeys.get(value);
    if (cached !== undefined) return cached;
  }
  if (Array.isArray(value)) {
    const len = value.length;
    if (len === 0) {
      assertPlainArrayShape(value, 0, path, label);
      return '[]';
    }
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    assertPlainArrayShape(value, len, path, label);
    seen.add(value);
    let key = '[';
    for (let i = 0; i < len; i += 1) {
      const element = readPlainArrayElement(value, i, path, label);
      if (i > 0) key += ',';
      if (element === null) {
        key += 'null';
      } else if (typeof element === 'boolean') {
        key += element ? 'true' : 'false';
      } else if (typeof element === 'string') {
        key += JSON.stringify(element);
      } else if (typeof element === 'number') {
        if (!Number.isFinite(element)) {
          throw new Error(`Non-finite number at ${formatErrorPath(label, path)}[${i}]: ${String(element)}`);
        }
        key += Object.is(element, -0) ? '0' : String(element);
      } else {
        path.push(i);
        key += validateAndKeyValue(element, path, label, seen, frozenKeys);
        path.pop();
      }
    }
    seen.delete(value);
    return `${key}]`;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(`Symbol property not allowed at ${formatErrorPath(label, path)}`);
    seen.add(value);
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > 1) keys.sort();
    let key = '{';
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      const propValue = readOwnEnumerableDataValue(value, k, path, label);
      path.push(k);
      const childKey = validateAndKeyValue(propValue, path, label, seen, frozenKeys);
      path.pop();
      if (i > 0) key += ',';
      key += `${JSON.stringify(k)}:${childKey}`;
    }
    seen.delete(value);
    return `${key}}`;
  }
  throw new Error(`Non-JSON value at ${formatErrorPath(label, path)}: ${Object.prototype.toString.call(value)}`);
}

function validateAndKey(value: unknown, label: string, frozenKeys: WeakMap<object, string>): string {
  return validateAndKeyValue(value, [], label, new Set<object>(), frozenKeys);
}

function freezeAndDeduplicateParams(
  rawParams: readonly unknown[],
  label: string,
  frozenKeys: WeakMap<object, string>,
): { readonly params: readonly unknown[]; readonly paramKeys: readonly string[]; readonly key: string; readonly itemKeys: ReadonlySet<string> } {
  const cachedKey = Object.isFrozen(rawParams) ? frozenKeys.get(rawParams) : undefined;
  const len = rawParams.length;
  if (cachedKey !== undefined) {
    if (len === 0) {
      return { params: EMPTY_INTERNAL_ARRAY, paramKeys: EMPTY_INTERNAL_ARRAY, key: '[]', itemKeys: new Set<string>() };
    }
    const unique: unknown[] = [];
    const paramKeys: string[] = [];
    const itemKeys = new Set<string>();
    for (let i = 0; i < len; i += 1) {
      const element = rawParams[i];
      let elemKey: string;
      if (element === null) {
        elemKey = 'null';
      } else if (typeof element === 'boolean') {
        elemKey = element ? 'true' : 'false';
      } else if (typeof element === 'string') {
        elemKey = JSON.stringify(element);
      } else if (typeof element === 'number') {
        elemKey = String(element);
      } else {
        elemKey = (Object.isFrozen(element as object) ? frozenKeys.get(element as object) : undefined) ?? canonicalKey(element, frozenKeys);
      }
      if (!itemKeys.has(elemKey)) {
        itemKeys.add(elemKey);
        unique.push(element);
        paramKeys.push(elemKey);
      }
    }
    return { params: unique, paramKeys, key: cachedKey, itemKeys };
  }
  if (len === 0) {
    assertPlainArrayShape(rawParams, 0, EMPTY_INTERNAL_ARRAY, label);
    return { params: EMPTY_INTERNAL_ARRAY, paramKeys: EMPTY_INTERNAL_ARRAY, key: '[]', itemKeys: new Set<string>() };
  }
  assertPlainArrayShape(rawParams, len, EMPTY_INTERNAL_ARRAY, label);
  let seen: Set<object> | undefined = undefined;
  let path: PathSegment[] | undefined = undefined;
  const unique: unknown[] = [];
  const paramKeys: string[] = [];
  const itemKeys = new Set<string>();
  let fullKey = '[';
  for (let i = 0; i < len; i += 1) {
    const element = readPlainArrayElement(rawParams, i, EMPTY_INTERNAL_ARRAY, label);
    let elemValue: unknown;
    let elemKey: string;
    if (element === null) {
      elemValue = null;
      elemKey = 'null';
    } else if (typeof element === 'boolean') {
      elemValue = element;
      elemKey = element ? 'true' : 'false';
    } else if (typeof element === 'string') {
      elemValue = element;
      elemKey = JSON.stringify(element);
    } else if (typeof element === 'number') {
      if (!Number.isFinite(element)) {
        throw new Error(`Non-finite number at ${formatErrorPath(label, EMPTY_INTERNAL_ARRAY)}[${i}]: ${String(element)}`);
      }
      const normalized = Object.is(element, -0) ? 0 : element;
      elemValue = normalized;
      elemKey = String(normalized);
    } else {
      if (seen === undefined) seen = new Set<object>([rawParams]);
      if (path === undefined) path = [];
      path.push(i);
      const child = freezeAndKeyValue(element, path, label, seen, frozenKeys);
      path.pop();
      elemValue = child.value;
      elemKey = child.key;
    }
    if (i > 0) fullKey += ',';
    fullKey += elemKey;
    if (!itemKeys.has(elemKey)) {
      itemKeys.add(elemKey);
      unique.push(elemValue);
      paramKeys.push(elemKey);
    }
  }
  if (seen !== undefined) seen.delete(rawParams);
  return { params: unique, paramKeys, key: `${fullKey}]`, itemKeys };
}

function canonicalKey(value: unknown, frozenKeys?: WeakMap<object, string>): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (frozenKeys !== undefined && typeof value === 'object' && Object.isFrozen(value)) {
    const cached = frozenKeys.get(value);
    if (cached !== undefined) return cached;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalKey(item, frozenKeys)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalKey(obj[k], frozenKeys)}`).join(',')}}`;
}

function collectLeafPaths(value: unknown, segments: readonly PathSegment[], out: Map<string, readonly PathSegment[]>): void {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0) {
      for (const key of keys) {
        collectLeafPaths(value[key], [...segments, key], out);
      }
      return;
    }
  }
  if (Array.isArray(value) && value.length > 0) {
    if (value.some((item) => isPlainObject(item) || Array.isArray(item))) {
      for (let i = 0; i < value.length; i += 1) {
        collectLeafPaths(value[i], [...segments, i], out);
      }
      return;
    }
  }
  if (segments.length > 0) {
    const key = JSON.stringify(segments);
    if (!out.has(key)) out.set(key, segments);
  }
}

const SAFE_PATH_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatPath(segments: readonly PathSegment[]): string {
  let out = '';
  for (const seg of segments) {
    if (typeof seg === 'number') {
      out += `[${seg}]`;
    } else if (SAFE_PATH_KEY.test(seg)) {
      out += out.length === 0 ? seg : `.${seg}`;
    } else {
      const quoted = JSON.stringify(seg);
      out += out.length === 0 ? quoted : `[${quoted}]`;
    }
  }
  return out;
}

const ABSENT = Symbol('absent');

function readPathValue(state: unknown, segments: readonly PathSegment[]): unknown {
  let cursor: unknown = state;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (typeof seg === 'number') {
      if (!Array.isArray(cursor) || seg < 0 || seg >= cursor.length) return ABSENT;
      cursor = cursor[seg];
    } else {
      if (!isPlainObject(cursor) || !Object.hasOwn(cursor, seg)) return ABSENT;
      cursor = cursor[seg];
    }
  }
  return cursor;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === ABSENT || b === ABSENT) return false;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;
  if (aIsArr) {
    const arrA = a as readonly unknown[];
    const arrB = b as readonly unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i += 1) {
      if (!valuesEqual(arrA[i], arrB[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (!Object.hasOwn(objB, k) || !valuesEqual(objA[k], objB[k])) return false;
  }
  return true;
}

function classifyError(err: unknown): 'purity' | 'determinism' | 'soundness' {
  if (err instanceof Error && err.name === 'NonDeterministicError') {
    return 'determinism';
  }
  if (err instanceof TypeError && /read only|not extensible|Cannot add property|Cannot assign|Cannot delete|Cannot define property|Cannot redefine property|trap returned falsish/i.test(err.message)) {
    return 'purity';
  }
  return 'soundness';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function expectBool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${label} must return a boolean`);
  }
  return value;
}

function expectDetBool(fn: () => unknown, label: string): boolean {
  const b1 = expectBool(fn(), label);
  const b2 = expectBool(fn(), label);
  if (b1 !== b2) {
    throw new Error(`${label} is non-deterministic`);
  }
  return b1;
}

function makeStep(kind: 'action' | 'environment', action: string, hasParam: boolean, param: unknown): TraceStep {
  return Object.freeze(hasParam ? { action, kind, param: param as JsonValue } : { action, kind });
}

function buildTrace<W>(nodes: readonly GraphNode<W>[], targetId: number, extraStep?: TraceStep, faultName?: string): Trace<W> {
  const revSteps: TraceStep[] = [];
  let cursor: number | null = targetId;
  let rootNode = nodes[targetId]!;
  while (cursor !== null) {
    const node: GraphNode<W> = nodes[cursor]!;
    rootNode = node;
    if (node.viaStep !== null) revSteps.push(node.viaStep);
    cursor = node.parentId;
  }
  revSteps.reverse();
  if (extraStep !== undefined) revSteps.push(extraStep);
  const init = rootNode.state as W;
  return faultName !== undefined ? { init, steps: revSteps, fault: faultName } : { init, steps: revSteps };
}

function listActions<W>(spec: ModelSpec<W>, reverse = false, computeDigest = false): ActionEntry<W>[] {
  const entries: ActionEntry<W>[] = Object.keys(spec.actions).map((name) => {
    const key = `action:${name}`;
    return {
      name,
      kind: 'action',
      key,
      keyHash: computeDigest ? hashString4(key) : undefined,
      spec: spec.actions[name]!,
    };
  });
  if (spec.environment !== undefined) {
    for (const name of Object.keys(spec.environment)) {
      const key = `environment:${name}`;
      entries.push({
        name,
        kind: 'environment',
        key,
        keyHash: computeDigest ? hashString4(key) : undefined,
        spec: spec.environment[name]!,
      });
    }
  }
  if (reverse) entries.reverse();
  return entries;
}

function recordViolation<W>(
  violations: Map<string, PropertyViolation<W>>,
  failures: CheckFailure<W>[],
  property: string,
  kind: PropertyViolation<W>['kind'],
  claim: string,
  getTrace: () => Trace<W>,
  messageOverride?: string,
): void {
  if (violations.has(property)) return;
  const trace = getTrace();
  violations.set(property, { property, kind, claim, trace });
  const message = messageOverride ?? (kind === 'deadlock' ? claim : `"${property}" violated: ${claim}`);
  failures.push({ kind, property, message, trace });
}

function isHardFailure<W>(f: CheckFailure<W>): boolean {
  return f.kind === 'soundness' || f.kind === 'purity' || f.kind === 'determinism' || f.kind === 'limit';
}

function resolveSubjects(subjects: Readonly<Record<string, Record<string, unknown>>>): { readonly map: Map<string, UsesHandle>; readonly errors: string[] } {
  const map = new Map<string, UsesHandle>();
  const errors: string[] = [];
  const names = Object.keys(subjects).sort();
  for (const name of names) {
    const proxy = subjects[name];
    const handle = typeof proxy === 'object' && proxy !== null ? usesHandles.get(proxy) : undefined;
    if (handle === undefined) {
      errors.push(`Subject "${name}" must be wrapped with uses()`);
    } else {
      map.set(name, handle);
    }
  }
  return { map, errors };
}

type ResolvedSwapTarget = {
  readonly swapKey: string;
  readonly handle: UsesHandle;
  readonly fnName: string;
};

function resolveSwapTarget(
  faultName: string,
  swapKey: string,
  subjectsMap: ReadonlyMap<string, UsesHandle>,
  baselineCalls?: ReadonlyMap<UsesHandle, ReadonlySet<string>>,
): { readonly handle: UsesHandle; readonly fnName: string } | { readonly error: string } {
  let dotIdx = swapKey.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === swapKey.length - 1) {
    return { error: `Fault "${faultName}" swap key "${swapKey}" must be qualified as "<subject>.<fn>"` };
  }
  let subjectName: string | undefined = undefined;
  let fnName: string | undefined = undefined;
  let handle: UsesHandle | undefined = undefined;
  let fallbackSubject = swapKey.slice(0, dotIdx);

  while (dotIdx > 0) {
    const candidateSubject = swapKey.slice(0, dotIdx);
    fallbackSubject = candidateSubject;
    const candidateHandle = subjectsMap.get(candidateSubject);
    if (candidateHandle !== undefined) {
      subjectName = candidateSubject;
      fnName = swapKey.slice(dotIdx + 1);
      handle = candidateHandle;
      break;
    }
    dotIdx = swapKey.lastIndexOf('.', dotIdx - 1);
  }

  if (handle === undefined || subjectName === undefined || fnName === undefined) {
    return { error: `Fault "${faultName}" references unknown subject "${fallbackSubject}"` };
  }
  if (baselineCalls !== undefined) {
    if (!baselineCalls.get(handle)?.has(fnName)) {
      return { error: `Fault "${faultName}" swap key "${swapKey}" was never called through uses()` };
    }
  } else if (typeof handle.target[fnName] !== 'function') {
    return { error: `Fault "${faultName}" swap key "${swapKey}" is not a function on subject "${subjectName}"` };
  }
  return { handle, fnName };
}

function resolveFaultSwaps(
  faultName: string,
  swap: Readonly<Record<string, unknown>>,
  subjectsMap: ReadonlyMap<string, UsesHandle>,
  baselineCalls?: ReadonlyMap<UsesHandle, ReadonlySet<string>>,
): {
  readonly overridesByHandle: Map<UsesHandle, Map<string, SwapFn>>;
  readonly targets: readonly ResolvedSwapTarget[];
  readonly errors: readonly string[];
} {
  const overridesByHandle = new Map<UsesHandle, Map<string, SwapFn>>();
  const targets: ResolvedSwapTarget[] = [];
  const errors: string[] = [];
  for (const swapKey of Object.keys(swap)) {
    const resolved = resolveSwapTarget(faultName, swapKey, subjectsMap, baselineCalls);
    if ('error' in resolved) {
      errors.push(resolved.error);
      continue;
    }
    const swapFn = swap[swapKey];
    if (typeof swapFn !== 'function') {
      errors.push(`Fault "${faultName}" swap key "${swapKey}" must be a function`);
      continue;
    }
    let map = overridesByHandle.get(resolved.handle);
    if (map === undefined) {
      map = new Map<string, SwapFn>();
      overridesByHandle.set(resolved.handle, map);
    }
    if (map.has(resolved.fnName)) {
      errors.push(`Fault "${faultName}" has conflicting swap overrides for "${swapKey}"`);
      continue;
    }
    map.set(resolved.fnName, swapFn as SwapFn);
    targets.push({ swapKey, handle: resolved.handle, fnName: resolved.fnName });
  }
  return { overridesByHandle, targets, errors };
}

function withSubjectScopes<T>(scopes: ReadonlyMap<UsesHandle, HandleScope>, fn: () => T): T {
  const pushed: UsesHandle[] = [];
  try {
    for (const [handle, scope] of scopes.entries()) {
      handle.pushScope(scope);
      pushed.push(handle);
    }
    return fn();
  } finally {
    for (let i = pushed.length - 1; i >= 0; i -= 1) {
      pushed[i]!.popScope();
    }
  }
}

function withScopeGate<T>(gate: ScopeGate, fn: () => T): T {
  const prev = gate.active;
  gate.active = true;
  try {
    return fn();
  } finally {
    gate.active = prev;
  }
}

function assertTerminalSoundness<W>(
  spec: ModelSpec<W>,
  state: W,
  hasNonSelfOut: boolean,
  hooks: Pick<EvalHooks, 'checkTerminalSoundness' | 'runBool' | 'failSoundness'>,
  precomputedTerminal?: boolean,
): void {
  if (!hooks.checkTerminalSoundness || spec.terminal === undefined || !hasNonSelfOut) return;
  const isTerminal = precomputedTerminal ?? hooks.runBool(() => spec.terminal!(state), 'terminal()');
  if (isTerminal) {
    hooks.failSoundness('Terminal state has outgoing non-self-loop transitions');
  }
}

function evaluateStateTransitions<W>(
  spec: ModelSpec<W>,
  actions: readonly ActionEntry<W>[],
  state: W,
  currKey: string,
  hooks: EvalHooks,
  onTransition: (t: EvaluatedTransition<W>) => boolean,
  transitionGate?: ScopeGate,
): StateEvaluation {
  let hasNonSelfOut = false;
  let truncatedByBound = false;
  let stoppedEarly = false;
  const runInTransition = <T>(fn: () => T): T =>
    transitionGate !== undefined ? withScopeGate(transitionGate, fn) : fn();

  outer: for (const entry of actions) {
    const stats = hooks.actionStats?.get(entry.key);
    const hasParams = entry.spec.params !== undefined;
    let paramList: readonly unknown[] = [undefined];
    let paramKeys: readonly string[] | undefined = undefined;

    if (hasParams) {
      const label = `Action "${entry.name}" params()`;
      const p1 = hooks.runGuard(() => runInTransition(() => entry.spec.params!(state)), label);
      if (!Array.isArray(p1)) hooks.failSoundness(`${label} must return an array`);
      const deduped = hooks.runGuard(() => freezeAndDeduplicateParams(p1, `${entry.name}.params`, hooks.frozenKeys), label);
      if (hooks.doubleCheck) {
        const p2 = hooks.runGuard(() => runInTransition(() => entry.spec.params!(state)), label);
        if (!Array.isArray(p2)) hooks.failSoundness(`${label} must return an array`);
        const p2Key = hooks.runGuard(() => validateAndKey(p2, `${entry.name}.params`, hooks.frozenKeys), label);
        if (deduped.key !== p2Key) hooks.failDeterminism(label);
      }
      paramList = deduped.params;
      paramKeys = deduped.paramKeys;
    }

    for (let pi = 0; pi < paramList.length; pi += 1) {
      const param = paramList[pi];
      const paramKey = paramKeys !== undefined ? paramKeys[pi]! : undefined;
      if (entry.spec.when !== undefined) {
        const label = hasParams
          ? `Action "${entry.name}" when() (param ${paramKey!})`
          : `Action "${entry.name}" when()`;
        const enabled = hooks.runBool(() => runInTransition(() => entry.spec.when!(state, param)), label);
        if (enabled) {
          if (stats !== undefined) stats.sawTrue = true;
        } else {
          if (stats !== undefined) {
            stats.sawFalse = true;
            if (paramKey !== undefined && !stats.sawFalseOnFiredParam) {
              if (stats.firedParamKeys.has(paramKey)) {
                stats.sawFalseOnFiredParam = true;
                stats.sawFalseParamKeys.clear();
                if (stats.sawMultiFiredParams) stats.firedParamKeys.clear();
              } else {
                stats.sawFalseParamKeys.add(paramKey);
              }
            }
          }
          continue;
        }
      }

      const stepInfo = makeStep(entry.kind, entry.name, hasParams, param);
      const nextLabel = `Action "${entry.name}" next()`;
      const n1 = hooks.runGuard(() => runInTransition(() => entry.spec.next(state, param)), nextLabel, stepInfo);
      const { value: fn1, key: nextKey } = hooks.runGuard(() => freezeAndKey(n1, `${entry.name}.next`, hooks.frozenKeys, hooks.frozenKeyStaging), nextLabel, stepInfo);
      if (hooks.doubleCheck) {
        const n2 = hooks.runGuard(() => runInTransition(() => entry.spec.next(state, param)), nextLabel, stepInfo);
        const n2Key = hooks.runGuard(() => validateAndKey(n2, `${entry.name}.next`, hooks.frozenKeys), nextLabel, stepInfo);
        if (nextKey !== n2Key) hooks.failDeterminism(nextLabel, stepInfo);
      }

      const isSelfLoop = nextKey === currKey;
      if (spec.bound !== undefined && !hooks.runBool(() => spec.bound!(fn1), 'bound()', stepInfo)) {
        clearFrozenKeyStaging(hooks.frozenKeyStaging);
        if (!isSelfLoop) hasNonSelfOut = true;
        truncatedByBound = true;
        if (stats !== undefined) stats.sawBoundPruned = true;
        continue;
      }

      if (isSelfLoop) {
        if (stats !== undefined) stats.sawSelfLoop = true;
      } else {
        hasNonSelfOut = true;
        if (stats !== undefined) {
          stats.fired = true;
          if (paramKey !== undefined) {
            const needFalseCheck = entry.spec.when !== undefined && !stats.sawFalseOnFiredParam;
            if (!stats.sawMultiFiredParams || needFalseCheck) {
              stats.firedParamKeys.add(paramKey);
              if (!stats.sawMultiFiredParams && stats.firedParamKeys.size >= 2) {
                stats.sawMultiFiredParams = true;
              }
              if (needFalseCheck && stats.sawFalseParamKeys.has(paramKey)) {
                stats.sawFalseOnFiredParam = true;
                stats.sawFalseParamKeys.clear();
              }
              if (stats.sawMultiFiredParams && (entry.spec.when === undefined || stats.sawFalseOnFiredParam)) {
                stats.firedParamKeys.clear();
                stats.sawFalseParamKeys.clear();
              }
            }
          }
        }
      }
      const keepGoing = onTransition({ entry, stepInfo, paramKey: hasParams ? paramKey! : '', nextState: fn1, nextKey, isSelfLoop });
      clearFrozenKeyStaging(hooks.frozenKeyStaging);
      if (!keepGoing) {
        stoppedEarly = true;
        break outer;
      }
    }
  }

  if (stoppedEarly) {
    return { hasNonSelfOut, truncatedByBound, isTerminal: false, isDeadlock: false, stoppedEarly: true };
  }

  const isTerminal = spec.terminal !== undefined ? hooks.runBool(() => spec.terminal!(state), 'terminal()') : false;
  if (spec.terminal !== undefined && hooks.terminalStats !== undefined) {
    if (isTerminal) {
      hooks.terminalStats.sawTrue = true;
    } else {
      hooks.terminalStats.sawFalse = true;
    }
  }
  assertTerminalSoundness(spec, state, hasNonSelfOut, hooks, isTerminal);

  const isDeadlock = !hasNonSelfOut && !truncatedByBound && !isTerminal;
  return { hasNonSelfOut, truncatedByBound, isTerminal, isDeadlock, stoppedEarly: false };
}

const REACH_VIOLATED = 0;
const REACH_HOLDS = 1;
const REACH_UNKNOWN_TRUNCATED = 2;

function explore<W>(
  spec: ModelSpec<W>,
  maxStates: number,
  mode: ExploreMode,
  transitionGate?: ScopeGate,
): ExploreOutcome<W> {
  const faultName = mode.kind === 'fault' ? mode.faultName : undefined;
  const reverseActions = mode.kind === 'reversed';
  const stopWhenBroken = mode.kind === 'fault' ? mode.stopWhenBroken : undefined;
  const collectVacuity = mode.kind === 'base';
  const referenceKeys = mode.kind === 'base' ? undefined : mode.referenceKeys;
  const reachNames = spec.reachable !== undefined ? Object.keys(spec.reachable) : [];
  const hasReachable = reachNames.length > 0;
  const needReachable =
    hasReachable &&
    (stopWhenBroken === undefined ||
      stopWhenBroken.size === 0 ||
      reachNames.some((name) => stopWhenBroken.has(name)));
  const isFaultFallbackCandidate = mode.kind === 'fault' && hasReachable && !needReachable;
  const isFaultFallbackPass = mode.kind === 'fault' && referenceKeys !== undefined;
  const retainKeys = mode.kind === 'base';
  const doubleCheck = mode.kind !== 'reversed';
  const computeDigest = mode.kind !== 'fault' || isFaultFallbackCandidate || isFaultFallbackPass;
  const computeGoalDigest = mode.kind !== 'fault';
  const actions = listActions(spec, reverseActions, computeDigest);
  const frozenKeys = new WeakMap<object, string>();
  const frozenKeyStaging = createFrozenKeyStaging();
  const invariantNames = Object.keys(spec.invariants);
  const stepNames = spec.steps !== undefined ? Object.keys(spec.steps) : [];
  const violations = new Map<string, PropertyViolation<W>>();
  const failures: CheckFailure<W>[] = [];
  const actionStats = collectVacuity ? new Map<string, ActionStats>() : undefined;
  const terminalStats: TerminalStats | undefined = collectVacuity ? { sawTrue: false, sawFalse: false } : undefined;
  const initPaths = collectVacuity ? new Map<string, readonly PathSegment[]>() : undefined;
  const changedFields = collectVacuity ? new Set<string>() : undefined;
  const nodes: GraphNode<W>[] = [];
  const keyToId = referenceKeys === undefined ? new Map<string, number>() : undefined;
  const refToRevId = referenceKeys !== undefined ? new Int32Array(referenceKeys.size).fill(-1) : undefined;
  const revToRefId = referenceKeys !== undefined ? new Int32Array(referenceKeys.size).fill(-1) : undefined;
  let extraKeyToId: Map<string, number> | undefined = undefined;
  let keyMismatch = false;
  let transitionDigest0 = 0;
  let transitionDigest1 = 0;
  let transitionDigest2 = 0;
  let transitionDigest3 = 0;
  const reachNameHashes = computeGoalDigest && hasReachable ? reachNames.map(hashString4) : undefined;
  const inEdges: (number[] | undefined)[] | undefined = needReachable ? [] : undefined;
  let reachCapacity = needReachable ? Math.min(maxStates, 64) : 0;
  const reachGoals: Uint8Array[] = needReachable ? reachNames.map(() => new Uint8Array(reachCapacity)) : [];
  let reachTruncated = new Uint8Array(reachCapacity);
  let totalEdges = 0;
  let truncatedCount = 0;
  let maxShortestSteps = 0;

  if (actionStats !== undefined) {
    for (const a of actions) {
      actionStats.set(a.key, {
        fired: false,
        sawTrue: false,
        sawFalse: false,
        sawMultiFiredParams: false,
        sawFalseOnFiredParam: false,
        firedParamKeys: new Set<string>(),
        sawFalseParamKeys: new Set<string>(),
        sawSelfLoop: false,
        sawBoundPruned: false,
      });
    }
  }

  const lookupNodeId = (key: string): number | undefined => {
    if (referenceKeys !== undefined) {
      const baseId = referenceKeys.get(key);
      if (baseId !== undefined) {
        const revId = refToRevId![baseId]!;
        return revId === -1 ? undefined : revId;
      }
      return extraKeyToId?.get(key);
    }
    return keyToId!.get(key);
  };
  const toRefId = (id: number): number => {
    if (revToRefId === undefined) return id;
    return id < revToRefId.length ? revToRefId[id]! : -1;
  };
  const recordNodeKey = (key: string, id: number): void => {
    if (referenceKeys !== undefined) {
      const baseId = referenceKeys.get(key);
      if (baseId !== undefined) {
        refToRevId![baseId] = id;
        if (id < revToRefId!.length) {
          revToRefId![id] = baseId;
        }
      } else {
        keyMismatch = true;
        if (extraKeyToId === undefined) extraKeyToId = new Map<string, number>();
        extraKeyToId.set(key, id);
      }
      return;
    }
    keyToId!.set(key, id);
  };

  const fail: (kind: Exclude<FailureKind, 'limit'>, message: string, nodeId?: number, extraStep?: TraceStep, property?: string) => never = (kind, message, nodeId, extraStep, property) => {
    const trace = nodeId !== undefined ? buildTrace(nodes, nodeId, extraStep, faultName) : undefined;
    throw new AbortExplore<W>({
      kind,
      message,
      ...(property !== undefined ? { property } : {}),
      ...(trace !== undefined ? { trace } : {}),
      ...(trace !== undefined && extraStep !== undefined ? { failedStep: trace.steps.length - 1 } : {}),
    });
  };
  const runGuard = <T>(fn: () => T, label: string, nodeId?: number, extraStep?: TraceStep, property?: string): T => {
    try {
      return fn();
    } catch (err) {
      return fail(classifyError(err), `${label} threw: ${errorMessage(err)}`, nodeId, extraStep, property);
    }
  };
  const runBool = (fn: () => unknown, label: string, nodeId?: number, extraStep?: TraceStep, property?: string): boolean => {
    const val = runGuard(fn, label, nodeId, extraStep, property);
    if (typeof val !== 'boolean') return fail('soundness', `${label} must return a boolean`, nodeId, extraStep, property);
    return val;
  };
  const runDetBool = (fn: () => unknown, label: string, nodeId?: number, extraStep?: TraceStep, property?: string): boolean => {
    const b1 = runBool(fn, label, nodeId, extraStep, property);
    const b2 = runBool(fn, label, nodeId, extraStep, property);
    if (b1 !== b2) return fail('determinism', `${label} is non-deterministic`, nodeId, extraStep, property);
    return b1;
  };
  const checkBool = doubleCheck ? runDetBool : runBool;
  const allTargetsBroken = (): boolean => {
    if (stopWhenBroken === undefined || stopWhenBroken.size === 0) return false;
    for (const prop of stopWhenBroken) {
      if (!violations.has(prop)) return false;
    }
    return true;
  };
  const checkInvariantsAt = (nodeId: number, state: W): void => {
    for (const invName of invariantNames) {
      const inv = spec.invariants[invName]!;
      if (!checkBool(() => inv.holds(state), `Invariant "${invName}"`, nodeId, undefined, invName)) {
        recordViolation(violations, failures, invName, 'invariant', inv.claim, () => buildTrace(nodes, nodeId, undefined, faultName));
      }
    }
  };
  const addNode = (state: W, key: string, parentId: number | null, viaStep: TraceStep | null): number => {
    if (nodes.length >= maxStates) {
      const trace: Trace<W> =
        parentId !== null
          ? buildTrace(nodes, parentId, viaStep ?? undefined, faultName)
          : faultName !== undefined
            ? { init: state, steps: [], fault: faultName }
            : { init: state, steps: [] };
      throw new AbortExplore<W>({
        kind: 'limit',
        message: `State space exceeded maxStates (${maxStates})`,
        trace,
      });
    }
    const id = nodes.length;
    nodes.push({ id, state, key, parentId, viaStep });
    recordNodeKey(key, id);
    checkInvariantsAt(id, state);
    return id;
  };

  const frozenInits: Array<{ readonly value: W; readonly key: string }> = [];
  let states = 0;
  let stoppedEarly = false;
  let keepKeys = retainKeys;
  const unknownReachableNames: string[] = [];

  try {
    if (spec.init.length === 0) fail('soundness', 'Model init must contain at least one state');

    const seenInitKeys = new Set<string>();
    for (let i = 0; i < spec.init.length; i += 1) {
      const frozenInit = (() => {
        try { return freezeAndKey(spec.init[i]!, `init[${i}]`, frozenKeys, frozenKeyStaging); }
        catch (err) {
          clearFrozenKeyStaging(frozenKeyStaging);
          return fail('soundness', `Invalid init state: ${errorMessage(err)}`);
        }
      })();
      if (spec.bound !== undefined && !checkBool(() => spec.bound!(frozenInit.value), 'bound()')) {
        clearFrozenKeyStaging(frozenKeyStaging);
        fail('soundness', `init[${i}] violates bound()`);
      }
      if (!seenInitKeys.has(frozenInit.key)) {
        seenInitKeys.add(frozenInit.key);
        commitFrozenKeyStaging(frozenKeys, frozenKeyStaging);
      } else {
        clearFrozenKeyStaging(frozenKeyStaging);
      }
      if (initPaths !== undefined) {
        collectLeafPaths(frozenInit.value, [], initPaths);
      }
      frozenInits.push(frozenInit);
    }

    const remainingUniformPaths: Array<{
      readonly pathKey: string;
      readonly segments: readonly PathSegment[];
      readonly initValue: unknown;
    }> | undefined = initPaths !== undefined ? [] : undefined;
    const remainingMultiInitPaths: Array<{
      readonly pathKey: string;
      readonly segments: readonly PathSegment[];
    }> | undefined = initPaths !== undefined ? [] : undefined;

    if (initPaths !== undefined && remainingUniformPaths !== undefined && remainingMultiInitPaths !== undefined) {
      const firstInit = frozenInits[0]!.value;
      if (frozenInits.length === 1) {
        for (const [pathKey, segments] of initPaths) {
          remainingUniformPaths.push({
            pathKey,
            segments,
            initValue: readPathValue(firstInit, segments),
          });
        }
      } else {
        for (const [pathKey, segments] of initPaths) {
          const firstValue = readPathValue(firstInit, segments);
          let isUniform = true;
          for (let i = 1; i < frozenInits.length; i += 1) {
            if (!valuesEqual(firstValue, readPathValue(frozenInits[i]!.value, segments))) {
              isUniform = false;
              break;
            }
          }
          if (isUniform) {
            remainingUniformPaths.push({ pathKey, segments, initValue: firstValue });
          } else {
            remainingMultiInitPaths.push({ pathKey, segments });
          }
        }
      }
    }

    stoppedEarly = false;
    for (const frozenInit of frozenInits) {
      if (lookupNodeId(frozenInit.key) !== undefined) continue;
      addNode(frozenInit.value, frozenInit.key, null, null);
      if (allTargetsBroken()) {
        stoppedEarly = true;
        break;
      }
    }

    let currentNodeId = 0;
    const evalHooks: EvalHooks = {
      doubleCheck,
      frozenKeys,
      frozenKeyStaging,
      checkTerminalSoundness: faultName === undefined,
      runGuard: (fn, label, extraStep) => runGuard(fn, label, currentNodeId, extraStep),
      runBool: (fn, label, extraStep) => checkBool(fn, label, currentNodeId, extraStep),
      failDeterminism: (label, extraStep) => fail('determinism', `${label} is non-deterministic`, currentNodeId, extraStep),
      failSoundness: (message) => fail('soundness', message, currentNodeId),
      ...(actionStats !== undefined ? { actionStats } : {}),
      ...(terminalStats !== undefined ? { terminalStats } : {}),
    };

    let head = 0;
    let nextDepthStart = nodes.length;
    while (!stoppedEarly && head < nodes.length) {
      if (head === nextDepthStart) {
        maxShortestSteps += 1;
        nextDepthStart = nodes.length;
      }
      const u = nodes[head]!;
      currentNodeId = u.id;
      const uState = u.state!;
      const currKey = u.key!;
      u.key = undefined;
      head += 1;
      const fromRefId = toRefId(u.id);

      const uMultiValues: unknown[] | undefined =
        remainingMultiInitPaths !== undefined && remainingMultiInitPaths.length > 0
          ? remainingMultiInitPaths.map((entry) => readPathValue(uState, entry.segments))
          : undefined;

      const evalRes = evaluateStateTransitions(spec, actions, uState, currKey, evalHooks, (t) => {
        if (spec.steps !== undefined) {
          for (const stepName of stepNames) {
            const stepInv = spec.steps[stepName]!;
            if (!checkBool(() => stepInv.holds(uState, t.stepInfo, t.nextState), `Step invariant "${stepName}"`, u.id, t.stepInfo, stepName)) {
              recordViolation(violations, failures, stepName, 'step', stepInv.claim, () => buildTrace(nodes, u.id, t.stepInfo, faultName));
            }
          }
        }
        if (allTargetsBroken()) {
          stoppedEarly = true;
          return false;
        }

        let targetId = lookupNodeId(t.nextKey);
        if (targetId === undefined) {
          targetId = addNode(t.nextState, t.nextKey, u.id, t.stepInfo);
          commitFrozenKeyStaging(frozenKeys, frozenKeyStaging);
          if (remainingUniformPaths !== undefined && changedFields !== undefined && remainingUniformPaths.length > 0) {
            for (let i = remainingUniformPaths.length - 1; i >= 0; i -= 1) {
              const entry = remainingUniformPaths[i]!;
              if (!valuesEqual(readPathValue(t.nextState, entry.segments), entry.initValue)) {
                changedFields.add(entry.pathKey);
                const lastIdx = remainingUniformPaths.length - 1;
                if (i !== lastIdx) {
                  remainingUniformPaths[i] = remainingUniformPaths[lastIdx]!;
                }
                remainingUniformPaths.pop();
              }
            }
          }
        }

        if (computeDigest) {
          const toRef = toRefId(targetId);
          if (fromRefId >= 0 && toRef >= 0) {
            const keyHash = t.entry.keyHash!;
            const paramHash = t.paramKey.length === 0 ? EMPTY_PARAM_HASH : hashString4(t.paramKey);
            transitionDigest0 =
              (transitionDigest0 + mixTransitionLane(TRANSITION_SEED_0, fromRefId, keyHash.h0, paramHash.h0, toRef)) >>> 0;
            transitionDigest1 =
              (transitionDigest1 + mixTransitionLane(TRANSITION_SEED_1, fromRefId, keyHash.h1, paramHash.h1, toRef)) >>> 0;
            transitionDigest2 =
              (transitionDigest2 + mixTransitionLane(TRANSITION_SEED_2, fromRefId, keyHash.h2, paramHash.h2, toRef)) >>> 0;
            transitionDigest3 =
              (transitionDigest3 + mixTransitionLane(TRANSITION_SEED_3, fromRefId, keyHash.h3, paramHash.h3, toRef)) >>> 0;
          }
        }

        if (!t.isSelfLoop) {
          if (
            remainingMultiInitPaths !== undefined &&
            uMultiValues !== undefined &&
            changedFields !== undefined &&
            remainingMultiInitPaths.length > 0
          ) {
            for (let i = remainingMultiInitPaths.length - 1; i >= 0; i -= 1) {
              const entry = remainingMultiInitPaths[i]!;
              if (!valuesEqual(uMultiValues[i], readPathValue(t.nextState, entry.segments))) {
                changedFields.add(entry.pathKey);
                const lastIdx = remainingMultiInitPaths.length - 1;
                if (i !== lastIdx) {
                  remainingMultiInitPaths[i] = remainingMultiInitPaths[lastIdx]!;
                  uMultiValues[i] = uMultiValues[lastIdx];
                }
                remainingMultiInitPaths.pop();
                uMultiValues.pop();
              }
            }
          }
          if (inEdges !== undefined) {
            let inList = inEdges[targetId];
            if (inList === undefined) {
              inList = [u.id];
              inEdges[targetId] = inList;
            } else if (inList[inList.length - 1] !== u.id) {
              inList.push(u.id);
            }
          }
        }
        totalEdges += 1;

        if (allTargetsBroken()) {
          stoppedEarly = true;
          return false;
        }
        return true;
      }, transitionGate);

      if (evalRes.truncatedByBound) truncatedCount += 1;

      if (stoppedEarly) break;

      if (computeDigest && fromRefId >= 0) {
        const flags = (evalRes.truncatedByBound ? 2 : 0) | (evalRes.isTerminal ? 1 : 0);
        transitionDigest0 = (transitionDigest0 + mixStateOutcomeLane(STATE_SEED_0, fromRefId, flags)) >>> 0;
        transitionDigest1 = (transitionDigest1 + mixStateOutcomeLane(STATE_SEED_1, fromRefId, flags)) >>> 0;
        transitionDigest2 = (transitionDigest2 + mixStateOutcomeLane(STATE_SEED_2, fromRefId, flags)) >>> 0;
        transitionDigest3 = (transitionDigest3 + mixStateOutcomeLane(STATE_SEED_3, fromRefId, flags)) >>> 0;
      }

      if (evalRes.isDeadlock) {
        recordViolation(violations, failures, 'deadlock', 'deadlock', 'No non-terminal deadlock state', () => buildTrace(nodes, u.id, undefined, faultName));
        if (allTargetsBroken()) {
          stoppedEarly = true;
          break;
        }
      }

      if (needReachable) {
        if (u.id >= reachCapacity) {
          reachCapacity = Math.min(maxStates, reachCapacity * 2);
          for (let r = 0; r < reachGoals.length; r += 1) {
            const nextBuf = new Uint8Array(reachCapacity);
            nextBuf.set(reachGoals[r]!);
            reachGoals[r] = nextBuf;
          }
          const nextTruncated = new Uint8Array(reachCapacity);
          nextTruncated.set(reachTruncated);
          reachTruncated = nextTruncated;
        }
        if (evalRes.truncatedByBound) {
          reachTruncated[u.id] = 1;
        }
        for (let r = 0; r < reachNames.length; r += 1) {
          const reachName = reachNames[r]!;
          const reachSpec = spec.reachable![reachName]!;
          const holds = checkBool(() => reachSpec.goal(uState), `Reachable "${reachName}" goal()`, u.id, undefined, reachName);
          if (holds) {
            reachGoals[r]![u.id] = REACH_HOLDS;
          }
          if (computeGoalDigest && fromRefId >= 0) {
            const goalHash = reachNameHashes![r]!;
            const holdsFlag = holds ? 1 : 0;
            transitionDigest0 = (transitionDigest0 + mixGoalLane(GOAL_SEED_0, fromRefId, goalHash.h0, holdsFlag)) >>> 0;
            transitionDigest1 = (transitionDigest1 + mixGoalLane(GOAL_SEED_1, fromRefId, goalHash.h1, holdsFlag)) >>> 0;
            transitionDigest2 = (transitionDigest2 + mixGoalLane(GOAL_SEED_2, fromRefId, goalHash.h2, holdsFlag)) >>> 0;
            transitionDigest3 = (transitionDigest3 + mixGoalLane(GOAL_SEED_3, fromRefId, goalHash.h3, holdsFlag)) >>> 0;
          }
        }
      }

      if (u.parentId !== null) {
        u.state = undefined;
      }
    }

    if (!stoppedEarly && needReachable) {
      for (let r = 0; r < reachNames.length; r += 1) {
        const reachName = reachNames[r]!;
        const reachSpec = spec.reachable![reachName]!;
        const reachState = reachGoals[r]!;
        const revQueue: number[] = [];

        for (let i = 0; i < nodes.length; i += 1) {
          if (reachState[i] === REACH_HOLDS) {
            revQueue.push(i);
          }
        }
        const hadGoal = revQueue.length > 0;
        let rHead = 0;
        while (rHead < revQueue.length) {
          const curr = revQueue[rHead]!;
          rHead += 1;
          const prevs = inEdges![curr];
          if (prevs !== undefined) {
            for (const prev of prevs) {
              if (reachState[prev] === REACH_VIOLATED) {
                reachState[prev] = REACH_HOLDS;
                revQueue.push(prev);
              }
            }
          }
        }

        if (truncatedCount > 0) {
          const truncQueue: number[] = [];
          for (let i = 0; i < nodes.length; i += 1) {
            if (reachTruncated[i] === 1 && reachState[i] === REACH_VIOLATED) {
              reachState[i] = REACH_UNKNOWN_TRUNCATED;
              truncQueue.push(i);
            }
          }
          let tHead = 0;
          while (tHead < truncQueue.length) {
            const curr = truncQueue[tHead]!;
            tHead += 1;
            const prevs = inEdges![curr];
            if (prevs !== undefined) {
              for (const prev of prevs) {
                if (reachState[prev] === REACH_VIOLATED) {
                  reachState[prev] = REACH_UNKNOWN_TRUNCATED;
                  truncQueue.push(prev);
                }
              }
            }
          }
        }

        let hasUnknownReachable = false;
        for (let i = 0; i < nodes.length; i += 1) {
          if (reachState[i] === REACH_UNKNOWN_TRUNCATED) {
            hasUnknownReachable = true;
          }
        }
        if (hasUnknownReachable) unknownReachableNames.push(reachName);

        for (let i = 0; i < nodes.length; i += 1) {
          if (reachState[i] === REACH_VIOLATED) {
            recordViolation(
              violations,
              failures,
              reachName,
              'reachable',
              reachSpec.claim,
              () => buildTrace(nodes, i, undefined, faultName),
              !hadGoal && i === 0 ? `"${reachName}" violated: ${reachSpec.claim} (no explored state satisfied goal())` : undefined,
            );
            break;
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof AbortExplore) {
      failures.push(err.failure as CheckFailure<W>);
    } else {
      throw err;
    }
  } finally {
    states = nodes.length;
    nodes.length = 0;
    if (inEdges !== undefined) inEdges.length = 0;
    reachGoals.length = 0;
    keepKeys =
      retainKeys ||
      (isFaultFallbackCandidate && !stoppedEarly && !failures.some(isHardFailure) && !allTargetsBroken());
    if (!keepKeys && keyToId !== undefined) keyToId.clear();
    if (extraKeyToId !== undefined) extraKeyToId.clear();
  }

  return {
    states,
    edges: totalEdges,
    maxShortestSteps,
    truncatedByBound: truncatedCount,
    keyToId: keepKeys ? keyToId : undefined,
    keyMismatch,
    transitionDigest0,
    transitionDigest1,
    transitionDigest2,
    transitionDigest3,
    stoppedEarly,
    violations,
    failures,
    unknownReachables: unknownReachableNames,
    actionStats,
    terminalStats,
    initPaths,
    changedFields,
    frozenInits: frozenInits.map((entry) => entry.value),
  };
}

function unfiredReasonSuffix(stats: ActionStats): string {
  if (stats.sawSelfLoop && stats.sawBoundPruned) return ' (all attempts were self-loops or pruned by bound())';
  if (stats.sawSelfLoop) return ' (all attempts were self-loops)';
  if (stats.sawBoundPruned) return ' (all attempts were pruned by bound())';
  return '';
}

function formatStuckValues<W>(frozenInits: readonly W[], segments: readonly PathSegment[]): string {
  const values = new Set<string>();
  for (const initState of frozenInits) {
    const value = readPathValue(initState, segments);
    if (value !== ABSENT) values.add(canonicalKey(value));
  }
  if (values.size === 0) return '<absent>';
  return Array.from(values).sort().join(', ');
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const key of a) {
    if (!b.has(key)) return false;
  }
  return true;
}

function nonReachableViolationsMatch<W>(
  first: ReadonlyMap<string, PropertyViolation<W>>,
  second: ReadonlyMap<string, PropertyViolation<W>>,
): boolean {
  let secondNonReachCount = 0;
  for (const [propName, secondViol] of second.entries()) {
    if (secondViol.kind === 'reachable') continue;
    secondNonReachCount += 1;
    const firstViol = first.get(propName);
    if (firstViol === undefined) return false;
    if (canonicalKey(firstViol.trace) !== canonicalKey(secondViol.trace)) return false;
  }
  return secondNonReachCount === first.size;
}

export function uses<T extends Record<string, unknown>>(prodModule: T): UsesSubject<T> {
  if (
    typeof prodModule !== 'object' ||
    prodModule === null ||
    usesHandles.has(prodModule) ||
    Object.getPrototypeOf(prodModule) !== null ||
    Object.isExtensible(prodModule) ||
    (prodModule as Record<PropertyKey, unknown>)[Symbol.toStringTag] !== 'Module'
  ) {
    throw new TypeError('uses() expects an ES module namespace object (import * as mod from "...")');
  }
  const scopes: HandleScope[] = [];
  const handle: UsesHandle = {
    target: prodModule,
    pushScope: (scope: HandleScope) => {
      scopes.push(scope);
    },
    popScope: () => {
      scopes.pop();
    },
  };
  const isClassFn = (fn: unknown): boolean => {
    if (typeof fn !== 'function') return false;
    const desc = Object.getOwnPropertyDescriptor(fn, 'prototype');
    return desc !== undefined && desc.writable === false;
  };
  const wrapperCache = new Map<string, { readonly targetFn: Function; readonly wrapper: Function }>();
  const readProp = (prop: PropertyKey): unknown => {
    const value: unknown = Reflect.get(prodModule, prop, prodModule);
    if (typeof prop === 'string' && typeof value === 'function') {
      if (isClassFn(value)) {
        return value;
      }
      const cached = wrapperCache.get(prop);
      if (cached !== undefined && cached.targetFn === value) {
        return cached.wrapper;
      }
      const invoke = <R>(call: (fn: Function) => R): R => {
        const active = scopes.length > 0 ? scopes[scopes.length - 1] : undefined;
        let swapped: SwapFn | undefined = undefined;
        if (active !== undefined && active.gate !== null && active.gate.active) {
          if (active.called !== null) {
            active.called.add(prop);
          }
          swapped = active.overrides?.get(prop);
        }
        const result = call(swapped ?? value);
        if ((typeof result === 'object' || typeof result === 'function') && result !== null && typeof (result as { then?: unknown }).then === 'function') {
          void Promise.resolve(result).catch(() => undefined);
          throw new Error(`Subject "${prop}" returned a thenable/Promise during synchronous exploration; async behavior is not supported`);
        }
        return result;
      };
      const wrapper = new Proxy(value, {
        apply(_target, thisArg: unknown, args: readonly unknown[]): unknown {
          const receiver = thisArg === proxy ? prodModule : thisArg;
          return invoke((fn) => Reflect.apply(fn, receiver, args));
        },
        construct(_target, args: readonly unknown[], newTarget: Function): object {
          return invoke((fn) => Reflect.construct(fn, args, newTarget));
        },
      });
      wrapperCache.set(prop, { targetFn: value, wrapper });
      return wrapper;
    }
    return value;
  };
  const proxy = new Proxy(prodModule, {
    get(_target, prop): unknown {
      return readProp(prop);
    },
    has(_target, prop): boolean {
      return Reflect.has(prodModule, prop);
    },
    ownKeys(): (string | symbol)[] {
      return Reflect.ownKeys(prodModule);
    },
    getOwnPropertyDescriptor(_target, prop): PropertyDescriptor | undefined {
      const desc = Reflect.getOwnPropertyDescriptor(prodModule, prop);
      if (desc === undefined) return undefined;
      return {
        configurable: desc.configurable === true,
        enumerable: desc.enumerable === true,
        writable: desc.writable === true,
        value: readProp(prop),
      };
    },
    getPrototypeOf(): null {
      return null;
    },
    setPrototypeOf(_target, proto): boolean {
      return proto === null;
    },
    isExtensible(): boolean {
      return false;
    },
    preventExtensions(): boolean {
      return true;
    },
    set(): boolean {
      return false;
    },
    defineProperty(): boolean {
      return false;
    },
    deleteProperty(): boolean {
      return false;
    },
  });
  usesHandles.set(proxy, handle);
  return proxy as unknown as UsesSubject<T>;
}

export function model<
  W,
  S extends SubjectMap = SubjectMap,
  ActionKey extends string = string,
  A extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  EnvKey extends string = never,
  E extends Readonly<Record<string, unknown>> = Record<never, never>,
  InvKey extends string = string,
  StepKey extends string = never,
  ReachKey extends string = never,
>(
  spec: TypedModelSpec<W, S, ActionKey, A, EnvKey, E, InvKey, StepKey, ReachKey> &
    (NoInfer<W> extends JsonCompatible<NoInfer<W>> ? unknown : { readonly init: readonly JsonCompatible<NoInfer<W>>[] }),
): Model<W> {
  const m = Object.freeze({ spec: spec as unknown as ModelSpec<W> });
  return brandModel(m);
}

export function check<W>(m: Model<W>): CheckResult<W> {
  const spec = m.spec;
  const failures: CheckFailure<W>[] = [];
  const declaredProps = new Set<string>();

  if (Object.keys(spec.actions).length === 0) {
    failures.push({ kind: 'soundness', message: 'Model must declare at least one action' });
  }

  for (const group of [spec.invariants, spec.steps, spec.reachable]) {
    if (group === undefined) continue;
    for (const name of Object.keys(group)) {
      if (name === 'deadlock') failures.push({ kind: 'soundness', message: 'Property name "deadlock" is reserved' });
      if (declaredProps.has(name)) failures.push({ kind: 'soundness', message: `Duplicate property name "${name}"` });
      declaredProps.add(name);
    }
  }

  if (declaredProps.size === 0) {
    failures.push({ kind: 'soundness', message: 'Model must declare at least one property (invariants, steps, or reachable)' });
  }

  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  for (const err of subjectErrors) failures.push({ kind: 'soundness', message: err });
  if (Object.keys(spec.subjects).length === 0) {
    failures.push({ kind: 'soundness', message: 'Model must bind at least one uses() subject' });
  }

  const maxStatesRes = resolveMaxStates(spec.maxStates);
  if ('error' in maxStatesRes) {
    failures.push({ kind: 'soundness', message: maxStatesRes.error });
  }

  if (failures.length > 0) {
    return {
      verdict: 'invalid_model',
      states: 0,
      edges: 0,
      maxShortestSteps: 0,
      truncatedByBound: 0,
      subjects: {},
      violations: [],
      failures,
      faults: {},
      unknownReachables: [],
    };
  }

  const maxStates = 'value' in maxStatesRes ? maxStatesRes.value : DEFAULT_MAX_STATES;

  const baselineGate: ScopeGate = { active: false };
  const baselineCalls = new Map<UsesHandle, Set<string>>();
  const baselineScopes = new Map<UsesHandle, HandleScope>();
  const emptyScopes = new Map<UsesHandle, HandleScope>();
  for (const handle of subjectsMap.values()) {
    if (!baselineCalls.has(handle)) {
      const called = new Set<string>();
      baselineCalls.set(handle, called);
      baselineScopes.set(handle, { gate: baselineGate, called, overrides: null });
      emptyScopes.set(handle, { gate: null, called: null, overrides: null });
    }
  }

  const base = withSubjectScopes(baselineScopes, () => explore(spec, maxStates, { kind: 'base' }, baselineGate));
  failures.push(...base.failures);

  const subjectCallsSummary = Object.create(null) as Record<string, readonly string[]>;
  for (const [subjectName, handle] of subjectsMap.entries()) {
    subjectCallsSummary[subjectName] = Array.from(baselineCalls.get(handle) ?? []).sort();
  }

  if (!base.failures.some(isHardFailure)) {
    const rev = withSubjectScopes(emptyScopes, () => explore(spec, maxStates, { kind: 'reversed', referenceKeys: base.keyToId! }));
    base.keyToId = undefined;
    const revHardFailures = rev.failures.filter(isHardFailure);
    if (revHardFailures.length > 0) {
      failures.push(...revHardFailures);
    } else if (
      base.states !== rev.states ||
      base.edges !== rev.edges ||
      base.maxShortestSteps !== rev.maxShortestSteps ||
      base.truncatedByBound !== rev.truncatedByBound ||
      rev.keyMismatch ||
      base.transitionDigest0 !== rev.transitionDigest0 ||
      base.transitionDigest1 !== rev.transitionDigest1 ||
      base.transitionDigest2 !== rev.transitionDigest2 ||
      base.transitionDigest3 !== rev.transitionDigest3 ||
      !sameStringSet(new Set(base.violations.keys()), new Set(rev.violations.keys()))
    ) {
      failures.push({ kind: 'determinism', message: 'Model exploration depends on action evaluation order' });
    }
  } else {
    base.keyToId = undefined;
  }

  const hardFail = failures.some(isHardFailure);
  if (!hardFail) {
    for (const [subjectName, handle] of subjectsMap.entries()) {
      if ((baselineCalls.get(handle)?.size ?? 0) === 0) {
        failures.push({ kind: 'vacuity', message: `Subject "${subjectName}" (uses() module) had 0 invoked functions during exploration` });
      }
    }
    for (const entry of listActions(spec)) {
      const stats = base.actionStats!.get(entry.key)!;
      if (!stats.fired) {
        failures.push({
          kind: 'vacuity',
          message: `${entry.kind} "${entry.name}" never fired in any reachable state${unfiredReasonSuffix(stats)}`,
        });
      }
      if (entry.spec.when !== undefined) {
        if (!stats.sawTrue) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" when() was never true` });
        if (!stats.sawFalse) {
          failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" when() was never false` });
        } else if (entry.spec.params !== undefined && !stats.sawFalseOnFiredParam) {
          failures.push({
            kind: 'vacuity',
            message: `${entry.kind} "${entry.name}" when() was never false for any firing parameter`,
          });
        }
      }
      if (entry.spec.params !== undefined && !stats.sawMultiFiredParams) {
        failures.push({
          kind: 'vacuity',
          message: `${entry.kind} "${entry.name}" params() fired fewer than 2 distinct parameter values on non-self-loop in-bound transitions`,
        });
      }
    }
    if (spec.terminal !== undefined) {
      if (!base.terminalStats!.sawTrue) failures.push({ kind: 'vacuity', message: 'terminal() was never true in any reachable state' });
      if (!base.terminalStats!.sawFalse) failures.push({ kind: 'vacuity', message: 'terminal() was never false in any reachable state' });
    }
    for (const [pathKey, segments] of base.initPaths!.entries()) {
      if (!base.changedFields!.has(pathKey)) {
        const stuck = formatStuckValues(base.frozenInits, segments);
        failures.push({
          kind: 'vacuity',
          message: `State field "${formatPath(segments)}" never changes value across reachable transitions (stuck at ${stuck})`,
        });
      }
    }
  }

  const faultReports = Object.create(null) as Record<string, FaultReport<W>>;
  const brokenByAnyFault = new Set<string>();

  if (!hardFail) {
    const reachNames = spec.reachable !== undefined ? Object.keys(spec.reachable) : [];
    const hasReachable = reachNames.length > 0;
    for (const faultName of Object.keys(spec.faults)) {
      const faultSpec = spec.faults[faultName]!;
      const swapKeys = Object.keys(faultSpec.swap);
      if (swapKeys.length === 0 || faultSpec.breaks.length === 0) {
        failures.push({ kind: 'fault', message: `Fault "${faultName}" must specify non-empty swap and breaks` });
        faultReports[faultName] = { broken: [], violations: Object.create(null) as Record<string, PropertyViolation<W>> };
        continue;
      }

      const resolvedSwaps = resolveFaultSwaps(faultName, faultSpec.swap, subjectsMap, baselineCalls);
      if (resolvedSwaps.errors.length > 0) {
        for (const err of resolvedSwaps.errors) {
          failures.push({ kind: 'fault', message: err });
        }
        faultReports[faultName] = { broken: [], violations: Object.create(null) as Record<string, PropertyViolation<W>> };
        continue;
      }

      const faultGate: ScopeGate = { active: false };
      const faultCalls = new Map<UsesHandle, Set<string>>();
      const faultScopes = new Map<UsesHandle, HandleScope>();
      for (const handle of subjectsMap.values()) {
        if (!faultCalls.has(handle)) {
          const called = new Set<string>();
          faultCalls.set(handle, called);
          faultScopes.set(handle, { gate: faultGate, called, overrides: resolvedSwaps.overridesByHandle.get(handle) ?? null });
        }
      }

      const uniqueBreaks = Array.from(new Set(faultSpec.breaks));
      const stopWhenBroken = new Set<string>();
      for (const expectedProp of uniqueBreaks) {
        if (declaredProps.has(expectedProp) || expectedProp === 'deadlock') {
          stopWhenBroken.add(expectedProp);
        }
      }

      const needReachable =
        hasReachable && (stopWhenBroken.size === 0 || reachNames.some((name) => stopWhenBroken.has(name)));
      const faultOutcome = withSubjectScopes(faultScopes, () =>
        explore(spec, maxStates, { kind: 'fault', faultName, stopWhenBroken }, faultGate),
      );
      if (
        hasReachable &&
        !needReachable &&
        !faultOutcome.failures.some(isHardFailure) &&
        !Array.from(stopWhenBroken).every((prop) => faultOutcome.violations.has(prop))
      ) {
        const secondFaultGate: ScopeGate = { active: false };
        const secondFaultCalls = new Map<UsesHandle, Set<string>>();
        const secondFaultScopes = new Map<UsesHandle, HandleScope>();
        for (const handle of subjectsMap.values()) {
          if (!secondFaultCalls.has(handle)) {
            const called = new Set<string>();
            secondFaultCalls.set(handle, called);
            secondFaultScopes.set(handle, {
              gate: secondFaultGate,
              called,
              overrides: resolvedSwaps.overridesByHandle.get(handle) ?? null,
            });
          }
        }
        const secondPass = withSubjectScopes(secondFaultScopes, () =>
          explore(
            spec,
            maxStates,
            { kind: 'fault', faultName, stopWhenBroken: new Set(), referenceKeys: faultOutcome.keyToId! },
            secondFaultGate,
          ),
        );
        faultOutcome.keyToId = undefined;
        const secondHardFailures = secondPass.failures.filter(isHardFailure);
        let callsMatch = true;
        for (const [handle, firstCalled] of faultCalls.entries()) {
          if (!sameStringSet(firstCalled, secondFaultCalls.get(handle) ?? new Set())) {
            callsMatch = false;
            break;
          }
        }
        if (secondHardFailures.length > 0) {
          faultOutcome.failures.push(...secondHardFailures);
        } else if (
          faultOutcome.states !== secondPass.states ||
          faultOutcome.edges !== secondPass.edges ||
          faultOutcome.maxShortestSteps !== secondPass.maxShortestSteps ||
          faultOutcome.truncatedByBound !== secondPass.truncatedByBound ||
          secondPass.keyMismatch ||
          faultOutcome.transitionDigest0 !== secondPass.transitionDigest0 ||
          faultOutcome.transitionDigest1 !== secondPass.transitionDigest1 ||
          faultOutcome.transitionDigest2 !== secondPass.transitionDigest2 ||
          faultOutcome.transitionDigest3 !== secondPass.transitionDigest3 ||
          !nonReachableViolationsMatch(faultOutcome.violations, secondPass.violations) ||
          !callsMatch
        ) {
          faultOutcome.failures.push({
            kind: 'determinism',
            message: 'Fault exploration is non-deterministic across reachability fallback pass',
          });
        } else {
          for (const [propName, viol] of secondPass.violations.entries()) {
            if (viol.kind === 'reachable') {
              faultOutcome.violations.set(propName, viol);
            }
          }
        }
      } else {
        faultOutcome.keyToId = undefined;
      }
      let faultHardFailed = false;
      for (const f of faultOutcome.failures) {
        if (isHardFailure(f)) {
          faultHardFailed = true;
          const message = `Fault "${faultName}" failed: ${f.message}`;
          if (f.kind === 'limit') {
            failures.push({
              kind: 'limit',
              message,
              trace: f.trace,
              ...(f.failedStep !== undefined ? { failedStep: f.failedStep } : {}),
            });
          } else {
            failures.push({
              kind: f.kind,
              message,
              ...(f.trace !== undefined ? { trace: f.trace } : {}),
              ...(f.failedStep !== undefined ? { failedStep: f.failedStep } : {}),
            });
          }
        }
      }
      if (!faultHardFailed && !faultOutcome.stoppedEarly) {
        for (const target of resolvedSwaps.targets) {
          if (!faultCalls.get(target.handle)?.has(target.fnName)) {
            failures.push({
              kind: 'fault',
              message: `Fault "${faultName}" swap key "${target.swapKey}" was never invoked during fault exploration`,
            });
          }
        }
      }
      const broken: string[] = [];
      const faultViolations = Object.create(null) as Record<string, PropertyViolation<W>>;
      for (const [propName, viol] of faultOutcome.violations.entries()) faultViolations[propName] = viol;
      const actualBroken = Array.from(faultOutcome.violations.keys()).sort();
      const actualSummary = actualBroken.length > 0 ? actualBroken.join(', ') : 'none';
      for (const expectedProp of uniqueBreaks) {
        if (!declaredProps.has(expectedProp) && expectedProp !== 'deadlock') {
          failures.push({ kind: 'fault', message: `Fault "${faultName}" references unknown property "${expectedProp}" in breaks` });
        } else if (faultOutcome.violations.has(expectedProp)) {
          broken.push(expectedProp);
          brokenByAnyFault.add(expectedProp);
        } else {
          failures.push({
            kind: 'fault',
            property: expectedProp,
            message: `Fault "${faultName}" did not break expected property "${expectedProp}" (actually broke: ${actualSummary})`,
          });
        }
      }
      faultReports[faultName] = { broken: broken.sort(), violations: faultViolations };
    }

    for (const propName of declaredProps) {
      if (!brokenByAnyFault.has(propName)) {
        failures.push({ kind: 'vacuity', property: propName, message: `Property "${propName}" is not broken by any declared fault` });
      }
    }
  }

  const explored = {
    states: base.states,
    edges: base.edges,
    maxShortestSteps: base.maxShortestSteps,
    subjects: subjectCallsSummary,
    faults: faultReports,
    unknownReachables: base.unknownReachables,
  };
  if (failures.length === 0) {
    return base.truncatedByBound > 0
      ? { ...explored, verdict: 'verified_within_bound', truncatedByBound: base.truncatedByBound, violations: [], failures: [], unknownReachables: base.unknownReachables }
      : { ...explored, verdict: 'verified', truncatedByBound: 0, violations: [], failures: [], unknownReachables: base.unknownReachables };
  }

  const violations = Array.from(base.violations.values());
  return {
    ...explored,
    verdict: !failures.some(isHardFailure) && violations.length > 0 ? 'counterexample' : 'invalid_model',
    truncatedByBound: base.truncatedByBound,
    violations,
    failures,
    unknownReachables: base.unknownReachables,
  };
}

function checkReplayReachable<W>(
  spec: ModelSpec<W>,
  maxStates: number,
  actions: readonly ActionEntry<W>[],
  remaining: Set<string>,
  seen: Set<string>,
  queue: Array<{ readonly state: W; readonly key: string }>,
  hooks: EvalHooks,
  violated: Set<string>,
  initialTruncatedByBound: boolean,
  transitionGate?: ScopeGate,
): boolean {
  if (spec.reachable === undefined || remaining.size === 0) return false;

  let truncated = initialTruncatedByBound;
  let head = 0;
  while (head < queue.length && remaining.size > 0) {
    const { state: curr, key: currKey } = queue[head]!;
    head += 1;
    for (const name of remaining) {
      const reachSpec = spec.reachable[name]!;
      if (expectDetBool(() => reachSpec.goal(curr), `Reachable "${name}" goal()`)) {
        remaining.delete(name);
      }
    }
    if (remaining.size === 0) {
      evaluateStateTransitions(spec, actions, curr, currKey, hooks, () => true, transitionGate);
      break;
    }

    const evalRes = evaluateStateTransitions(spec, actions, curr, currKey, hooks, (t) => {
      if (!seen.has(t.nextKey)) {
        if (seen.size >= maxStates) {
          throw new Error(`Reachable check exceeded maxStates (${maxStates})`);
        }
        seen.add(t.nextKey);
        queue.push({ state: t.nextState, key: t.nextKey });
        commitFrozenKeyStaging(hooks.frozenKeys, hooks.frozenKeyStaging);
      }
      return true;
    }, transitionGate);
    if (evalRes.truncatedByBound) truncated = true;
  }

  if (!truncated) {
    for (const name of remaining) {
      violated.add(name);
    }
  }
  return truncated;
}

export function replay<W>(m: Model<W>, trace: Trace<W>): ReplayResult<W> {
  const spec = m.spec;
  const maxStatesRes = resolveMaxStates(spec.maxStates);
  if ('error' in maxStatesRes) {
    return { status: 'error', finalState: trace.init, states: [], violated: [], error: maxStatesRes.error, unknownReachables: [] };
  }
  const maxStates = maxStatesRes.value;
  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  if (subjectErrors.length > 0) {
    return { status: 'error', finalState: trace.init, states: [], violated: [], error: subjectErrors[0]!, unknownReachables: [] };
  }
  if (!Array.isArray(trace.steps)) {
    return { status: 'error', finalState: trace.init, states: [], violated: [], error: 'trace.steps must be an array', unknownReachables: [] };
  }

  let overridesByHandle = new Map<UsesHandle, Map<string, SwapFn>>();
  if (trace.fault !== undefined) {
    const faultSpec =
      typeof trace.fault === 'string' && Object.hasOwn(spec.faults, trace.fault)
        ? spec.faults[trace.fault]
        : undefined;
    if (faultSpec === undefined) {
      return { status: 'error', finalState: trace.init, states: [], violated: [], error: `Unknown fault "${String(trace.fault)}"`, unknownReachables: [] };
    }
    const resolvedSwaps = resolveFaultSwaps(trace.fault, faultSpec.swap, subjectsMap);
    if (resolvedSwaps.errors.length > 0) {
      return { status: 'error', finalState: trace.init, states: [], violated: [], error: resolvedSwaps.errors[0]!, unknownReachables: [] };
    }
    overridesByHandle = resolvedSwaps.overridesByHandle;
  }

  const replayGate: ScopeGate | undefined = overridesByHandle.size > 0 ? { active: false } : undefined;
  const replayScopes = new Map<UsesHandle, HandleScope>();
  for (const handle of subjectsMap.values()) {
    const overrides = overridesByHandle.get(handle) ?? null;
    replayScopes.set(handle, { gate: overrides !== null ? replayGate! : null, called: null, overrides });
  }
  const runInReplayScope = <T>(fn: () => T): T =>
    replayGate !== undefined ? withScopeGate(replayGate, fn) : fn();

  return withSubjectScopes(replayScopes, () => {
    const frozenKeys = new WeakMap<object, string>();
    const frozenKeyStaging = createFrozenKeyStaging();
    let current: W = trace.init;
    const states: W[] = [];
    const violated = new Set<string>();
    let currentStep: number | undefined = undefined;

    try {
      const { value: initState, key: initKey } = freezeAndKey(trace.init, 'trace.init', frozenKeys, frozenKeyStaging);
      current = initState;
      let currentKey = initKey;
      if (!spec.init.some((candidate) => validateAndKey(candidate, 'init', frozenKeys) === initKey)) {
        clearFrozenKeyStaging(frozenKeyStaging);
        return { status: 'error', finalState: current, states, violated: [], error: 'trace.init does not match any model init state', unknownReachables: [] };
      }
      if (spec.bound !== undefined && !expectDetBool(() => spec.bound!(initState), 'bound()')) {
        clearFrozenKeyStaging(frozenKeyStaging);
        return { status: 'error', finalState: current, states, violated: [], error: 'trace.init violates bound()', unknownReachables: [] };
      }
      commitFrozenKeyStaging(frozenKeys, frozenKeyStaging);
      states.push(current);

      const invariantNames = Object.keys(spec.invariants);
      const stepNames = spec.steps !== undefined ? Object.keys(spec.steps) : [];
      const checkInvs = (state: W): void => {
        for (const invName of invariantNames) {
          if (!expectDetBool(() => spec.invariants[invName]!.holds(state), `Invariant "${invName}"`)) {
            violated.add(invName);
          }
        }
      };
      checkInvs(current);

      const replayHooks: EvalHooks = {
        doubleCheck: true,
        frozenKeys,
        frozenKeyStaging,
        checkTerminalSoundness: trace.fault === undefined,
        runGuard: (fn) => fn(),
        runBool: (fn, label) => expectDetBool(fn, label),
        failDeterminism: (label) => {
          throw new Error(`${label} is non-deterministic`);
        },
        failSoundness: (message) => {
          throw new Error(message);
        },
      };

      for (let i = 0; i < trace.steps.length; i += 1) {
        currentStep = i;
        const step = trace.steps[i]!;
        if (step.kind !== 'action' && step.kind !== 'environment') {
          const invalidKind = (step as { readonly kind: unknown }).kind;
          return {
            status: 'error',
            finalState: current,
            states,
            violated: Array.from(violated),
            error: `Step ${i}: invalid step kind "${String(invalidKind)}"`,
            failedStep: i,
          unknownReachables: [],
          };
        }
        const actionMap = step.kind === 'action' ? spec.actions : spec.environment;
        const actionSpec =
          actionMap !== undefined && typeof step.action === 'string' && Object.hasOwn(actionMap, step.action)
            ? actionMap[step.action]
            : undefined;
        if (actionSpec === undefined) {
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: unknown ${step.kind} "${String(step.action)}"`, failedStep: i, unknownReachables: [] };
        }
        if (actionSpec.params === undefined && step.param !== undefined) {
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: unexpected param for parameterless ${step.kind} "${step.action}"`, failedStep: i, unknownReachables: [] };
        }
        const frozenParam = step.param !== undefined ? freezeAndKey(step.param, `trace.steps[${i}].param`, frozenKeys) : undefined;
        const param = frozenParam?.value;
        const paramKey = frozenParam?.key;
        if (actionSpec.params !== undefined) {
          if (step.param === undefined) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: missing required param for "${step.action}"`, failedStep: i, unknownReachables: [] };
          }
          const paramsLabel = `Action "${step.action}" params()`;
          const rawParams = runInReplayScope(() => actionSpec.params!(current));
          if (!Array.isArray(rawParams)) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: ${paramsLabel} must return an array`, failedStep: i, unknownReachables: [] };
          }
          const validParams = freezeAndDeduplicateParams(rawParams, `trace.steps[${i}].params`, frozenKeys);
          const rawParams2 = runInReplayScope(() => actionSpec.params!(current));
          if (!Array.isArray(rawParams2)) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: ${paramsLabel} must return an array`, failedStep: i, unknownReachables: [] };
          }
          const rawParams2Key = validateAndKey(rawParams2, `trace.steps[${i}].params`, frozenKeys);
          if (validParams.key !== rawParams2Key) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `${paramsLabel} is non-deterministic`, failedStep: i, unknownReachables: [] };
          }
          if (!validParams.itemKeys.has(paramKey!)) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: param not in params() for "${step.action}"`, failedStep: i, unknownReachables: [] };
          }
        }
        if (actionSpec.when !== undefined && !expectDetBool(() => runInReplayScope(() => actionSpec.when!(current, param)), `Action "${step.action}" when()`)) {
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: ${step.kind} "${step.action}" is not enabled`, failedStep: i, unknownReachables: [] };
        }
        const nextLabel = `Action "${step.action}" next()`;
        const { value: next, key: nextKey } = freezeAndKey(runInReplayScope(() => actionSpec.next(current, param)), `trace.steps[${i}].next`, frozenKeys, frozenKeyStaging);
        const next2Key = validateAndKey(runInReplayScope(() => actionSpec.next(current, param)), `trace.steps[${i}].next`, frozenKeys);
        if (nextKey !== next2Key) {
          clearFrozenKeyStaging(frozenKeyStaging);
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `${nextLabel} is non-deterministic`, failedStep: i, unknownReachables: [] };
        }
        if (spec.bound !== undefined && !expectDetBool(() => spec.bound!(next), 'bound()')) {
          clearFrozenKeyStaging(frozenKeyStaging);
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: next state violates bound()`, failedStep: i, unknownReachables: [] };
        }
        assertTerminalSoundness(spec, current, nextKey !== currentKey, replayHooks);
        if (spec.steps !== undefined) {
          const stepInfo = makeStep(step.kind, step.action, actionSpec.params !== undefined, param);
          for (const stepName of stepNames) {
            if (!expectDetBool(() => spec.steps![stepName]!.holds(current, stepInfo, next), `Step invariant "${stepName}"`)) {
              violated.add(stepName);
            }
          }
        }
        commitFrozenKeyStaging(frozenKeys, frozenKeyStaging);
        current = next;
        currentKey = nextKey;
        states.push(current);
        checkInvs(current);
      }
      currentStep = undefined;

      const actions = listActions(spec);
      const reachNames = spec.reachable !== undefined ? Object.keys(spec.reachable) : [];
      const hasReachable = reachNames.length > 0;
      const seen = hasReachable ? new Set<string>([currentKey]) : undefined;
      const queue: Array<{ readonly state: W; readonly key: string }> = [];
      const evalRes = evaluateStateTransitions(spec, actions, current, currentKey, replayHooks, (t) => {
        if (seen !== undefined && !seen.has(t.nextKey)) {
          if (seen.size >= maxStates) {
            throw new Error(`Reachable check exceeded maxStates (${maxStates})`);
          }
          seen.add(t.nextKey);
          queue.push({ state: t.nextState, key: t.nextKey });
          commitFrozenKeyStaging(frozenKeys, frozenKeyStaging);
        }
        return true;
      }, replayGate);
      if (evalRes.isDeadlock) violated.add('deadlock');
      let unknownReachables: string[] = [];
      if (hasReachable && seen !== undefined) {
        const remaining = new Set<string>(reachNames);
        for (const name of Array.from(remaining)) {
          const reachSpec = spec.reachable![name]!;
          if (expectDetBool(() => reachSpec.goal(current), `Reachable "${name}" goal()`)) {
            remaining.delete(name);
          }
        }
        if (remaining.size > 0) {
          const truncated = checkReplayReachable(spec, maxStates, actions, remaining, seen, queue, replayHooks, violated, evalRes.truncatedByBound, replayGate);
          if (truncated) {
            unknownReachables = Array.from(remaining);
          }
        }
      }

      if (violated.size === 0) {
        return { status: 'ok', finalState: current, states, unknownReachables };
      }
      return { status: 'violated', finalState: current, states, violated: Array.from(violated), unknownReachables };
    } catch (err) {
      if (currentStep === undefined && violated.size > 0) {
        const msg = errorMessage(err);
        if (msg.includes('exceeded maxStates')) {
          return {
            status: 'violated',
            finalState: current,
            states,
            violated: Array.from(violated),
            unknownReachables: [],
          };
        }
      }
      return {
        status: 'error',
        finalState: current,
        states,
        violated: Array.from(violated),
        error: errorMessage(err),
        ...(currentStep !== undefined ? { failedStep: currentStep } : {}),
        unknownReachables: [],
      };
    }
  });
}
