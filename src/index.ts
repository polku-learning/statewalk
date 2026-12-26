import { brandModel } from './brand.js';

declare const usesBrand: unique symbol;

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
};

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

export type Model<W = JsonValue> = { readonly spec: ModelSpec<W> };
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
export type CheckFailure<W = JsonValue> = {
  readonly kind: FailureKind;
  readonly message: string;
  readonly property?: string;
  readonly trace?: Trace<W>;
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
  | { readonly status: 'ok'; readonly finalState: W; readonly states: readonly W[] }
  | { readonly status: 'violated'; readonly finalState: W; readonly states: readonly W[]; readonly violated: readonly string[] }
  | {
      readonly status: 'error';
      readonly finalState: W;
      readonly states: readonly W[];
      readonly violated: readonly string[];
      readonly error: string;
      readonly failedStep?: number;
    };

type SwapFn = (...args: readonly unknown[]) => unknown;
type HandleScope = {
  readonly called: Set<string> | null;
  readonly overrides: ReadonlyMap<string, SwapFn> | null;
};
type UsesHandle = {
  readonly target: Record<string, unknown>;
  readonly pushScope: (scope: HandleScope) => void;
  readonly popScope: () => void;
};
type ActionEntry<W> = { readonly name: string; readonly kind: 'action' | 'environment'; readonly key: string; readonly spec: ActionSpec<W> };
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
  sawMultiParams: boolean;
  sawSelfLoop: boolean;
  sawBoundPruned: boolean;
};
type TerminalStats = { sawTrue: boolean; sawFalse: boolean };
type PathSegment = string | number;
type StructuralInterner = {
  readonly descToId: Map<string, string>;
  readonly frozenToKey: WeakMap<object, string>;
  nextId: number;
};
type FrozenKeyResult = { readonly value: unknown; readonly key: string };
type FieldTrackNode = {
  readonly leaf: boolean;
  readonly objectChildren: ReadonlyMap<string, FieldTrackNode> | undefined;
  readonly arrayChildren: ReadonlyMap<number, FieldTrackNode> | undefined;
};
type EvaluatedTransition<W> = {
  readonly entry: ActionEntry<W>;
  readonly stepInfo: TraceStep;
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
type EvalHooks = {
  readonly doubleCheck: boolean;
  readonly runGuard: <T>(fn: () => T, label: string, extraStep?: TraceStep) => T;
  readonly runBool: (fn: () => unknown, label: string, extraStep?: TraceStep) => boolean;
  readonly failDeterminism: (label: string, extraStep?: TraceStep) => never;
  readonly failSoundness: (message: string) => never;
  readonly actionStats?: ReadonlyMap<string, ActionStats>;
  readonly terminalStats?: TerminalStats;
};
type ExploreOutcome<W> = {
  readonly states: number;
  readonly edges: number;
  readonly maxShortestSteps: number;
  readonly truncatedByBound: number;
  keyToId: ReadonlyMap<string, number> | undefined;
  readonly keyMismatch: boolean;
  readonly violations: Map<string, PropertyViolation<W>>;
  readonly failures: CheckFailure<W>[];
  readonly actionStats: Map<string, ActionStats> | undefined;
  readonly terminalStats: TerminalStats | undefined;
  readonly fieldTracker: FieldTrackNode | null | undefined;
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
const usesHandles = new WeakMap<object, UsesHandle>();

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

function formatErrorPath(label: string, path: readonly PathSegment[]): string {
  let out = label;
  for (let i = 0; i < path.length; i += 1) {
    const seg = path[i]!;
    out += typeof seg === 'number' ? `[${seg}]` : `.${seg}`;
  }
  return out;
}

function createInterner(): StructuralInterner {
  return { descToId: new Map<string, string>(), frozenToKey: new WeakMap<object, string>(), nextId: 0 };
}

function internDescriptor(interner: StructuralInterner, desc: string): string {
  let token = interner.descToId.get(desc);
  if (token === undefined) {
    token = `i:${interner.nextId}`;
    interner.nextId += 1;
    interner.descToId.set(desc, token);
  }
  return token;
}

function freezeAndKeyValue(
  value: unknown,
  path: PathSegment[],
  label: string,
  seen: Set<object>,
  memo: Map<object, FrozenKeyResult>,
  interner: StructuralInterner,
  recordFrozen: boolean,
): FrozenKeyResult {
  if (value === null) return { value: null, key: 'null' };
  if (typeof value === 'boolean') return { value, key: value ? 'true' : 'false' };
  if (typeof value === 'string') return { value, key: JSON.stringify(value) };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${formatErrorPath(label, path)}: ${String(value)}`);
    const normalized = Object.is(value, -0) ? 0 : value;
    return { value: normalized, key: String(normalized) };
  }
  if (Array.isArray(value)) {
    const knownKey = interner.frozenToKey.get(value);
    if (knownKey !== undefined) return { value, key: knownKey };
    const cached = memo.get(value);
    if (cached !== undefined) return cached;
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    seen.add(value);
    const len = value.length;
    const out: unknown[] = new Array(len);
    let desc = 'a:[';
    for (let i = 0; i < len; i += 1) {
      const propDesc = Object.getOwnPropertyDescriptor(value, i);
      if (propDesc === undefined) throw new Error(`Sparse array hole at ${formatErrorPath(label, path)}[${i}]`);
      if (propDesc.get !== undefined || propDesc.set !== undefined) {
        throw new Error(`Accessor property not allowed at ${formatErrorPath(label, path)}[${i}]`);
      }
      path.push(i);
      const child = freezeAndKeyValue(propDesc.value, path, label, seen, memo, interner, recordFrozen);
      path.pop();
      out[i] = child.value;
      if (i > 0) desc += ',';
      desc += child.key;
    }
    seen.delete(value);
    const frozen = Object.freeze(out);
    const key = internDescriptor(interner, `${desc}]`);
    if (recordFrozen) interner.frozenToKey.set(frozen, key);
    const res: FrozenKeyResult = { value: frozen, key };
    memo.set(value, res);
    return res;
  }
  if (isPlainObject(value)) {
    const knownKey = interner.frozenToKey.get(value);
    if (knownKey !== undefined) return { value, key: knownKey };
    const cached = memo.get(value);
    if (cached !== undefined) return cached;
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(`Symbol property not allowed at ${formatErrorPath(label, path)}`);
    seen.add(value);
    const keys = Object.keys(value);
    const len = keys.length;
    const dst: Record<string, unknown> = {};
    if (len === 0) {
      seen.delete(value);
      const frozen = Object.freeze(dst);
      const key = internDescriptor(interner, 'o:{}');
      if (recordFrozen) interner.frozenToKey.set(frozen, key);
      const res: FrozenKeyResult = { value: frozen, key };
      memo.set(value, res);
      return res;
    }
    const childKeys: string[] = new Array(len);
    let isSorted = true;
    for (let i = 0; i < len; i += 1) {
      const k = keys[i]!;
      if (i > 0 && keys[i - 1]! > k) isSorted = false;
      const propDesc = Object.getOwnPropertyDescriptor(value, k);
      if (propDesc === undefined) throw new Error(`Missing property descriptor at ${formatErrorPath(label, path)}.${k}`);
      if (propDesc.get !== undefined || propDesc.set !== undefined) {
        throw new Error(`Accessor property not allowed at ${formatErrorPath(label, path)}.${k}`);
      }
      path.push(k);
      const child = freezeAndKeyValue(propDesc.value, path, label, seen, memo, interner, recordFrozen);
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
      childKeys[i] = child.key;
    }
    seen.delete(value);
    let desc = 'o:{';
    if (isSorted) {
      for (let i = 0; i < len; i += 1) {
        if (i > 0) desc += ',';
        desc += `${JSON.stringify(keys[i]!)}:${childKeys[i]!}`;
      }
    } else {
      const order: number[] = new Array(len);
      for (let i = 0; i < len; i += 1) order[i] = i;
      order.sort((a, b) => (keys[a]! < keys[b]! ? -1 : keys[a]! > keys[b]! ? 1 : 0));
      for (let i = 0; i < len; i += 1) {
        const idx = order[i]!;
        if (i > 0) desc += ',';
        desc += `${JSON.stringify(keys[idx]!)}:${childKeys[idx]!}`;
      }
    }
    const frozen = Object.freeze(dst);
    const key = internDescriptor(interner, `${desc}}`);
    if (recordFrozen) interner.frozenToKey.set(frozen, key);
    const res: FrozenKeyResult = { value: frozen, key };
    memo.set(value, res);
    return res;
  }
  throw new Error(`Non-JSON value at ${formatErrorPath(label, path)}: ${Object.prototype.toString.call(value)}`);
}

function freezeAndKey<T>(value: T, label: string, interner: StructuralInterner): { readonly value: T; readonly key: string } {
  const res = freezeAndKeyValue(value, [], label, new Set<object>(), new Map<object, FrozenKeyResult>(), interner, true);
  return { value: res.value as T, key: res.key };
}

function validateAndKeyValue(
  value: unknown,
  path: PathSegment[],
  label: string,
  seen: Set<object>,
  memo: Map<object, string>,
  interner: StructuralInterner,
): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${formatErrorPath(label, path)}: ${String(value)}`);
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (Array.isArray(value)) {
    const knownKey = interner.frozenToKey.get(value);
    if (knownKey !== undefined) return knownKey;
    const cached = memo.get(value);
    if (cached !== undefined) return cached;
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    seen.add(value);
    const len = value.length;
    let desc = 'a:[';
    for (let i = 0; i < len; i += 1) {
      const propDesc = Object.getOwnPropertyDescriptor(value, i);
      if (propDesc === undefined) throw new Error(`Sparse array hole at ${formatErrorPath(label, path)}[${i}]`);
      if (propDesc.get !== undefined || propDesc.set !== undefined) {
        throw new Error(`Accessor property not allowed at ${formatErrorPath(label, path)}[${i}]`);
      }
      path.push(i);
      const childKey = validateAndKeyValue(propDesc.value, path, label, seen, memo, interner);
      path.pop();
      if (i > 0) desc += ',';
      desc += childKey;
    }
    seen.delete(value);
    const key = internDescriptor(interner, `${desc}]`);
    memo.set(value, key);
    return key;
  }
  if (isPlainObject(value)) {
    const knownKey = interner.frozenToKey.get(value);
    if (knownKey !== undefined) return knownKey;
    const cached = memo.get(value);
    if (cached !== undefined) return cached;
    if (seen.has(value)) throw new Error(`Circular reference at ${formatErrorPath(label, path)}`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(`Symbol property not allowed at ${formatErrorPath(label, path)}`);
    seen.add(value);
    const keys = Object.keys(value);
    if (keys.length > 1) keys.sort();
    let desc = 'o:{';
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      const propDesc = Object.getOwnPropertyDescriptor(value, k);
      if (propDesc === undefined) throw new Error(`Missing property descriptor at ${formatErrorPath(label, path)}.${k}`);
      if (propDesc.get !== undefined || propDesc.set !== undefined) {
        throw new Error(`Accessor property not allowed at ${formatErrorPath(label, path)}.${k}`);
      }
      path.push(k);
      const childKey = validateAndKeyValue(propDesc.value, path, label, seen, memo, interner);
      path.pop();
      if (i > 0) desc += ',';
      desc += `${JSON.stringify(k)}:${childKey}`;
    }
    seen.delete(value);
    const key = internDescriptor(interner, `${desc}}`);
    memo.set(value, key);
    return key;
  }
  throw new Error(`Non-JSON value at ${formatErrorPath(label, path)}: ${Object.prototype.toString.call(value)}`);
}

