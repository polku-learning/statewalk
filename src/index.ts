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
export type PropertyViolation<W = JsonValue> = { readonly property: string; readonly kind: 'invariant' | 'step' | 'reachable' | 'deadlock'; readonly claim: string; readonly trace: Trace<W> };
export type FailureKind = 'invariant' | 'step' | 'reachable' | 'deadlock' | 'soundness' | 'purity' | 'determinism' | 'vacuity' | 'fault' | 'limit';
export type CheckFailure = { readonly kind: FailureKind; readonly message: string; readonly property?: string; readonly trace?: Trace };
export type FaultReport<W = JsonValue> = { readonly broken: readonly string[]; readonly violations: Readonly<Record<string, PropertyViolation<W>>> };
type CheckResultBase<W> = { readonly states: number; readonly edges: number; readonly subjects: Readonly<Record<string, readonly string[]>>; readonly faults: Readonly<Record<string, FaultReport<W>>> };
export type CheckResult<W = JsonValue> =
  | (CheckResultBase<W> & { readonly verdict: 'verified'; readonly truncatedByBound: 0; readonly violations: readonly []; readonly failures: readonly [] })
  | (CheckResultBase<W> & { readonly verdict: 'verified_within_bound'; readonly truncatedByBound: number; readonly violations: readonly []; readonly failures: readonly [] })
  | (CheckResultBase<W> & { readonly verdict: 'counterexample'; readonly truncatedByBound: number; readonly violations: readonly PropertyViolation<W>[]; readonly failures: readonly CheckFailure[] })
  | (CheckResultBase<W> & { readonly verdict: 'invalid_model'; readonly truncatedByBound: number; readonly violations: readonly PropertyViolation<W>[]; readonly failures: readonly CheckFailure[] });
export type ReplayResult<W> =
  | { readonly status: 'ok'; readonly finalState: W }
  | { readonly status: 'violated'; readonly finalState: W; readonly violated: readonly string[] }
  | { readonly status: 'error'; readonly finalState: W; readonly violated: readonly string[]; readonly error: string };

type SwapFn = (...args: readonly unknown[]) => unknown;
type HandleScope = { readonly called: Set<string> | null; readonly overrides: ReadonlyMap<string, SwapFn> | null };
type UsesHandle = { readonly target: Record<string, unknown>; readonly pushScope: (s: HandleScope) => void; readonly popScope: () => void };
type ActionEntry<W> = { readonly name: string; readonly kind: 'action' | 'environment'; readonly key: string; readonly spec: ActionSpec<W> };
type GraphNode<W> = { readonly id: number; readonly state: W; readonly parentId: number | null; readonly viaStep: TraceStep | null; readonly inEdges: number[] };
type ActionStats = { fired: boolean; sawTrue: boolean; sawFalse: boolean; sawMultiParams: boolean };
type TerminalStats = { sawTrue: boolean; sawFalse: boolean };
type PathSegment = string | number;
type EvalHooks = {
  readonly doubleCheck: boolean;
  readonly runGuard: <T>(fn: () => T, label: string, extraStep?: TraceStep) => T;
  readonly runBool: (fn: () => unknown, label: string, extraStep?: TraceStep) => boolean;
  readonly failDeterminism: (label: string, extraStep?: TraceStep) => never;
  readonly failSoundness: (message: string) => never;
  readonly actionStats?: ReadonlyMap<string, ActionStats>;
  readonly terminalStats?: TerminalStats;
};

class NonDeterministicError extends Error {
  constructor(api: string) { super(`Non-deterministic API "${api}" is forbidden during model exploration`); }
}
class AbortExplore extends Error {
  readonly failure: CheckFailure;
  constructor(failure: CheckFailure) { super(failure.message); this.failure = failure; }
}