function validateAndKey(value: unknown, label: string, interner: StructuralInterner): string {
  return validateAndKeyValue(value, [], label, new Set<object>(), new Map<object, string>(), interner);
}

function freezeAndDeduplicateParams(
  rawParams: readonly unknown[],
  label: string,
  interner: StructuralInterner,
): { readonly params: readonly unknown[]; readonly key: string; readonly itemKeys: ReadonlySet<string> } {
  const seen = new Set<object>([rawParams]);
  const memo = new Map<object, FrozenKeyResult>();
  const path: PathSegment[] = [];
  const unique: unknown[] = [];
  const itemKeys = new Set<string>();
  const len = rawParams.length;
  let fullDesc = 'a:[';
  for (let i = 0; i < len; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(rawParams, i);
    if (desc === undefined) throw new Error(`Sparse array hole at ${label}[${i}]`);
    if (desc.get !== undefined || desc.set !== undefined) {
      throw new Error(`Accessor property not allowed at ${label}[${i}]`);
    }
    path.push(i);
    const child = freezeAndKeyValue(desc.value, path, label, seen, memo, interner, false);
    path.pop();
    if (i > 0) fullDesc += ',';
    fullDesc += child.key;
    if (!itemKeys.has(child.key)) {
      itemKeys.add(child.key);
      unique.push(child.value);
    }
  }
  seen.delete(rawParams);
  return { params: unique, key: internDescriptor(interner, `${fullDesc}]`), itemKeys };
}

function frozenValueKey(value: unknown, interner: StructuralInterner): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  return interner.frozenToKey.get(value as object)!;
}

const LEAF_TRACK_NODE: FieldTrackNode = Object.freeze({
  leaf: true,
  objectChildren: undefined,
  arrayChildren: undefined,
});

function buildFieldTrackNode(value: unknown, isRoot: boolean, memo: Map<object, FieldTrackNode | null>): FieldTrackNode | null {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0) {
      if (!isRoot && memo.has(value)) return memo.get(value)!;
      const objectChildren = new Map<string, FieldTrackNode>();
      for (const k of keys) {
        const child = buildFieldTrackNode(value[k], false, memo);
        if (child !== null) objectChildren.set(k, child);
      }
      const node: FieldTrackNode | null =
        objectChildren.size > 0 ? { leaf: false, objectChildren, arrayChildren: undefined } : null;
      if (!isRoot) memo.set(value, node);
      return node;
    }
  }
  if (Array.isArray(value) && value.length > 0) {
    if (value.some((item) => isPlainObject(item) || Array.isArray(item))) {
      if (!isRoot && memo.has(value)) return memo.get(value)!;
      const arrayChildren = new Map<number, FieldTrackNode>();
      for (let i = 0; i < value.length; i += 1) {
        const child = buildFieldTrackNode(value[i], false, memo);
        if (child !== null) arrayChildren.set(i, child);
      }
      const node: FieldTrackNode | null =
        arrayChildren.size > 0 ? { leaf: false, objectChildren: undefined, arrayChildren } : null;
      if (!isRoot) memo.set(value, node);
      return node;
    }
  }
  return isRoot ? null : LEAF_TRACK_NODE;
}

function mergeFieldTrackNodes(
  a: FieldTrackNode,
  b: FieldTrackNode,
  memo: Map<FieldTrackNode, Map<FieldTrackNode, FieldTrackNode>>,
): FieldTrackNode {
  if (a === b) return a;
  let byA = memo.get(a);
  if (byA !== undefined) {
    const cached = byA.get(b);
    if (cached !== undefined) return cached;
  }
  let objectChildren: Map<string, FieldTrackNode> | undefined;
  if (a.objectChildren !== undefined || b.objectChildren !== undefined) {
    objectChildren = new Map<string, FieldTrackNode>();
    if (a.objectChildren !== undefined) {
      for (const [k, child] of a.objectChildren.entries()) objectChildren.set(k, child);
    }
    if (b.objectChildren !== undefined) {
      for (const [k, child] of b.objectChildren.entries()) {
        const existing = objectChildren.get(k);
        objectChildren.set(k, existing !== undefined ? mergeFieldTrackNodes(existing, child, memo) : child);
      }
    }
  }
  let arrayChildren: Map<number, FieldTrackNode> | undefined;
  if (a.arrayChildren !== undefined || b.arrayChildren !== undefined) {
    arrayChildren = new Map<number, FieldTrackNode>();
    if (a.arrayChildren !== undefined) {
      for (const [i, child] of a.arrayChildren.entries()) arrayChildren.set(i, child);
    }
    if (b.arrayChildren !== undefined) {
      for (const [i, child] of b.arrayChildren.entries()) {
        const existing = arrayChildren.get(i);
        arrayChildren.set(i, existing !== undefined ? mergeFieldTrackNodes(existing, child, memo) : child);
      }
    }
  }
  const merged: FieldTrackNode = {
    leaf: a.leaf || b.leaf,
    objectChildren,
    arrayChildren,
  };
  if (byA === undefined) {
    byA = new Map<FieldTrackNode, FieldTrackNode>();
    memo.set(a, byA);
  }
  byA.set(b, merged);
  return merged;
}

function buildFieldTracker<W>(frozenInits: readonly W[]): FieldTrackNode | null {
  const buildMemo = new Map<object, FieldTrackNode | null>();
  const mergeMemo = new Map<FieldTrackNode, Map<FieldTrackNode, FieldTrackNode>>();
  let root: FieldTrackNode | null = null;
  for (const initState of frozenInits) {
    const nextRoot = buildFieldTrackNode(initState, true, buildMemo);
    if (nextRoot === null) continue;
    root = root === null ? nextRoot : mergeFieldTrackNodes(root, nextRoot, mergeMemo);
  }
  return root;
}

function pruneAbsentSide(
  node: FieldTrackNode,
  presentVal: unknown,
  interner: StructuralInterner,
  memo: Map<FieldTrackNode, Map<string, FieldTrackNode | null>>,
): FieldTrackNode | null {
  const presentKey = frozenValueKey(presentVal, interner);
  let byNode = memo.get(node);
  if (byNode !== undefined && byNode.has(presentKey)) {
    return byNode.get(presentKey)!;
  }

  let nextObjectChildren = node.objectChildren;
  if (node.objectChildren !== undefined && isPlainObject(presentVal)) {
    let changed = false;
    let updated: Map<string, FieldTrackNode> | undefined;
    for (const [k, child] of node.objectChildren.entries()) {
      if (Object.prototype.hasOwnProperty.call(presentVal, k)) {
        const pruned = pruneAbsentSide(child, presentVal[k], interner, memo);
        if (pruned !== child) {
          if (!changed) {
            changed = true;
            updated = new Map<string, FieldTrackNode>();
            for (const [pk, pc] of node.objectChildren.entries()) {
              if (pk === k) break;
              updated.set(pk, pc);
            }
          }
          if (pruned !== null) updated!.set(k, pruned);
        } else if (changed) {
          updated!.set(k, child);
        }
      } else if (changed) {
        updated!.set(k, child);
      }
    }
    if (changed) {
      nextObjectChildren = updated!.size > 0 ? updated : undefined;
    }
  }

  let nextArrayChildren = node.arrayChildren;
  if (node.arrayChildren !== undefined && Array.isArray(presentVal)) {
    let changed = false;
    let updated: Map<number, FieldTrackNode> | undefined;
    for (const [i, child] of node.arrayChildren.entries()) {
      if (i < presentVal.length) {
        const pruned = pruneAbsentSide(child, presentVal[i], interner, memo);
        if (pruned !== child) {
          if (!changed) {
            changed = true;
            updated = new Map<number, FieldTrackNode>();
            for (const [pi, pc] of node.arrayChildren.entries()) {
              if (pi === i) break;
              updated.set(pi, pc);
            }
          }
          if (pruned !== null) updated!.set(i, pruned);
        } else if (changed) {
          updated!.set(i, child);
        }
      } else if (changed) {
        updated!.set(i, child);
      }
    }
    if (changed) {
      nextArrayChildren = updated!.size > 0 ? updated : undefined;
    }
  }

  let res: FieldTrackNode | null;
  if (!node.leaf && nextObjectChildren === node.objectChildren && nextArrayChildren === node.arrayChildren) {
    res = node;
  } else if (nextObjectChildren === undefined && nextArrayChildren === undefined) {
    res = null;
  } else {
    res = { leaf: false, objectChildren: nextObjectChildren, arrayChildren: nextArrayChildren };
  }

  if (byNode === undefined) {
    byNode = new Map<string, FieldTrackNode | null>();
    memo.set(node, byNode);
  }
  byNode.set(presentKey, res);
  return res;
}