const DEFAULT_MAX_STATES = 100_000;
const usesHandles = new WeakMap<object, UsesHandle>();
const modelBrand = new WeakSet<object>();

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isHardFailure = (f: CheckFailure): boolean => f.kind === 'soundness' || f.kind === 'purity' || f.kind === 'determinism' || f.kind === 'limit';
const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((k) => b.has(k));
const formatPath = (segments: readonly PathSegment[]): string => segments.map((s, i) => (typeof s === 'number' ? `[${s}]` : i === 0 ? s : `.${s}`)).join('');
const expectBool = (value: unknown, label: string): boolean => { if (typeof value !== 'boolean') throw new Error(`${label} must return a boolean`); return value; };
const classifyError = (err: unknown): 'purity' | 'determinism' | 'soundness' =>
  err instanceof NonDeterministicError ? 'determinism'
    : err instanceof TypeError && /read only|not extensible|Cannot add property|Cannot assign|Cannot delete|Cannot define property/i.test(err.message) ? 'purity'
      : 'soundness';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateAndFreeze<T>(value: T, path: string, seen = new Set<object>()): T {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${path}: ${String(value)}`);
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`Circular reference at ${path}`);
    seen.add(value);
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) throw new Error(`Sparse array hole at ${path}[${i}]`);
      out[i] = validateAndFreeze(value[i], `${path}[${i}]`, seen);
    }
    seen.delete(value);
    return Object.freeze(out) as unknown as T;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new Error(`Circular reference at ${path}`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(`Symbol property not allowed at ${path}`);
    seen.add(value);
    const dst: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(dst, key, { value: validateAndFreeze(value[key], `${path}.${key}`, seen), enumerable: true, writable: false, configurable: false });
    }
    seen.delete(value);
    return Object.freeze(dst) as unknown as T;
  }
  throw new Error(`Non-JSON value at ${path}: ${Object.prototype.toString.call(value)}`);
}

function canonicalKey(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalKey(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalKey(obj[k])}`).join(',')}}`;
}

function collectLeafPaths(value: unknown, segments: readonly PathSegment[], out: Map<string, readonly PathSegment[]>): void {
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const key of Object.keys(value)) collectLeafPaths(value[key], [...segments, key], out);
    return;
  }
  if (Array.isArray(value) && value.length > 0 && value.some((item) => isPlainObject(item) || Array.isArray(item))) {
    for (let i = 0; i < value.length; i += 1) collectLeafPaths(value[i], [...segments, i], out);
    return;
  }
  if (segments.length > 0) {
    const key = JSON.stringify(segments);
    if (!out.has(key)) out.set(key, segments);
  }
}

function readPathKey(state: unknown, segments: readonly PathSegment[]): string {
  let cur: unknown = state;
  for (const seg of segments) {
    if (typeof seg === 'number' ? !Array.isArray(cur) || seg < 0 || seg >= cur.length : !isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) return '<absent>';
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return canonicalKey(cur);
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
  return faultName !== undefined ? { init: rootNode.state, steps: revSteps, fault: faultName } : { init: rootNode.state, steps: revSteps };
}

function listActions<W>(spec: ModelSpec<W>, reverse = false): ActionEntry<W>[] {
  const entries: ActionEntry<W>[] = [
    ...Object.keys(spec.actions).map((name) => ({ name, kind: 'action' as const, key: `action:${name}`, spec: spec.actions[name]! })),
    ...Object.keys(spec.environment ?? {}).map((name) => ({ name, kind: 'environment' as const, key: `environment:${name}`, spec: spec.environment![name]! })),
  ];
  return reverse ? entries.reverse() : entries;
}

function resolveSubjects(subjects: Readonly<Record<string, Record<string, unknown>>>) {
  const map = new Map<string, UsesHandle>();
  const errors: string[] = [];
  for (const name of Object.keys(subjects).sort()) {
    const proxy = subjects[name];
    const handle = typeof proxy === 'object' && proxy !== null ? usesHandles.get(proxy) : undefined;
    if (handle === undefined) errors.push(`Subject "${name}" must be wrapped with uses()`);
    else map.set(name, handle);
  }
  return { map, errors };
}

function buildFaultScopes(subjectsMap: ReadonlyMap<string, UsesHandle>, faultName?: string, faultSpec?: FaultSpec, baselineCalls?: ReadonlyMap<UsesHandle, ReadonlySet<string>>) {
  const overridesByHandle = new Map<UsesHandle, Map<string, SwapFn>>();
  const errors: string[] = [];
  if (faultName !== undefined && faultSpec !== undefined) {
    for (const swapKey of Object.keys(faultSpec.swap)) {
      const dotIdx = swapKey.indexOf('.');
      if (dotIdx <= 0 || dotIdx === swapKey.length - 1) { errors.push(`Fault "${faultName}" swap key "${swapKey}" must be qualified as "<subject>.<fn>"`); continue; }
      const subjectName = swapKey.slice(0, dotIdx);
      const fnName = swapKey.slice(dotIdx + 1);
      const handle = subjectsMap.get(subjectName);
      if (handle === undefined) { errors.push(`Fault "${faultName}" references unknown subject "${subjectName}"`); continue; }
      if (baselineCalls !== undefined) {
        if (!baselineCalls.get(handle)?.has(fnName)) { errors.push(`Fault "${faultName}" swap key "${swapKey}" was never called through uses()`); continue; }
      } else if (typeof handle.target[fnName] !== 'function') {
        errors.push(`Fault "${faultName}" swap key "${swapKey}" is not a function on subject "${subjectName}"`);
        continue;
      }
      const map = overridesByHandle.get(handle) ?? new Map<string, SwapFn>();
      overridesByHandle.set(handle, map);
      map.set(fnName, faultSpec.swap[swapKey]! as SwapFn);
    }
  }
  const scopes = new Map<UsesHandle, HandleScope>();
  for (const handle of subjectsMap.values()) scopes.set(handle, { called: null, overrides: overridesByHandle.get(handle) ?? null });
  return { scopes, errors };
}

function withDeterministicClockAndRng<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const OrigDate = globalThis.Date;
  const block = (api: string) => (): never => { throw new NonDeterministicError(api); };
  const GuardedDate: DateConstructor = new Proxy(OrigDate, {
    apply: (_t, _this, args: readonly unknown[]): string => { if (args.length === 0) throw new NonDeterministicError('Date()'); return Reflect.apply(OrigDate, undefined, args) as string; },
    construct: (target, args: readonly unknown[], newTarget): Date => { if (args.length === 0) throw new NonDeterministicError('new Date()'); return Reflect.construct(target, args, newTarget === GuardedDate ? target : newTarget) as Date; },
    get: (target, prop, receiver): unknown => (prop === 'now' ? block('Date.now()') : Reflect.get(target, prop, receiver)),
  });
  const restores: Array<() => void> = [];
  for (const [obj, key, rep, reqFn] of [
    [g, 'Date', GuardedDate, false], [OrigDate, 'now', block('Date.now()'), true], [Math, 'random', block('Math.random()'), true],
    [g['performance'], 'now', block('performance.now()'), true], [g['crypto'], 'randomUUID', block('crypto.randomUUID()'), true], [g['crypto'], 'getRandomValues', block('crypto.getRandomValues()'), true],
  ] as const) {
    if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) continue;
    const rec = obj as Record<string, unknown>;
    if (reqFn && typeof rec[key] !== 'function') continue;
    const desc = Object.getOwnPropertyDescriptor(rec, key);
    if (desc !== undefined && !desc.configurable && !desc.writable) continue;
    try {
      if (desc !== undefined && !desc.writable && desc.configurable) {
        Object.defineProperty(rec, key, { value: rep, configurable: true, writable: true, ...(desc.enumerable !== undefined ? { enumerable: desc.enumerable } : {}) });
        restores.push(() => Object.defineProperty(rec, key, desc));
      } else {
        const prev = rec[key];
        rec[key] = rep;
        restores.push(() => { rec[key] = prev; });
      }
    } catch { continue; }
  }
  try { return fn(); }
  finally { for (let i = restores.length - 1; i >= 0; i -= 1) restores[i]!(); }
}

function withSubjectScopes<T>(scopes: ReadonlyMap<UsesHandle, HandleScope>, fn: () => T): T {
  const pushed: UsesHandle[] = [];
  try {
    for (const [handle, scope] of scopes.entries()) { handle.pushScope(scope); pushed.push(handle); }
    return withDeterministicClockAndRng(fn);
  } finally {
    for (let i = pushed.length - 1; i >= 0; i -= 1) pushed[i]!.popScope();
  }
}

function checkPropGroup<P extends { readonly claim: string }>(group: Readonly<Record<string, P>> | undefined, labelPrefix: string, evalProp: (prop: P) => unknown, runBool: (fn: () => unknown, label: string, name: string) => boolean, onFail: (name: string, claim: string) => void): void {
  if (group === undefined) return;
  for (const name of Object.keys(group)) {
    const prop = group[name]!;
    if (!runBool(() => evalProp(prop), `${labelPrefix} "${name}"`, name)) onFail(name, prop.claim);
  }
}

function evalParams<W>(actionSpec: ActionSpec<W>, name: string, state: W, hooks: EvalHooks, pathPrefix: string): readonly unknown[] {
  const label = `Action "${name}" params()`;
  const runOnce = (): readonly unknown[] => {
    const raw = hooks.runGuard(() => actionSpec.params!(state), label);
    if (!Array.isArray(raw)) hooks.failSoundness(`${label} must return an array`);
    return hooks.runGuard(() => validateAndFreeze(raw, `${pathPrefix}.params`), label);
  };
  const fp1 = runOnce();
  if (hooks.doubleCheck && canonicalKey(fp1) !== canonicalKey(runOnce())) hooks.failDeterminism(label);
  const unique: unknown[] = [];
  const seen = new Set<string>();
  for (const item of fp1) {
    const key = canonicalKey(item);
    if (!seen.has(key)) { seen.add(key); unique.push(item); }
  }
  return unique;
}

function evalStep<W>(spec: ModelSpec<W>, actionSpec: ActionSpec<W>, name: string, state: W, param: unknown, stepInfo: TraceStep, hooks: EvalHooks, pathPrefix: string) {
  if (actionSpec.when !== undefined && !hooks.runBool(() => actionSpec.when!(state, param), `Action "${name}" when()`)) return { status: 'disabled' as const };
  const nextLabel = `Action "${name}" next()`;
  const runNext = (): W => {
    const raw = hooks.runGuard(() => actionSpec.next(state, param), nextLabel, stepInfo);
    return hooks.runGuard(() => validateAndFreeze(raw, `${pathPrefix}.next`), nextLabel, stepInfo);
  };
  const fn1 = runNext();
  const nextKey = canonicalKey(fn1);
  if (hooks.doubleCheck && nextKey !== canonicalKey(runNext())) hooks.failDeterminism(nextLabel, stepInfo);
  if (spec.bound !== undefined && !hooks.runBool(() => spec.bound!(fn1), 'bound()', stepInfo)) return { status: 'out_of_bound' as const };
  return { status: 'ok' as const, nextState: fn1, nextKey };
}

function evaluateStateTransitions<W>(spec: ModelSpec<W>, actions: readonly ActionEntry<W>[], state: W, currKey: string, hooks: EvalHooks) {
  const transitions: Array<{ readonly stepInfo: TraceStep; readonly nextState: W; readonly nextKey: string; readonly isSelfLoop: boolean }> = [];
  let hasNonSelfOut = false;
  let truncatedByBound = false;
  for (const entry of actions) {
    const stats = hooks.actionStats?.get(entry.key);
    const hasParams = entry.spec.params !== undefined;
    const paramList = hasParams ? evalParams(entry.spec, entry.name, state, hooks, entry.name) : [undefined];
    if (hasParams && stats !== undefined && paramList.length >= 2) stats.sawMultiParams = true;
    for (const param of paramList) {
      const stepInfo: TraceStep = hasParams ? { action: entry.name, kind: entry.kind, param: param as JsonValue } : { action: entry.name, kind: entry.kind };
      const res = evalStep(spec, entry.spec, entry.name, state, param, stepInfo, hooks, entry.name);
      if (res.status === 'disabled') { if (stats !== undefined) stats.sawFalse = true; continue; }
      if (entry.spec.when !== undefined && stats !== undefined) stats.sawTrue = true;
      if (res.status === 'out_of_bound') { truncatedByBound = true; continue; }
      const isSelfLoop = res.nextKey === currKey;
      if (!isSelfLoop) { hasNonSelfOut = true; if (stats !== undefined) stats.fired = true; }
      transitions.push({ stepInfo, nextState: res.nextState, nextKey: res.nextKey, isSelfLoop });
    }
  }
  const isTerminal = spec.terminal !== undefined ? hooks.runBool(() => spec.terminal!(state), 'terminal()') : false;
  if (spec.terminal !== undefined && hooks.terminalStats !== undefined) {
    if (isTerminal) hooks.terminalStats.sawTrue = true;
    else hooks.terminalStats.sawFalse = true;
  }
  return { transitions, hasNonSelfOut, truncatedByBound, isTerminal, isDeadlock: !hasNonSelfOut && !truncatedByBound && !isTerminal };
}

function bfs<T>(seeds: readonly T[], visit: (item: T, enqueue: (next: T) => void) => boolean | void): void {
  const queue: T[] = [...seeds];
  for (let head = 0; head < queue.length; head += 1) {
    if (visit(queue[head]!, (next) => queue.push(next)) === false) return;
  }
}

function checkReachable<W>(
  spec: ModelSpec<W>,
  mode: { readonly kind: 'graph'; readonly nodes: readonly GraphNode<W>[]; readonly runGoal: (fn: () => unknown, label: string, nodeId: number, name: string) => boolean; readonly onFail: (name: string, claim: string, nodeId: number) => void } | { readonly kind: 'forward'; readonly actions: readonly ActionEntry<W>[]; readonly start: W; readonly hooks: EvalHooks; readonly violated: Set<string> },
): void {
  const reachNames = Object.keys(spec.reachable ?? {});
  if (reachNames.length === 0) return;
  if (mode.kind === 'graph') {
    for (const name of reachNames) {
      const reachSpec = spec.reachable![name]!;
      const canReach = new Uint8Array(mode.nodes.length);
      const seeds: number[] = [];
      for (let i = 0; i < mode.nodes.length; i += 1) {
        if (mode.runGoal(() => reachSpec.goal(mode.nodes[i]!.state), `Reachable "${name}" goal()`, i, name)) { canReach[i] = 1; seeds.push(i); }
      }
      if (seeds.length === 0) { mode.onFail(name, reachSpec.claim, 0); continue; }
      bfs(seeds, (curr, enqueue) => { for (const prev of mode.nodes[curr]!.inEdges) if (canReach[prev] === 0) { canReach[prev] = 1; enqueue(prev); } });
      const bad = canReach.indexOf(0);
      if (bad !== -1) mode.onFail(name, reachSpec.claim, bad);
    }
    return;
  }
  const remaining = new Set<string>(reachNames);
  const maxStates = spec.maxStates ?? DEFAULT_MAX_STATES;
  const seen = new Set<string>([canonicalKey(mode.start)]);
  bfs([mode.start], (curr, enqueue) => {
    for (const name of Array.from(remaining)) if (expectBool(spec.reachable![name]!.goal(curr), `Reachable "${name}" goal()`)) remaining.delete(name);
    if (remaining.size === 0) return false;
    for (const t of evaluateStateTransitions(spec, mode.actions, curr, canonicalKey(curr), mode.hooks).transitions) {
      if (!seen.has(t.nextKey)) {
        if (seen.size >= maxStates) throw new Error(`Reachable check exceeded maxStates (${maxStates})`);
        seen.add(t.nextKey);
        enqueue(t.nextState);
      }
    }
    return true;
  });
  for (const name of remaining) mode.violated.add(name);
}

function explore<W>(spec: ModelSpec<W>, faultName?: string, reverseActions = false) {
  const maxStates = spec.maxStates ?? DEFAULT_MAX_STATES;
  const actions = listActions(spec, reverseActions);
  const violations = new Map<string, PropertyViolation<W>>();
  const failures: CheckFailure[] = [];
  const actionStats = new Map<string, ActionStats>(actions.map((a) => [a.key, { fired: false, sawTrue: false, sawFalse: false, sawMultiParams: false }]));
  const terminalStats: TerminalStats = { sawTrue: false, sawFalse: false };
  const initPaths = new Map<string, readonly PathSegment[]>();
  const fieldValues = new Map<string, Set<string>>();
  const nodes: GraphNode<W>[] = [];
  const keyToId = new Map<string, number>();
  let totalEdges = 0;
  let truncatedByBound = 0;

  const fail = (kind: FailureKind, message: string, nodeId?: number, extraStep?: TraceStep, property?: string): never => {
    throw new AbortExplore({ kind, message, ...(property !== undefined ? { property } : {}), ...(nodeId !== undefined ? { trace: buildTrace(nodes, nodeId, extraStep, faultName) as Trace } : {}) });
  };
  const recordViol = (property: string, kind: PropertyViolation<W>['kind'], claim: string, nodeId: number, extraStep?: TraceStep): void => {
    if (violations.has(property)) return;
    const trace = buildTrace(nodes, nodeId, extraStep, faultName);
    violations.set(property, { property, kind, claim, trace });
    failures.push({ kind, property, message: `${kind} "${property}" violated: ${claim}`, trace: trace as Trace });
  };
  const runGuard = <T>(fn: () => T, label: string, nodeId?: number, extraStep?: TraceStep, property?: string): T => {
    try { return fn(); } catch (err) { if (err instanceof AbortExplore) throw err; return fail(classifyError(err), `${label} threw: ${errorMessage(err)}`, nodeId, extraStep, property); }
  };
  const runDetBool = (fn: () => unknown, label: string, nodeId?: number, extraStep?: TraceStep, property?: string): boolean => {
    const once = (): boolean => { const val = runGuard(fn, label, nodeId, extraStep, property); return typeof val === 'boolean' ? val : fail('soundness', `${label} must return a boolean`, nodeId, extraStep, property); };
    const b1 = once();
    return b1 === once() ? b1 : fail('determinism', `${label} is non-deterministic`, nodeId, extraStep, property);
  };
  const visitNode = (state: W, key: string, parentId: number | null, viaStep: TraceStep | null): number => {
    const id = nodes.length;
    nodes.push({ id, state, parentId, viaStep, inEdges: [] });
    keyToId.set(key, id);
    for (const [pathKey, segments] of initPaths.entries()) fieldValues.get(pathKey)!.add(readPathKey(state, segments));
    checkPropGroup(spec.invariants, 'Invariant', (inv) => inv.holds(state), (fn, lbl, prop) => runDetBool(fn, lbl, id, undefined, prop), (prop, claim) => recordViol(prop, 'invariant', claim, id));
    return id;
  };

  try {
    if (spec.init.length === 0) fail('soundness', 'Model init must contain at least one state');
    const frozenInits: W[] = [];
    for (let i = 0; i < spec.init.length; i += 1) {
      let frozenInit: W;
      try { frozenInit = validateAndFreeze(spec.init[i]!, `init[${i}]`); }
      catch (err) { fail('soundness', `Invalid init state: ${errorMessage(err)}`); }
      if (spec.bound !== undefined && !runDetBool(() => spec.bound!(frozenInit!), 'bound()')) fail('soundness', `init[${i}] violates bound()`);
      collectLeafPaths(frozenInit!, [], initPaths);
      frozenInits.push(frozenInit!);
    }
    for (const pathKey of initPaths.keys()) fieldValues.set(pathKey, new Set<string>());
    for (const frozenInit of frozenInits) {
      const key = canonicalKey(frozenInit);
      if (!keyToId.has(key)) visitNode(frozenInit, key, null, null);
    }
    for (let head = 0; head < nodes.length; head += 1) {
      const u = nodes[head]!;
      const evalRes = evaluateStateTransitions(spec, actions, u.state, canonicalKey(u.state), {
        doubleCheck: true, actionStats, terminalStats,
        runGuard: (fn, label, extraStep) => runGuard(fn, label, u.id, extraStep),
        runBool: (fn, label, extraStep) => runDetBool(fn, label, u.id, extraStep),
        failDeterminism: (label, extraStep) => fail('determinism', `${label} is non-deterministic`, u.id, extraStep),
        failSoundness: (message) => fail('soundness', message, u.id),
      });
      if (evalRes.truncatedByBound) truncatedByBound += 1;
      for (const t of evalRes.transitions) {
        checkPropGroup(spec.steps, 'Step invariant', (inv) => inv.holds(u.state, t.stepInfo, t.nextState), (fn, lbl, prop) => runDetBool(fn, lbl, u.id, t.stepInfo, prop), (prop, claim) => recordViol(prop, 'step', claim, u.id, t.stepInfo));
        let targetId = keyToId.get(t.nextKey);
        if (targetId === undefined) {
          if (nodes.length >= maxStates) fail('limit', `State space exceeded maxStates (${maxStates})`);
          targetId = visitNode(t.nextState, t.nextKey, u.id, t.stepInfo);
        }
        if (!t.isSelfLoop) nodes[targetId]!.inEdges.push(u.id);
        totalEdges += 1;
      }
      if (spec.terminal !== undefined && evalRes.isTerminal && evalRes.hasNonSelfOut && faultName === undefined) fail('soundness', 'Terminal state has outgoing non-self-loop transitions', u.id);
      if (evalRes.isDeadlock) recordViol('deadlock', 'deadlock', 'No non-terminal deadlock state', u.id);
    }
    checkReachable(spec, { kind: 'graph', nodes, runGoal: (fn, label, nodeId, prop) => runDetBool(fn, label, nodeId, undefined, prop), onFail: (prop, claim, nodeId) => recordViol(prop, 'reachable', claim, nodeId) });
  } catch (err) {
    if (err instanceof AbortExplore) failures.push(err.failure);
    else throw err;
  }
  return { states: nodes.length, edges: totalEdges, truncatedByBound, stateKeys: new Set(keyToId.keys()), violations, failures, actionStats, terminalStats, initPaths, fieldValues };
}

function buildCheckResult<W>(base: CheckResultBase<W>, truncatedByBound: number, violations: readonly PropertyViolation<W>[], failures: readonly CheckFailure[]): CheckResult<W> {
  if (failures.length === 0) {
    return truncatedByBound > 0
      ? { ...base, verdict: 'verified_within_bound', truncatedByBound, violations: [], failures: [] }
      : { ...base, verdict: 'verified', truncatedByBound: 0, violations: [], failures: [] };
  }
  return !failures.some(isHardFailure) && violations.length > 0
    ? { ...base, verdict: 'counterexample', truncatedByBound, violations, failures }
    : { ...base, verdict: 'invalid_model', truncatedByBound, violations, failures };
}

export function uses<T extends Record<string, unknown>>(prodModule: T): T {
  if (typeof prodModule !== 'object' || prodModule === null || Object.getPrototypeOf(prodModule) !== null || (prodModule as Record<PropertyKey, unknown>)[Symbol.toStringTag] !== 'Module') {
    throw new TypeError('uses() expects an ES module namespace object (import * as mod from "...")');
  }
  const scopes: HandleScope[] = [];
  const proxy = new Proxy<Record<string, unknown>>({}, {
    get(_target, prop): unknown {
      const value: unknown = Reflect.get(prodModule, prop, prodModule);
      if (typeof prop === 'string' && typeof value === 'function') {
        return (...args: readonly unknown[]): unknown => {
          const active = scopes[scopes.length - 1];
          active?.called?.add(prop);
          return Reflect.apply(active?.overrides?.get(prop) ?? value, prodModule, args);
        };
      }
      return value;
    },
    has: (_target, prop): boolean => Reflect.has(prodModule, prop),
  });
  usesHandles.set(proxy, { target: prodModule, pushScope: (s) => { scopes.push(s); }, popScope: () => { scopes.pop(); } });
  return proxy as unknown as T;
}

export function model<W>(spec: ModelSpec<W>): Model<W> { const m = Object.freeze({ spec }); modelBrand.add(m); return m; }
export function isModel(value: unknown): value is Model<unknown> { return typeof value === 'object' && value !== null && modelBrand.has(value); }

export function check<W>(m: Model<W>): CheckResult<W> {
  const spec = m.spec;
  const failures: CheckFailure[] = [];
  const declaredProps = new Set<string>();
  const addFail = (kind: FailureKind, message: string, extra?: { readonly property?: string; readonly trace?: Trace }): void => { failures.push({ kind, message, ...extra }); };
  if (Object.keys(spec.actions).length === 0) addFail('soundness', 'Model must declare at least one action');
  for (const group of [spec.invariants, spec.steps, spec.reachable]) {
    for (const name of Object.keys(group ?? {})) {
      if (name === 'deadlock') addFail('soundness', 'Property name "deadlock" is reserved');
      if (declaredProps.has(name)) addFail('soundness', `Duplicate property name "${name}"`);
      declaredProps.add(name);
    }
  }
  if (declaredProps.size === 0) addFail('soundness', 'Model must declare at least one property (invariants, steps, or reachable)');
  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  for (const message of subjectErrors) addFail('soundness', message);
  if (Object.keys(spec.subjects).length === 0) addFail('soundness', 'Model must bind at least one uses() subject');
  if (failures.length > 0) return buildCheckResult({ states: 0, edges: 0, subjects: {}, faults: {} }, 0, [], failures);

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
  const base = withSubjectScopes(baselineScopes, () => explore(spec, undefined, false));
  failures.push(...base.failures);

  const subjectCallsSummary: Record<string, readonly string[]> = {};
  for (const [subjectName, handle] of subjectsMap.entries()) {
    const called = Array.from(baselineCalls.get(handle) ?? []).sort();
    subjectCallsSummary[subjectName] = called;
    if (called.length === 0) addFail('vacuity', `Subject "${subjectName}" (uses() module) had 0 invoked functions during exploration`);
  }
  if (!base.failures.some(isHardFailure)) {
    const rev = withSubjectScopes(emptyScopes, () => explore(spec, undefined, true));
    const revHard = rev.failures.filter(isHardFailure);
    if (revHard.length > 0) failures.push(...revHard);
    else if (
      base.states !== rev.states || base.edges !== rev.edges || base.truncatedByBound !== rev.truncatedByBound ||
      !sameStringSet(base.stateKeys, rev.stateKeys) || !sameStringSet(new Set(base.violations.keys()), new Set(rev.violations.keys()))
    ) addFail('determinism', 'Model exploration depends on action evaluation order');
  }

  const faultReports: Record<string, FaultReport<W>> = {};
  if (!failures.some(isHardFailure)) {
    for (const entry of listActions(spec)) {
      const stats = base.actionStats.get(entry.key)!;
      if (!stats.fired) addFail('vacuity', `${entry.kind} "${entry.name}" never fired in any reachable state`);
      if (entry.spec.when !== undefined && !stats.sawTrue) addFail('vacuity', `${entry.kind} "${entry.name}" when() was never true`);
      if (entry.spec.when !== undefined && !stats.sawFalse) addFail('vacuity', `${entry.kind} "${entry.name}" when() was never false`);
      if (entry.spec.params !== undefined && !stats.sawMultiParams) addFail('vacuity', `${entry.kind} "${entry.name}" params() never returned >= 2 distinct values`);
    }
    if (spec.terminal !== undefined && !base.terminalStats.sawTrue) addFail('vacuity', 'terminal() was never true in any reachable state');
    if (spec.terminal !== undefined && !base.terminalStats.sawFalse) addFail('vacuity', 'terminal() was never false in any reachable state');
    for (const [pathKey, segments] of base.initPaths.entries()) {
      if (base.fieldValues.get(pathKey)!.size < 2) addFail('vacuity', `State field "${formatPath(segments)}" never changes value across reachable states`);
    }
    const brokenByAnyFault = new Set<string>();
    for (const faultName of Object.keys(spec.faults)) {
      const faultSpec = spec.faults[faultName]!;
      faultReports[faultName] = { broken: [], violations: {} };
      if (Object.keys(faultSpec.swap).length === 0 || faultSpec.breaks.length === 0) { addFail('fault', `Fault "${faultName}" must specify non-empty swap and breaks`); continue; }
      const { scopes: faultScopes, errors: swapErrors } = buildFaultScopes(subjectsMap, faultName, faultSpec, baselineCalls);
      if (swapErrors.length > 0) { for (const message of swapErrors) addFail('fault', message); continue; }
      const faultOutcome = withSubjectScopes(faultScopes, () => explore(spec, faultName, false));
      for (const f of faultOutcome.failures) {
        if (isHardFailure(f)) addFail(f.kind, `Fault "${faultName}" failed: ${f.message}`, f.trace !== undefined ? { trace: f.trace } : undefined);
      }
      const broken: string[] = [];
      for (const expectedProp of faultSpec.breaks) {
        if (!declaredProps.has(expectedProp) && expectedProp !== 'deadlock') addFail('fault', `Fault "${faultName}" references unknown property "${expectedProp}" in breaks`);
        else if (faultOutcome.violations.has(expectedProp)) { broken.push(expectedProp); brokenByAnyFault.add(expectedProp); }
        else addFail('fault', `Fault "${faultName}" did not break expected property "${expectedProp}"`, { property: expectedProp });
      }
      faultReports[faultName] = { broken: broken.sort(), violations: Object.fromEntries(faultOutcome.violations) };
    }
    for (const propName of declaredProps) if (!brokenByAnyFault.has(propName)) addFail('vacuity', `Property "${propName}" is not broken by any declared fault`, { property: propName });
  }
  return buildCheckResult({ states: base.states, edges: base.edges, subjects: subjectCallsSummary, faults: faultReports }, base.truncatedByBound, Array.from(base.violations.values()), failures);
}

export function replay<W>(m: Model<W>, trace: Trace<W>): ReplayResult<W> {
  const spec = m.spec;
  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  if (subjectErrors.length > 0) return { status: 'error', finalState: trace.init, violated: [], error: subjectErrors[0]! };
  const faultSpec = trace.fault !== undefined ? spec.faults[trace.fault] : undefined;
  if (trace.fault !== undefined && faultSpec === undefined) return { status: 'error', finalState: trace.init, violated: [], error: `Unknown fault "${trace.fault}"` };
  const { scopes: replayScopes, errors: swapErrors } = buildFaultScopes(subjectsMap, trace.fault, faultSpec);
  if (swapErrors.length > 0) return { status: 'error', finalState: trace.init, violated: [], error: swapErrors[0]! };

  return withSubjectScopes(replayScopes, () => {
    let current: W = trace.init;
    const violated = new Set<string>();
    const errRes = (error: string): ReplayResult<W> => ({ status: 'error', finalState: current, violated: Array.from(violated), error });
    const runBool = (fn: () => unknown, label: string): boolean => expectBool(fn(), label);
    const replayHooks: EvalHooks = { doubleCheck: false, runGuard: (fn) => fn(), runBool, failDeterminism: (l) => { throw new Error(`${l} is non-deterministic`); }, failSoundness: (msg) => { throw new Error(msg); } };
    try {
      const initState = validateAndFreeze(trace.init, 'trace.init');
      current = initState;
      const initKey = canonicalKey(initState);
      if (!spec.init.some((c) => canonicalKey(validateAndFreeze(c, 'init')) === initKey)) return errRes('trace.init does not match any model init state');
      if (spec.bound !== undefined && !expectBool(spec.bound(initState), 'bound()')) return errRes('trace.init violates bound()');
      checkPropGroup(spec.invariants, 'Invariant', (inv) => inv.holds(current), runBool, (name) => violated.add(name));
      for (let i = 0; i < trace.steps.length; i += 1) {
        const step = trace.steps[i]!;
        const actionSpec = (step.kind === 'action' ? spec.actions : spec.environment)?.[step.action];
        if (actionSpec === undefined) return errRes(`Step ${i}: unknown ${step.kind} "${step.action}"`);
        if (actionSpec.params === undefined && step.param !== undefined) return errRes(`Step ${i}: unexpected param for parameterless ${step.kind} "${step.action}"`);
        const param = step.param !== undefined ? validateAndFreeze(step.param, `trace.steps[${i}].param`) : undefined;
        if (actionSpec.params !== undefined) {
          if (step.param === undefined) return errRes(`Step ${i}: missing required param for "${step.action}"`);
          const validParams = evalParams(actionSpec, step.action, current, replayHooks, `trace.steps[${i}]`);
          if (!validParams.some((p) => canonicalKey(p) === canonicalKey(param))) return errRes(`Step ${i}: param not in params() for "${step.action}"`);
        }
        const res = evalStep(spec, actionSpec, step.action, current, param, step, replayHooks, `trace.steps[${i}]`);
        if (res.status === 'disabled') return errRes(`Step ${i}: ${step.kind} "${step.action}" is not enabled`);
        if (res.status === 'out_of_bound') return errRes(`Step ${i}: next state violates bound()`);
        checkPropGroup(spec.steps, 'Step invariant', (inv) => inv.holds(current, step, res.nextState), runBool, (name) => violated.add(name));
        current = res.nextState;
        checkPropGroup(spec.invariants, 'Invariant', (inv) => inv.holds(current), runBool, (name) => violated.add(name));
      }
      const actions = listActions(spec);
      try {
        if (evaluateStateTransitions(spec, actions, current, canonicalKey(current), replayHooks).isDeadlock) violated.add('deadlock');
        checkReachable(spec, { kind: 'forward', actions, start: current, hooks: replayHooks, violated });
      } catch (err) {
        if (violated.size === 0) return errRes(errorMessage(err));
      }
      return violated.size === 0 ? { status: 'ok', finalState: current } : { status: 'violated', finalState: current, violated: Array.from(violated) };
    } catch (err) {
      return errRes(errorMessage(err));
    }
  });
}