function pruneFieldTracker(
  node: FieldTrackNode,
  prev: unknown,
  next: unknown,
  interner: StructuralInterner,
  pairMemo: Map<FieldTrackNode, Map<string, FieldTrackNode | null>>,
  absentMemo: Map<FieldTrackNode, Map<string, FieldTrackNode | null>>,
): FieldTrackNode | null {
  if (prev === next) return node;
  const prevKey = frozenValueKey(prev, interner);
  const nextKey = frozenValueKey(next, interner);
  if (prevKey === nextKey) return node;

  const pairKey = `${prevKey}|${nextKey}`;
  let byNode = pairMemo.get(node);
  if (byNode !== undefined && byNode.has(pairKey)) {
    return byNode.get(pairKey)!;
  }

  let nextObjectChildren = node.objectChildren;
  if (node.objectChildren !== undefined) {
    const prevIsObj = isPlainObject(prev);
    const nextIsObj = isPlainObject(next);
    if (prevIsObj || nextIsObj) {
      let changed = false;
      let updated: Map<string, FieldTrackNode> | undefined;
      for (const [k, child] of node.objectChildren.entries()) {
        const prevHas = prevIsObj && Object.prototype.hasOwnProperty.call(prev, k);
        const nextHas = nextIsObj && Object.prototype.hasOwnProperty.call(next, k);
        let pruned: FieldTrackNode | null = child;
        if (prevHas && nextHas) {
          pruned = pruneFieldTracker(child, prev[k], next[k], interner, pairMemo, absentMemo);
        } else if (prevHas) {
          pruned = pruneAbsentSide(child, prev[k], interner, absentMemo);
        } else if (nextHas) {
          pruned = pruneAbsentSide(child, next[k], interner, absentMemo);
        }
        if (pruned !== child) {
          if (!changed) {
            changed = true;
            updated = new Map<string, FieldTrackNode>();
            for (const [pk, pc] of node.objectChildren.entries()) {
              if (pk === k) break;
              updated.set(pk, pc);
            }
          }
          if (pruned !== null) updated!.set(k, pruned);
        } else if (changed) {
          updated!.set(k, child);
        }
      }
      if (changed) {
        nextObjectChildren = updated!.size > 0 ? updated : undefined;
      }
    }
  }

  let nextArrayChildren = node.arrayChildren;
  if (node.arrayChildren !== undefined) {
    const prevIsArr = Array.isArray(prev);
    const nextIsArr = Array.isArray(next);
    if (prevIsArr || nextIsArr) {
      let changed = false;
      let updated: Map<number, FieldTrackNode> | undefined;
      for (const [i, child] of node.arrayChildren.entries()) {
        const prevHas = prevIsArr && i < prev.length;
        const nextHas = nextIsArr && i < next.length;
        let pruned: FieldTrackNode | null = child;
        if (prevHas && nextHas) {
          pruned = pruneFieldTracker(child, prev[i], next[i], interner, pairMemo, absentMemo);
        } else if (prevHas) {
          pruned = pruneAbsentSide(child, prev[i], interner, absentMemo);
        } else if (nextHas) {
          pruned = pruneAbsentSide(child, next[i], interner, absentMemo);
        }
        if (pruned !== child) {
          if (!changed) {
            changed = true;
            updated = new Map<number, FieldTrackNode>();
            for (const [pi, pc] of node.arrayChildren.entries()) {
              if (pi === i) break;
              updated.set(pi, pc);
            }
          }
          if (pruned !== null) updated!.set(i, pruned);
        } else if (changed) {
          updated!.set(i, child);
        }
      }
      if (changed) {
        nextArrayChildren = updated!.size > 0 ? updated : undefined;
      }
    }
  }

  let res: FieldTrackNode | null;
  if (!node.leaf && nextObjectChildren === node.objectChildren && nextArrayChildren === node.arrayChildren) {
    res = node;
  } else if (nextObjectChildren === undefined && nextArrayChildren === undefined) {
    res = null;
  } else {
    res = { leaf: false, objectChildren: nextObjectChildren, arrayChildren: nextArrayChildren };
  }

  if (byNode === undefined) {
    byNode = new Map<string, FieldTrackNode | null>();
    pairMemo.set(node, byNode);
  }
  byNode.set(pairKey, res);
  return res;
}

function collectTrackedPaths(node: FieldTrackNode, segments: PathSegment[], out: Array<readonly PathSegment[]>): void {
  if (node.leaf && segments.length > 0) {
    out.push([...segments]);
  }
  if (node.objectChildren !== undefined) {
    for (const [k, child] of node.objectChildren.entries()) {
      segments.push(k);
      collectTrackedPaths(child, segments, out);
      segments.pop();
    }
  }
  if (node.arrayChildren !== undefined) {
    for (const [i, child] of node.arrayChildren.entries()) {
      segments.push(i);
      collectTrackedPaths(child, segments, out);
      segments.pop();
    }
  }
}

function formatPath(segments: readonly PathSegment[]): string {
  let out = '';
  for (const seg of segments) {
    if (typeof seg === 'number') {
      out += `[${seg}]`;
    } else {
      out += out.length === 0 ? seg : `.${seg}`;
    }
  }
  return out;
}

function formatCanonicalJson(value: unknown, memo: Map<object, string>): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  const obj = value as object;
  const cached = memo.get(obj);
  if (cached !== undefined) return cached;
  let out: string;
  if (Array.isArray(value)) {
    out = `[${value.map((item) => formatCanonicalJson(item, memo)).join(',')}]`;
  } else {
    const rec = value as Record<string, unknown>;
    out = `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${formatCanonicalJson(rec[k], memo)}`).join(',')}}`;
  }
  memo.set(obj, out);
  return out;
}

function readPathCanonicalJson(state: unknown, segments: readonly PathSegment[]): string {
  let cursor: unknown = state;
  for (const seg of segments) {
    if (typeof seg === 'number') {
      if (!Array.isArray(cursor) || seg < 0 || seg >= cursor.length) return '<absent>';
      cursor = cursor[seg];
    } else {
      if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) return '<absent>';
      cursor = cursor[seg];
    }
  }
  return formatCanonicalJson(cursor, new Map<object, string>());
}

function classifyError(err: unknown): 'purity' | 'determinism' | 'soundness' {
  if (err instanceof Error && err.name === 'NonDeterministicError') {
    return 'determinism';
  }
  if (err instanceof TypeError && /read only|not extensible|Cannot add property|Cannot assign|Cannot delete|Cannot define property/i.test(err.message)) {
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

function listActions<W>(spec: ModelSpec<W>, reverse = false): ActionEntry<W>[] {
  const entries: ActionEntry<W>[] = Object.keys(spec.actions).map((name) => ({
    name,
    kind: 'action',
    key: `action:${name}`,
    spec: spec.actions[name]!,
  }));
  if (spec.environment !== undefined) {
    for (const name of Object.keys(spec.environment)) {
      entries.push({ name, kind: 'environment', key: `environment:${name}`, spec: spec.environment[name]! });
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

function resolveSwapTarget(
  faultName: string,
  swapKey: string,
  subjectsMap: ReadonlyMap<string, UsesHandle>,
  baselineCalls?: ReadonlyMap<UsesHandle, ReadonlySet<string>>,
): { readonly handle: UsesHandle; readonly fnName: string } | { readonly error: string } {
  const dotIdx = swapKey.indexOf('.');
  if (dotIdx <= 0 || dotIdx === swapKey.length - 1) {
    return { error: `Fault "${faultName}" swap key "${swapKey}" must be qualified as "<subject>.<fn>"` };
  }
  const subjectName = swapKey.slice(0, dotIdx);
  const fnName = swapKey.slice(dotIdx + 1);
  const handle = subjectsMap.get(subjectName);
  if (handle === undefined) {
    return { error: `Fault "${faultName}" references unknown subject "${subjectName}"` };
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

function evaluateStateTransitions<W>(
  spec: ModelSpec<W>,
  actions: readonly ActionEntry<W>[],
  state: W,
  currKey: string,
  hooks: EvalHooks,
  interner: StructuralInterner,
  onTransition: (t: EvaluatedTransition<W>) => boolean,
): StateEvaluation {
  let hasNonSelfOut = false;
  let truncatedByBound = false;
  let stoppedEarly = false;

  outer: for (const entry of actions) {
    const stats = hooks.actionStats?.get(entry.key);
    const hasParams = entry.spec.params !== undefined;
    let paramList: readonly unknown[] = [undefined];

    if (hasParams) {
      const label = `Action "${entry.name}" params()`;
      const p1 = hooks.runGuard(() => entry.spec.params!(state), label);
      if (!Array.isArray(p1)) hooks.failSoundness(`${label} must return an array`);
      const deduped = hooks.runGuard(() => freezeAndDeduplicateParams(p1, `${entry.name}.params`, interner), label);
      if (hooks.doubleCheck) {
        const p2 = hooks.runGuard(() => entry.spec.params!(state), label);
        if (!Array.isArray(p2)) hooks.failSoundness(`${label} must return an array`);
        const p2Key = hooks.runGuard(() => validateAndKey(p2, `${entry.name}.params`, interner), label);
        if (deduped.key !== p2Key) hooks.failDeterminism(label);
      }
      if (stats !== undefined && deduped.params.length >= 2) stats.sawMultiParams = true;
      paramList = deduped.params;
    }

    for (const param of paramList) {
      if (entry.spec.when !== undefined) {
        const label = `Action "${entry.name}" when()`;
        const enabled = hooks.runBool(() => entry.spec.when!(state, param), label);
        if (enabled) {
          if (stats !== undefined) stats.sawTrue = true;
        } else {
          if (stats !== undefined) stats.sawFalse = true;
          continue;
        }
      }

      const stepInfo = makeStep(entry.kind, entry.name, hasParams, param);
      const nextLabel = `Action "${entry.name}" next()`;
      const n1 = hooks.runGuard(() => entry.spec.next(state, param), nextLabel, stepInfo);
      const { value: fn1, key: nextKey } = hooks.runGuard(() => freezeAndKey(n1, `${entry.name}.next`, interner), nextLabel, stepInfo);
      if (hooks.doubleCheck) {
        const n2 = hooks.runGuard(() => entry.spec.next(state, param), nextLabel, stepInfo);
        const n2Key = hooks.runGuard(() => validateAndKey(n2, `${entry.name}.next`, interner), nextLabel, stepInfo);
        if (nextKey !== n2Key) hooks.failDeterminism(nextLabel, stepInfo);
      }

      if (spec.bound !== undefined && !hooks.runBool(() => spec.bound!(fn1), 'bound()', stepInfo)) {
        truncatedByBound = true;
        if (stats !== undefined) stats.sawBoundPruned = true;
        continue;
      }

      const isSelfLoop = nextKey === currKey;
      if (isSelfLoop) {
        if (stats !== undefined) stats.sawSelfLoop = true;
      } else {
        hasNonSelfOut = true;
        if (stats !== undefined) stats.fired = true;
      }
      if (!onTransition({ entry, stepInfo, nextState: fn1, nextKey, isSelfLoop })) {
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

  const isDeadlock = !hasNonSelfOut && !truncatedByBound && !isTerminal;
  return { hasNonSelfOut, truncatedByBound, isTerminal, isDeadlock, stoppedEarly: false };
}

function explore<W>(
  spec: ModelSpec<W>,
  maxStates: number,
  interner: StructuralInterner,
  faultName?: string,
  reverseActions = false,
  stopWhenBroken?: ReadonlySet<string>,
  collectVacuity = true,
  referenceKeys?: ReadonlyMap<string, number>,
  retainKeys = false,
): ExploreOutcome<W> {
  const actions = listActions(spec, reverseActions);
  const invariantNames = Object.keys(spec.invariants);
  const stepNames = spec.steps !== undefined ? Object.keys(spec.steps) : [];
  const violations = new Map<string, PropertyViolation<W>>();
  const failures: CheckFailure<W>[] = [];
  const actionStats = collectVacuity ? new Map<string, ActionStats>() : undefined;
  const terminalStats: TerminalStats | undefined = collectVacuity ? { sawTrue: false, sawFalse: false } : undefined;
  let fieldTracker: FieldTrackNode | null | undefined = undefined;
  const nodes: GraphNode<W>[] = [];
  const keyToId = referenceKeys === undefined ? new Map<string, number>() : undefined;
  const refToRevId = referenceKeys !== undefined ? new Int32Array(referenceKeys.size).fill(-1) : undefined;
  let extraKeyToId: Map<string, number> | undefined = undefined;
  let keyMismatch = false;
  const reachNames = spec.reachable !== undefined ? Object.keys(spec.reachable) : [];
  const hasReachable = reachNames.length > 0;
  const needReachable =
    hasReachable &&
    (stopWhenBroken === undefined ||
      stopWhenBroken.size === 0 ||
      reachNames.some((name) => stopWhenBroken.has(name)));
  const inEdges: (number[] | undefined)[] | undefined = needReachable ? [] : undefined;
  let reachCapacity = needReachable ? Math.min(maxStates, 64) : 0;
  const reachGoals: Uint8Array[] = needReachable ? reachNames.map(() => new Uint8Array(reachCapacity)) : [];
  let totalEdges = 0;
  let truncatedCount = 0;
  let maxShortestSteps = 0;

  if (actionStats !== undefined) {
    for (const a of actions) {
      actionStats.set(a.key, {
        fired: false,
        sawTrue: false,
        sawFalse: false,
        sawMultiParams: false,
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
  const recordNodeKey = (key: string, id: number): void => {
    if (referenceKeys !== undefined) {
      const baseId = referenceKeys.get(key);
      if (baseId !== undefined) {
        refToRevId![baseId] = id;
      } else {
        keyMismatch = true;
        if (extraKeyToId === undefined) extraKeyToId = new Map<string, number>();
        extraKeyToId.set(key, id);
      }
      return;
    }
    keyToId!.set(key, id);
  };

  const fail: (kind: FailureKind, message: string, nodeId?: number, extraStep?: TraceStep, property?: string) => never = (kind, message, nodeId, extraStep, property) => {
    throw new AbortExplore<W>({
      kind,
      message,
      ...(property !== undefined ? { property } : {}),
      ...(nodeId !== undefined ? { trace: buildTrace(nodes, nodeId, extraStep, faultName) } : {}),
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
      if (!runDetBool(() => inv.holds(state), `Invariant "${invName}"`, nodeId, undefined, invName)) {
        recordViolation(violations, failures, invName, 'invariant', inv.claim, () => buildTrace(nodes, nodeId, undefined, faultName));
      }
    }
  };
  const addNode = (state: W, key: string, parentId: number | null, viaStep: TraceStep | null): number => {
    if (nodes.length >= maxStates) fail('limit', `State space exceeded maxStates (${maxStates})`);
    const id = nodes.length;
    nodes.push({ id, state, key, parentId, viaStep });
    recordNodeKey(key, id);
    checkInvariantsAt(id, state);
    return id;
  };

  const frozenInits: Array<{ readonly value: W; readonly key: string }> = [];

  try {
    if (spec.init.length === 0) fail('soundness', 'Model init must contain at least one state');

    for (let i = 0; i < spec.init.length; i += 1) {
      const frozenInit = (() => {
        try { return freezeAndKey(spec.init[i]!, `init[${i}]`, interner); }
        catch (err) { return fail('soundness', `Invalid init state: ${errorMessage(err)}`); }
      })();
      if (spec.bound !== undefined && !runDetBool(() => spec.bound!(frozenInit.value), 'bound()')) {
        fail('soundness', `init[${i}] violates bound()`);
      }
      frozenInits.push(frozenInit);
    }

    if (collectVacuity) {
      fieldTracker = buildFieldTracker(frozenInits.map((entry) => entry.value));
    }

    let stoppedEarly = false;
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
      doubleCheck: true,
      runGuard: (fn, label, extraStep) => runGuard(fn, label, currentNodeId, extraStep),
      runBool: (fn, label, extraStep) => runDetBool(fn, label, currentNodeId, extraStep),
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

      const evalRes = evaluateStateTransitions(spec, actions, uState, currKey, evalHooks, interner, (t) => {
        if (spec.steps !== undefined) {
          for (const stepName of stepNames) {
            const stepInv = spec.steps[stepName]!;
            if (!runDetBool(() => stepInv.holds(uState, t.stepInfo, t.nextState), `Step invariant "${stepName}"`, u.id, t.stepInfo, stepName)) {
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
        }

        if (!t.isSelfLoop) {
          if (fieldTracker !== undefined && fieldTracker !== null) {
            fieldTracker = pruneFieldTracker(
              fieldTracker,
              uState,
              t.nextState,
              interner,
              new Map<FieldTrackNode, Map<string, FieldTrackNode | null>>(),
              new Map<FieldTrackNode, Map<string, FieldTrackNode | null>>(),
            );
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
      });

      if (evalRes.truncatedByBound) truncatedCount += 1;

      if (stoppedEarly) break;

      if (spec.terminal !== undefined && evalRes.isTerminal && evalRes.hasNonSelfOut && faultName === undefined) {
        fail('soundness', 'Terminal state has outgoing non-self-loop transitions', u.id);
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
        }
        for (let r = 0; r < reachNames.length; r += 1) {
          const reachName = reachNames[r]!;
          const reachSpec = spec.reachable![reachName]!;
          if (runDetBool(() => reachSpec.goal(uState), `Reachable "${reachName}" goal()`, u.id, undefined, reachName)) {
            reachGoals[r]![u.id] = 1;
          }
        }
      }

      if (u.parentId !== null) {
        u.state = undefined;
      }
    }

    if (!stoppedEarly && hasReachable && !needReachable && !failures.some(isHardFailure)) {
      return explore(spec, maxStates, interner, faultName, reverseActions, undefined, collectVacuity, referenceKeys, retainKeys);
    }

    if (!stoppedEarly && needReachable) {
      for (let r = 0; r < reachNames.length; r += 1) {
        const reachName = reachNames[r]!;
        const reachSpec = spec.reachable![reachName]!;
        const canReach = reachGoals[r]!;
        const revQueue: number[] = [];

        for (let i = 0; i < nodes.length; i += 1) {
          if (canReach[i] === 1) {
            revQueue.push(i);
          }
        }
        if (revQueue.length === 0) {
          recordViolation(
            violations,
            failures,
            reachName,
            'reachable',
            reachSpec.claim,
            () => buildTrace(nodes, 0, undefined, faultName),
            `"${reachName}" violated: ${reachSpec.claim} (no explored state satisfied goal())`,
          );
          continue;
        }
        let rHead = 0;
        while (rHead < revQueue.length) {
          const curr = revQueue[rHead]!;
          rHead += 1;
          const prevs = inEdges![curr];
          if (prevs !== undefined) {
            for (const prev of prevs) {
              if (canReach[prev] === 0) {
                canReach[prev] = 1;
                revQueue.push(prev);
              }
            }
          }
        }
        for (let i = 0; i < nodes.length; i += 1) {
          if (canReach[i] === 0) {
            recordViolation(violations, failures, reachName, 'reachable', reachSpec.claim, () => buildTrace(nodes, i, undefined, faultName));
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
  }

  return {
    states: nodes.length,
    edges: totalEdges,
    maxShortestSteps,
    truncatedByBound: truncatedCount,
    keyToId: retainKeys ? keyToId : undefined,
    keyMismatch,
    violations,
    failures,
    actionStats,
    terminalStats,
    fieldTracker,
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
    const value = readPathCanonicalJson(initState, segments);
    if (value !== '<absent>') values.add(value);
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

export function uses<T extends Record<string, unknown>>(prodModule: T): UsesSubject<T> {
  if (
    typeof prodModule !== 'object' ||
    prodModule === null ||
    Object.getPrototypeOf(prodModule) !== null ||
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
  const wrapperCache = new Map<string, { readonly targetFn: Function; readonly wrapper: SwapFn }>();
  const readProp = (prop: PropertyKey): unknown => {
    const value: unknown = Reflect.get(prodModule, prop, prodModule);
    if (typeof prop === 'string' && typeof value === 'function') {
      const cached = wrapperCache.get(prop);
      if (cached !== undefined && cached.targetFn === value) {
        return cached.wrapper;
      }
      const wrapper: SwapFn = (...args: readonly unknown[]): unknown => {
        const active = scopes.length > 0 ? scopes[scopes.length - 1] : undefined;
        if (active?.called !== null && active?.called !== undefined) {
          active.called.add(prop);
        }
        const swapped = active?.overrides?.get(prop);
        return Reflect.apply(swapped !== undefined ? swapped : value, prodModule, args);
      };
      wrapperCache.set(prop, { targetFn: value, wrapper });
      return wrapper;
    }
    return value;
  };
  const shadow: Record<string, unknown> = {};
  const proxy = new Proxy(shadow, {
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
        configurable: true,
        enumerable: desc.enumerable === true,
        writable: desc.writable === true,
        value: readProp(prop),
      };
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
  brandModel(m);
  return m;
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
    };
  }

  const maxStates = 'value' in maxStatesRes ? maxStatesRes.value : DEFAULT_MAX_STATES;

  const baselineCalls = new Map<UsesHandle, Set<string>>();
  const baselineScopes = new Map<UsesHandle, HandleScope>();
  const emptyScopes = new Map<UsesHandle, HandleScope>();
  for (const handle of subjectsMap.values()) {
    if (!baselineCalls.has(handle)) {
      const called = new Set<string>();
      baselineCalls.set(handle, called);
      baselineScopes.set(handle, { called, overrides: null });
      emptyScopes.set(handle, { called: null, overrides: null });
    }
  }

  const interner = createInterner();
  const base = withSubjectScopes(baselineScopes, () => explore(spec, maxStates, interner, undefined, false, undefined, true, undefined, true));
  failures.push(...base.failures);

  const subjectCallsSummary: Record<string, readonly string[]> = {};
  for (const [subjectName, handle] of subjectsMap.entries()) {
    const called = Array.from(baselineCalls.get(handle) ?? []).sort();
    subjectCallsSummary[subjectName] = called;
    if (called.length === 0) {
      failures.push({ kind: 'vacuity', message: `Subject "${subjectName}" (uses() module) had 0 invoked functions during exploration` });
    }
  }

  if (!base.failures.some(isHardFailure)) {
    const rev = withSubjectScopes(emptyScopes, () => explore(spec, maxStates, interner, undefined, true, undefined, false, base.keyToId, false));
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
      !sameStringSet(new Set(base.violations.keys()), new Set(rev.violations.keys()))
    ) {
      failures.push({ kind: 'determinism', message: 'Model exploration depends on action evaluation order' });
    }
  } else {
    base.keyToId = undefined;
  }

  const hardFail = failures.some(isHardFailure);
  if (!hardFail) {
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
        if (!stats.sawFalse) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" when() was never false` });
      }
      if (entry.spec.params !== undefined && !stats.sawMultiParams) {
        failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" params() never returned >= 2 distinct values` });
      }
    }
    if (spec.terminal !== undefined) {
      if (!base.terminalStats!.sawTrue) failures.push({ kind: 'vacuity', message: 'terminal() was never true in any reachable state' });
      if (!base.terminalStats!.sawFalse) failures.push({ kind: 'vacuity', message: 'terminal() was never false in any reachable state' });
    }
    if (base.fieldTracker !== undefined && base.fieldTracker !== null) {
      const stuckPaths: Array<readonly PathSegment[]> = [];
      collectTrackedPaths(base.fieldTracker, [], stuckPaths);
      for (const segments of stuckPaths) {
        const stuck = formatStuckValues(base.frozenInits, segments);
        failures.push({
          kind: 'vacuity',
          message: `State field "${formatPath(segments)}" never changes value across reachable transitions (stuck at ${stuck})`,
        });
      }
    }
  }

  const faultReports: Record<string, FaultReport<W>> = {};
  const brokenByAnyFault = new Set<string>();

  if (!hardFail) {
    for (const faultName of Object.keys(spec.faults)) {
      const faultSpec = spec.faults[faultName]!;
      const swapKeys = Object.keys(faultSpec.swap);
      if (swapKeys.length === 0 || faultSpec.breaks.length === 0) {
        failures.push({ kind: 'fault', message: `Fault "${faultName}" must specify non-empty swap and breaks` });
        faultReports[faultName] = { broken: [], violations: {} };
        continue;
      }

      let swapValid = true;
      const overridesByHandle = new Map<UsesHandle, Map<string, SwapFn>>();
      for (const swapKey of swapKeys) {
        const swapFn = faultSpec.swap[swapKey]!;
        const resolved = resolveSwapTarget(faultName, swapKey, subjectsMap, baselineCalls);
        if ('error' in resolved) {
          swapValid = false;
          failures.push({ kind: 'fault', message: resolved.error });
        } else {
          let map = overridesByHandle.get(resolved.handle);
          if (map === undefined) {
            map = new Map<string, SwapFn>();
            overridesByHandle.set(resolved.handle, map);
          }
          map.set(resolved.fnName, swapFn as SwapFn);
        }
      }

      if (!swapValid) {
        faultReports[faultName] = { broken: [], violations: {} };
        continue;
      }

      const faultScopes = new Map<UsesHandle, HandleScope>();
      for (const handle of subjectsMap.values()) {
        faultScopes.set(handle, { called: null, overrides: overridesByHandle.get(handle) ?? null });
      }

      const stopWhenBroken = new Set<string>();
      for (const expectedProp of faultSpec.breaks) {
        if (declaredProps.has(expectedProp) || expectedProp === 'deadlock') {
          stopWhenBroken.add(expectedProp);
        }
      }

      const faultOutcome = withSubjectScopes(faultScopes, () => explore(spec, maxStates, createInterner(), faultName, false, stopWhenBroken, false));
      for (const f of faultOutcome.failures) {
        if (isHardFailure(f)) {
          failures.push({ kind: f.kind, message: `Fault "${faultName}" failed: ${f.message}`, ...(f.trace !== undefined ? { trace: f.trace } : {}) });
        }
      }
      const broken: string[] = [];
      const faultViolations: Record<string, PropertyViolation<W>> = {};
      for (const [propName, viol] of faultOutcome.violations.entries()) faultViolations[propName] = viol;
      const actualBroken = Array.from(faultOutcome.violations.keys()).sort();
      const actualSummary = actualBroken.length > 0 ? actualBroken.join(', ') : 'none';
      for (const expectedProp of faultSpec.breaks) {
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
  };
  if (failures.length === 0) {
    return base.truncatedByBound > 0
      ? { ...explored, verdict: 'verified_within_bound', truncatedByBound: base.truncatedByBound, violations: [], failures: [] }
      : { ...explored, verdict: 'verified', truncatedByBound: 0, violations: [], failures: [] };
  }

  const violations = Array.from(base.violations.values());
  return {
    ...explored,
    verdict: !failures.some(isHardFailure) && violations.length > 0 ? 'counterexample' : 'invalid_model',
    truncatedByBound: base.truncatedByBound,
    violations,
    failures,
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
  interner: StructuralInterner,
  violated: Set<string>,
): void {
  if (spec.reachable === undefined || remaining.size === 0) return;

  let head = 0;
  while (head < queue.length && remaining.size > 0) {
    const { state: curr, key: currKey } = queue[head]!;
    head += 1;
    for (const name of remaining) {
      const reachSpec = spec.reachable[name]!;
      if (expectBool(reachSpec.goal(curr), `Reachable "${name}" goal()`)) {
        remaining.delete(name);
      }
    }
    if (remaining.size === 0) break;

    evaluateStateTransitions(spec, actions, curr, currKey, hooks, interner, (t) => {
      if (!seen.has(t.nextKey)) {
        if (seen.size >= maxStates) {
          throw new Error(`Reachable check exceeded maxStates (${maxStates})`);
        }
        seen.add(t.nextKey);
        queue.push({ state: t.nextState, key: t.nextKey });
      }
      return true;
    });
  }

  for (const name of remaining) {
    violated.add(name);
  }
}

export function replay<W>(m: Model<W>, trace: Trace<W>): ReplayResult<W> {
  const spec = m.spec;
  const maxStatesRes = resolveMaxStates(spec.maxStates);
  if ('error' in maxStatesRes) {
    return { status: 'error', finalState: trace.init, states: [], violated: [], error: maxStatesRes.error };
  }
  const maxStates = maxStatesRes.value;
  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  if (subjectErrors.length > 0) {
    return { status: 'error', finalState: trace.init, states: [], violated: [], error: subjectErrors[0]! };
  }

  const overridesByHandle = new Map<UsesHandle, Map<string, SwapFn>>();
  if (trace.fault !== undefined) {
    const faultSpec =
      typeof trace.fault === 'string' && Object.hasOwn(spec.faults, trace.fault)
        ? spec.faults[trace.fault]
        : undefined;
    if (faultSpec === undefined) {
      return { status: 'error', finalState: trace.init, states: [], violated: [], error: `Unknown fault "${String(trace.fault)}"` };
    }
    for (const swapKey of Object.keys(faultSpec.swap)) {
      const swapFn = faultSpec.swap[swapKey]!;
      const resolved = resolveSwapTarget(trace.fault, swapKey, subjectsMap);
      if ('error' in resolved) {
        return { status: 'error', finalState: trace.init, states: [], violated: [], error: resolved.error };
      }
      let map = overridesByHandle.get(resolved.handle);
      if (map === undefined) {
        map = new Map<string, SwapFn>();
        overridesByHandle.set(resolved.handle, map);
      }
      map.set(resolved.fnName, swapFn as SwapFn);
    }
  }

  const replayScopes = new Map<UsesHandle, HandleScope>();
  for (const handle of subjectsMap.values()) {
    replayScopes.set(handle, { called: null, overrides: overridesByHandle.get(handle) ?? null });
  }

  return withSubjectScopes(replayScopes, () => {
    const interner = createInterner();
    let current: W = trace.init;
    const states: W[] = [];
    const violated = new Set<string>();
    let currentStep: number | undefined = undefined;

    try {
      const { value: initState, key: initKey } = freezeAndKey(trace.init, 'trace.init', interner);
      current = initState;
      let currentKey = initKey;
      if (!spec.init.some((candidate) => validateAndKey(candidate, 'init', interner) === initKey)) {
        return { status: 'error', finalState: current, states, violated: [], error: 'trace.init does not match any model init state' };
      }
      if (spec.bound !== undefined && !expectBool(spec.bound(initState), 'bound()')) {
        return { status: 'error', finalState: current, states, violated: [], error: 'trace.init violates bound()' };
      }
      states.push(current);

      const invariantNames = Object.keys(spec.invariants);
      const stepNames = spec.steps !== undefined ? Object.keys(spec.steps) : [];
      const checkInvs = (state: W): void => {
        for (const invName of invariantNames) {
          if (!expectBool(spec.invariants[invName]!.holds(state), `Invariant "${invName}"`)) {
            violated.add(invName);
          }
        }
      };
      checkInvs(current);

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
          };
        }
        const actionMap = step.kind === 'action' ? spec.actions : spec.environment;
        const actionSpec =
          actionMap !== undefined && typeof step.action === 'string' && Object.hasOwn(actionMap, step.action)
            ? actionMap[step.action]
            : undefined;
        if (actionSpec === undefined) {
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: unknown ${step.kind} "${String(step.action)}"`, failedStep: i };
        }
        if (actionSpec.params === undefined && step.param !== undefined) {
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: unexpected param for parameterless ${step.kind} "${step.action}"`, failedStep: i };
        }
        const frozenParam = step.param !== undefined ? freezeAndKey(step.param, `trace.steps[${i}].param`, interner) : undefined;
        const param = frozenParam?.value;
        const paramKey = frozenParam?.key;
        if (actionSpec.params !== undefined) {
          if (step.param === undefined) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: missing required param for "${step.action}"`, failedStep: i };
          }
          const rawParams = actionSpec.params(current);
          if (!Array.isArray(rawParams)) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: Action "${step.action}" params() must return an array`, failedStep: i };
          }
          const validParams = freezeAndDeduplicateParams(rawParams, `trace.steps[${i}].params`, interner);
          if (!validParams.itemKeys.has(paramKey!)) {
            return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: param not in params() for "${step.action}"`, failedStep: i };
          }
        }
        if (actionSpec.when !== undefined && !expectBool(actionSpec.when(current, param), `Action "${step.action}" when()`)) {
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: ${step.kind} "${step.action}" is not enabled`, failedStep: i };
        }
        const { value: next, key: nextKey } = freezeAndKey(actionSpec.next(current, param), `trace.steps[${i}].next`, interner);
        if (spec.bound !== undefined && !expectBool(spec.bound(next), 'bound()')) {
          return { status: 'error', finalState: current, states, violated: Array.from(violated), error: `Step ${i}: next state violates bound()`, failedStep: i };
        }
        if (spec.steps !== undefined) {
          const stepInfo = makeStep(step.kind, step.action, actionSpec.params !== undefined, param);
          for (const stepName of stepNames) {
            if (!expectBool(spec.steps[stepName]!.holds(current, stepInfo, next), `Step invariant "${stepName}"`)) {
              violated.add(stepName);
            }
          }
        }
        current = next;
        currentKey = nextKey;
        states.push(current);
        checkInvs(current);
      }
      currentStep = undefined;

      const actions = listActions(spec);
      const replayHooks: EvalHooks = {
        doubleCheck: false,
        runGuard: (fn) => fn(),
        runBool: (fn, label) => expectBool(fn(), label),
        failDeterminism: (label) => {
          throw new Error(`${label} is non-deterministic`);
        },
        failSoundness: (message) => {
          throw new Error(message);
        },
      };

      try {
        const reachNames = spec.reachable !== undefined ? Object.keys(spec.reachable) : [];
        const hasReachable = reachNames.length > 0;
        const seen = hasReachable ? new Set<string>([currentKey]) : undefined;
        const queue: Array<{ readonly state: W; readonly key: string }> = [];
        let hitMaxStatesOnStart = false;
        const evalRes = evaluateStateTransitions(spec, actions, current, currentKey, replayHooks, interner, (t) => {
          if (seen !== undefined && !seen.has(t.nextKey)) {
            if (seen.size >= maxStates) {
              hitMaxStatesOnStart = true;
              return false;
            }
            seen.add(t.nextKey);
            queue.push({ state: t.nextState, key: t.nextKey });
          }
          return true;
        });
        if (evalRes.isDeadlock) violated.add('deadlock');
        if (hasReachable && seen !== undefined) {
          const remaining = new Set<string>(reachNames);
          for (const name of remaining) {
            const reachSpec = spec.reachable![name]!;
            if (expectBool(reachSpec.goal(current), `Reachable "${name}" goal()`)) {
              remaining.delete(name);
            }
          }
          if (remaining.size > 0) {
            if (hitMaxStatesOnStart) {
              throw new Error(`Reachable check exceeded maxStates (${maxStates})`);
            }
            checkReplayReachable(spec, maxStates, actions, remaining, seen, queue, replayHooks, interner, violated);
          }
        }
      } catch (err) {
        if (violated.size === 0) {
          return { status: 'error', finalState: current, states, violated: [], error: errorMessage(err) };
        }
      }

      if (violated.size === 0) {
        return { status: 'ok', finalState: current, states };
      }
      return { status: 'violated', finalState: current, states, violated: Array.from(violated) };
    } catch (err) {
      return {
        status: 'error',
        finalState: current,
        states,
        violated: Array.from(violated),
        error: errorMessage(err),
        ...(currentStep !== undefined ? { failedStep: currentStep } : {}),
      };
    }
  });
}
