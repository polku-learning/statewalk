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
export type CheckResult<W = JsonValue> = {
  readonly ok: boolean;
  readonly states: number;
  readonly edges: number;
  readonly truncatedByBound: number;
  readonly subjects: Readonly<Record<string, readonly string[]>>;
  readonly violations: readonly PropertyViolation<W>[];
  readonly failures: readonly CheckFailure[];
  readonly faults: Readonly<Record<string, FaultReport<W>>>;
};
export type ReplayResult<W> = { readonly ok: boolean; readonly finalState: W; readonly violated: readonly string[]; readonly error?: string };

type UsesHandle = { readonly target: Record<string, unknown>; readonly overrides: Map<string, (...args: readonly unknown[]) => unknown> };
type ActionEntry<W> = { readonly name: string; readonly kind: 'action' | 'environment'; readonly key: string; readonly spec: ActionSpec<W> };
type GraphNode<W> = {
  readonly id: number;
  readonly state: W;
  readonly parentId: number | null;
  readonly viaStep: TraceStep | null;
  truncatedByBound: boolean;
  readonly outEdges: number[];
  readonly inEdges: number[];
};
type ActionStats = { fired: boolean; sawTrue: boolean; sawFalse: boolean; sawMultiParams: boolean };
type TerminalStats = { sawTrue: boolean; sawFalse: boolean };
type ExploreOutcome<W> = {
  readonly states: number;
  readonly edges: number;
  readonly truncatedByBound: number;
  readonly violations: Map<string, PropertyViolation<W>>;
  readonly failures: CheckFailure[];
  readonly actionStats: Map<string, ActionStats>;
  readonly terminalStats: TerminalStats;
  readonly initPaths: Map<string, readonly string[]>;
  readonly fieldValues: Map<string, Set<string>>;
};

class AbortExplore extends Error {
  readonly failure: CheckFailure;
  constructor(failure: CheckFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

const DEFAULT_MAX_STATES = 100_000;
const usesHandles = new WeakMap<object, UsesHandle>();
let activeCallLog: Map<UsesHandle, Set<string>> | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateJson(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${path}: ${String(value)}`);
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`Circular reference at ${path}`);
    seen.add(value);
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) throw new Error(`Sparse array hole at ${path}[${i}]`);
      validateJson(value[i], `${path}[${i}]`, seen);
    }
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new Error(`Circular reference at ${path}`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(`Symbol property not allowed at ${path}`);
    seen.add(value);
    for (const key of Object.keys(value)) validateJson(value[key], `${path}.${key}`, seen);
    seen.delete(value);
    return;
  }
  throw new Error(`Non-JSON value at ${path}: ${Object.prototype.toString.call(value)}`);
}

function deepCloneAndFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map((item) => deepCloneAndFreeze(item))) as unknown as T;
  const src = value as Record<string, unknown>;
  const dst: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    Object.defineProperty(dst, key, {
      value: deepCloneAndFreeze(src[key]),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(dst) as unknown as T;
}

function validateAndFreeze<T>(value: T, label: string): T {
  validateJson(value, label, new Set<object>());
  return deepCloneAndFreeze(value);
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

function collectLeafPaths(value: unknown, segments: readonly string[], out: Map<string, readonly string[]>): void {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0) {
      for (const key of keys) {
        collectLeafPaths(value[key], [...segments, key], out);
      }
      return;
    }
  }
  if (segments.length > 0) {
    const label = segments.join('.');
    if (!out.has(label)) out.set(label, segments);
  }
}

function readPathKey(state: unknown, segments: readonly string[]): string {
  let cursor: unknown = state;
  for (const seg of segments) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, seg)) return '<absent>';
    cursor = cursor[seg];
  }
  return canonicalKey(cursor);
}

function deduplicateParams(params: readonly unknown[]): readonly unknown[] {
  const unique: unknown[] = [];
  const seen = new Set<string>();
  for (const item of params) {
    const key = canonicalKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(item);
    }
  }
  return unique;
}

function withDeterministicGlobals<T>(fn: () => T): T {
  const origDateNow = Date.now;
  const origMathRandom = Math.random;
  const perf = (globalThis as { readonly performance?: { now?: () => number } }).performance;
  const hasPerfNow = perf !== undefined && typeof perf.now === 'function';
  const origPerfNowDesc = hasPerfNow ? Object.getOwnPropertyDescriptor(perf, 'now') : undefined;
  let perfPatched = false;

  Date.now = (): number => {
    throw new Error('Non-deterministic call to Date.now() is forbidden during model exploration');
  };
  Math.random = (): number => {
    throw new Error('Non-deterministic call to Math.random() is forbidden during model exploration');
  };
  if (hasPerfNow) {
    try {
      Object.defineProperty(perf, 'now', {
        value: (): number => {
          throw new Error('Non-deterministic call to performance.now() is forbidden during model exploration');
        },
        configurable: true,
        writable: true,
      });
      perfPatched = true;
    } catch {
      perfPatched = false;
    }
  }

  try {
    return fn();
  } finally {
    Date.now = origDateNow;
    Math.random = origMathRandom;
    if (perfPatched && perf !== undefined) {
      if (origPerfNowDesc !== undefined) {
        Object.defineProperty(perf, 'now', origPerfNowDesc);
      } else {
        delete (perf as { now?: unknown }).now;
      }
    }
  }
}

function classifyError(err: unknown): 'purity' | 'soundness' {
  if (err instanceof TypeError && /read only|not extensible|Cannot add property|Cannot assign|Cannot delete|Cannot define property/i.test(err.message)) {
    return 'purity';
  }
  return 'soundness';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function makeStep(kind: 'action' | 'environment', action: string, hasParam: boolean, param: unknown): TraceStep {
  return hasParam ? { action, kind, param: param as JsonValue } : { action, kind };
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

function listActions<W>(spec: ModelSpec<W>): ActionEntry<W>[] {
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
  return entries;
}

function recordViolation<W>(violations: Map<string, PropertyViolation<W>>, failures: CheckFailure[], v: PropertyViolation<W>): void {
  if (violations.has(v.property)) return;
  violations.set(v.property, v);
  failures.push({ kind: v.kind, property: v.property, message: `${v.kind} "${v.property}" violated: ${v.claim}`, trace: v.trace as Trace });
}

function isHardFailure(f: CheckFailure): boolean {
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
  if (dotIdx !== -1) {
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

  const matched: Array<{ readonly subjectName: string; readonly handle: UsesHandle }> = [];
  for (const [subjectName, handle] of subjectsMap.entries()) {
    const ok = baselineCalls !== undefined
      ? (baselineCalls.get(handle)?.has(swapKey) ?? false)
      : typeof handle.target[swapKey] === 'function';
    if (ok) matched.push({ subjectName, handle });
  }
  if (matched.length === 0) {
    return {
      error: baselineCalls !== undefined
        ? `Fault "${faultName}" swap key "${swapKey}" was never called through uses()`
        : `Fault "${faultName}" swap key "${swapKey}" was not found on any bound subject`,
    };
  }
  if (matched.length > 1) {
    const names = matched.map((m) => m.subjectName).sort().join(', ');
    return { error: `Fault "${faultName}" swap key "${swapKey}" is ambiguous across subjects (${names}); qualify as "<subject>.${swapKey}"` };
  }
  return { handle: matched[0]!.handle, fnName: swapKey };
}

function explore<W>(spec: ModelSpec<W>, faultName?: string): ExploreOutcome<W> {
  return withDeterministicGlobals(() => exploreInner(spec, faultName));
}

function exploreInner<W>(spec: ModelSpec<W>, faultName?: string): ExploreOutcome<W> {
  const maxStates = spec.maxStates ?? DEFAULT_MAX_STATES;
  const actions = listActions(spec);
  const violations = new Map<string, PropertyViolation<W>>();
  const failures: CheckFailure[] = [];
  const actionStats = new Map<string, ActionStats>();
  const terminalStats: TerminalStats = { sawTrue: false, sawFalse: false };
  const initPaths = new Map<string, readonly string[]>();
  const fieldValues = new Map<string, Set<string>>();
  const nodes: GraphNode<W>[] = [];
  const keyToId = new Map<string, number>();
  let totalEdges = 0;

  for (const a of actions) actionStats.set(a.key, { fired: false, sawTrue: false, sawFalse: false, sawMultiParams: false });

  const fail: (kind: FailureKind, message: string, nodeId?: number, extraStep?: TraceStep, property?: string) => never = (kind, message, nodeId, extraStep, property) => {
    throw new AbortExplore({
      kind,
      message,
      ...(property !== undefined ? { property } : {}),
      ...(nodeId !== undefined ? { trace: buildTrace(nodes, nodeId, extraStep, faultName) as Trace } : {}),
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
  const recordFields = (state: W): void => {
    for (const [label, segments] of initPaths.entries()) {
      fieldValues.get(label)!.add(readPathKey(state, segments));
    }
  };
  const checkInvariantsAt = (nodeId: number): void => {
    const node = nodes[nodeId]!;
    for (const invName of Object.keys(spec.invariants)) {
      const inv = spec.invariants[invName]!;
      if (!runDetBool(() => inv.holds(node.state), `Invariant "${invName}"`, nodeId, undefined, invName)) {
        recordViolation(violations, failures, {
          property: invName,
          kind: 'invariant',
          claim: inv.claim,
          trace: buildTrace(nodes, nodeId, undefined, faultName),
        });
      }
    }
  };

  try {
    if (spec.init.length === 0) fail('soundness', 'Model init must contain at least one state');

    const frozenInits: W[] = [];
    for (let i = 0; i < spec.init.length; i += 1) {
      const frozenInit = (() => {
        try { return validateAndFreeze(spec.init[i]!, `init[${i}]`); }
        catch (err) { return fail('soundness', `Invalid init state: ${errorMessage(err)}`); }
      })();
      if (spec.bound !== undefined && !runDetBool(() => spec.bound!(frozenInit), 'bound()')) {
        fail('soundness', `init[${i}] violates bound()`);
      }
      collectLeafPaths(frozenInit, [], initPaths);
      frozenInits.push(frozenInit);
    }
    for (const label of initPaths.keys()) fieldValues.set(label, new Set<string>());

    for (const frozenInit of frozenInits) {
      const key = canonicalKey(frozenInit);
      if (keyToId.has(key)) continue;
      const id = nodes.length;
      nodes.push({ id, state: frozenInit, parentId: null, viaStep: null, truncatedByBound: false, outEdges: [], inEdges: [] });
      keyToId.set(key, id);
      recordFields(frozenInit);
      checkInvariantsAt(id);
    }

    let head = 0;
    while (head < nodes.length) {
      const u = nodes[head]!;
      const currKey = canonicalKey(u.state);
      head += 1;

      for (const entry of actions) {
        const stats = actionStats.get(entry.key)!;
        const hasParams = entry.spec.params !== undefined;
        let paramList: readonly unknown[] = [undefined];

        if (hasParams) {
          const label = `Action "${entry.name}" params()`;
          const p1 = runGuard(() => entry.spec.params!(u.state), label, u.id);
          if (!Array.isArray(p1)) fail('soundness', `${label} must return an array`, u.id);
          const fp1 = runGuard(() => validateAndFreeze(p1, `${entry.name}.params`), label, u.id);
          const p2 = runGuard(() => entry.spec.params!(u.state), label, u.id);
          if (!Array.isArray(p2)) fail('soundness', `${label} must return an array`, u.id);
          const fp2 = runGuard(() => validateAndFreeze(p2, `${entry.name}.params`), label, u.id);
          if (canonicalKey(fp1) !== canonicalKey(fp2)) fail('determinism', `${label} is non-deterministic`, u.id);
          const uniqueParams = deduplicateParams(fp1);
          if (uniqueParams.length >= 2) stats.sawMultiParams = true;
          paramList = uniqueParams;
        }

        for (const param of paramList) {
          if (entry.spec.when !== undefined) {
            const label = `Action "${entry.name}" when()`;
            const enabled = runDetBool(() => entry.spec.when!(u.state, param), label, u.id);
            if (enabled) {
              stats.sawTrue = true;
            } else {
              stats.sawFalse = true;
              continue;
            }
          }

          const stepInfo = makeStep(entry.kind, entry.name, hasParams, param);
          const nextLabel = `Action "${entry.name}" next()`;
          const n1 = runGuard(() => entry.spec.next(u.state, param), nextLabel, u.id, stepInfo);
          const fn1 = runGuard(() => validateAndFreeze(n1, `${entry.name}.next`), nextLabel, u.id, stepInfo);
          const n2 = runGuard(() => entry.spec.next(u.state, param), nextLabel, u.id, stepInfo);
          const fn2 = runGuard(() => validateAndFreeze(n2, `${entry.name}.next`), nextLabel, u.id, stepInfo);
          const nextKey = canonicalKey(fn1);
          if (nextKey !== canonicalKey(fn2)) fail('determinism', `${nextLabel} is non-deterministic`, u.id, stepInfo);

          if (spec.bound !== undefined && !runDetBool(() => spec.bound!(fn1), 'bound()', u.id, stepInfo)) {
            u.truncatedByBound = true;
            continue;
          }

          if (spec.steps !== undefined) {
            for (const stepName of Object.keys(spec.steps)) {
              const stepInv = spec.steps[stepName]!;
              if (!runDetBool(() => stepInv.holds(u.state, stepInfo, fn1), `Step invariant "${stepName}"`, u.id, stepInfo, stepName)) {
                recordViolation(violations, failures, {
                  property: stepName,
                  kind: 'step',
                  claim: stepInv.claim,
                  trace: buildTrace(nodes, u.id, stepInfo, faultName),
                });
              }
            }
          }

          let targetId = keyToId.get(nextKey);
          if (targetId === undefined) {
            if (nodes.length >= maxStates) fail('limit', `State space exceeded maxStates (${maxStates})`);
            targetId = nodes.length;
            nodes.push({ id: targetId, state: fn1, parentId: u.id, viaStep: stepInfo, truncatedByBound: false, outEdges: [], inEdges: [] });
            keyToId.set(nextKey, targetId);
            recordFields(fn1);
            checkInvariantsAt(targetId);
          }

          if (nextKey !== currKey) {
            stats.fired = true;
            u.outEdges.push(targetId);
            nodes[targetId]!.inEdges.push(u.id);
          }
          totalEdges += 1;
        }
      }

      const isTerm = spec.terminal !== undefined ? runDetBool(() => spec.terminal!(u.state), 'terminal()', u.id) : false;
      if (spec.terminal !== undefined) {
        if (isTerm) {
          terminalStats.sawTrue = true;
        } else {
          terminalStats.sawFalse = true;
        }
        if (isTerm && u.outEdges.length > 0 && faultName === undefined) {
          fail('soundness', 'Terminal state has outgoing non-self-loop transitions', u.id);
        }
      }

      if (u.outEdges.length === 0 && !u.truncatedByBound && !isTerm) {
        recordViolation(violations, failures, {
          property: 'deadlock',
          kind: 'deadlock',
          claim: 'No non-terminal deadlock state',
          trace: buildTrace(nodes, u.id, undefined, faultName),
        });
      }
    }

    if (spec.reachable !== undefined) {
      for (const reachName of Object.keys(spec.reachable)) {
        const reachSpec = spec.reachable[reachName]!;
        const canReach = new Uint8Array(nodes.length);
        const revQueue: number[] = [];
        let goalCount = 0;

        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i]!;
          const isGoal = runDetBool(() => reachSpec.goal(node.state), `Reachable "${reachName}" goal()`, node.id, undefined, reachName);
          if (isGoal) {
            goalCount += 1;
            canReach[i] = 1;
            revQueue.push(i);
          }
        }
        if (goalCount === 0) {
          recordViolation(violations, failures, { property: reachName, kind: 'reachable', claim: reachSpec.claim, trace: buildTrace(nodes, 0, undefined, faultName) });
          continue;
        }
        let rHead = 0;
        while (rHead < revQueue.length) {
          const curr = revQueue[rHead]!;
          rHead += 1;
          for (const prev of nodes[curr]!.inEdges) {
            if (canReach[prev] === 0) {
              canReach[prev] = 1;
              revQueue.push(prev);
            }
          }
        }
        for (let i = 0; i < nodes.length; i += 1) {
          if (canReach[i] === 0) {
            recordViolation(violations, failures, { property: reachName, kind: 'reachable', claim: reachSpec.claim, trace: buildTrace(nodes, i, undefined, faultName) });
            break;
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof AbortExplore) {
      failures.push(err.failure);
    } else {
      throw err;
    }
  }

  let truncatedCount = 0;
  for (const node of nodes) {
    if (node.truncatedByBound) truncatedCount += 1;
  }

  return {
    states: nodes.length,
    edges: totalEdges,
    truncatedByBound: truncatedCount,
    violations,
    failures,
    actionStats,
    terminalStats,
    initPaths,
    fieldValues,
  };
}

export function uses<T extends Record<string, unknown>>(prodModule: T): T {
  if (typeof prodModule !== 'object' || prodModule === null) {
    throw new TypeError('uses() expects an ES module namespace (import * as mod from ...)');
  }
  const tag = (prodModule as Record<symbol, unknown>)[Symbol.toStringTag];
  if (tag !== 'Module') {
    throw new TypeError('uses() expects an ES module namespace (import * as mod from ...)');
  }
  const handle: UsesHandle = { target: prodModule, overrides: new Map() };
  const shadow: Record<string, unknown> = {};
  const proxy = new Proxy(shadow, {
    get(_target, prop): unknown {
      const value: unknown = Reflect.get(prodModule, prop, prodModule);
      if (typeof prop === 'string' && typeof value === 'function') {
        return (...args: readonly unknown[]): unknown => {
          if (activeCallLog !== null) {
            let called = activeCallLog.get(handle);
            if (called === undefined) {
              called = new Set<string>();
              activeCallLog.set(handle, called);
            }
            called.add(prop);
          }
          const swapped = handle.overrides.get(prop);
          return Reflect.apply(swapped !== undefined ? swapped : value, prodModule, args);
        };
      }
      return value;
    },
    has(_target, prop): boolean {
      return Reflect.has(prodModule, prop);
    },
  });
  usesHandles.set(proxy, handle);
  return proxy as unknown as T;
}

export function model<W>(spec: ModelSpec<W>): Model<W> {
  return Object.freeze({ spec });
}

export function check<W>(m: Model<W>): CheckResult<W> {
  const spec = m.spec;
  const failures: CheckFailure[] = [];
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

  const boundHandleSet = new Set<UsesHandle>(subjectsMap.values());
  const baselineCalls = new Map<UsesHandle, Set<string>>();
  activeCallLog = baselineCalls;
  let base: ExploreOutcome<W>;
  try {
    base = explore(spec);
  } finally {
    activeCallLog = null;
  }
  failures.push(...base.failures);

  const subjectCallsSummary: Record<string, readonly string[]> = {};
  for (const [subjectName, handle] of subjectsMap.entries()) {
    const called = Array.from(baselineCalls.get(handle) ?? []).sort();
    subjectCallsSummary[subjectName] = called;
    if (called.length === 0) {
      failures.push({ kind: 'vacuity', message: `Subject "${subjectName}" (uses() module) had 0 invoked functions during exploration` });
    }
  }
  for (const calledHandle of baselineCalls.keys()) {
    if (!boundHandleSet.has(calledHandle)) {
      failures.push({ kind: 'soundness', message: 'Model invoked a uses() module that is not bound in subjects' });
    }
  }

  const hardFail = failures.some(isHardFailure);
  if (!hardFail) {
    for (const entry of listActions(spec)) {
      const stats = base.actionStats.get(entry.key)!;
      if (!stats.fired) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" never fired in any reachable state` });
      if (entry.spec.when !== undefined) {
        if (!stats.sawTrue) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" when() was never true` });
        if (!stats.sawFalse) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" when() was never false` });
      }
      if (entry.spec.params !== undefined && !stats.sawMultiParams) {
        failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" params() never returned >= 2 distinct values` });
      }
    }
    if (spec.terminal !== undefined) {
      if (!base.terminalStats.sawTrue) failures.push({ kind: 'vacuity', message: 'terminal() was never true in any reachable state' });
      if (!base.terminalStats.sawFalse) failures.push({ kind: 'vacuity', message: 'terminal() was never false in any reachable state' });
    }
    for (const label of base.initPaths.keys()) {
      if (base.fieldValues.get(label)!.size < 2) {
        failures.push({ kind: 'vacuity', message: `State field "${label}" never changes value across reachable states` });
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
      const applied: Array<{ readonly handle: UsesHandle; readonly key: string }> = [];
      for (const swapKey of swapKeys) {
        const swapFn = faultSpec.swap[swapKey]!;
        const resolved = resolveSwapTarget(faultName, swapKey, subjectsMap, baselineCalls);
        if ('error' in resolved) {
          swapValid = false;
          failures.push({ kind: 'fault', message: resolved.error });
        } else {
          applied.push({ handle: resolved.handle, key: resolved.fnName });
          resolved.handle.overrides.set(resolved.fnName, swapFn as (...args: readonly unknown[]) => unknown);
        }
      }

      let faultOutcome: ExploreOutcome<W> | null = null;
      try {
        if (swapValid) faultOutcome = explore(spec, faultName);
      } finally {
        for (const item of applied) item.handle.overrides.delete(item.key);
      }
      if (faultOutcome === null) {
        faultReports[faultName] = { broken: [], violations: {} };
        continue;
      }
      for (const f of faultOutcome.failures) {
        if (isHardFailure(f)) {
          failures.push({ kind: f.kind, message: `Fault "${faultName}" failed: ${f.message}`, ...(f.trace !== undefined ? { trace: f.trace } : {}) });
        }
      }
      const broken: string[] = [];
      const faultViolations: Record<string, PropertyViolation<W>> = {};
      for (const [propName, viol] of faultOutcome.violations.entries()) faultViolations[propName] = viol;
      for (const expectedProp of faultSpec.breaks) {
        if (!declaredProps.has(expectedProp) && expectedProp !== 'deadlock') {
          failures.push({ kind: 'fault', message: `Fault "${faultName}" references unknown property "${expectedProp}" in breaks` });
        } else if (faultOutcome.violations.has(expectedProp)) {
          broken.push(expectedProp);
          brokenByAnyFault.add(expectedProp);
        } else {
          failures.push({ kind: 'fault', property: expectedProp, message: `Fault "${faultName}" did not break expected property "${expectedProp}"` });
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

  return {
    ok: failures.length === 0,
    states: base.states,
    edges: base.edges,
    truncatedByBound: base.truncatedByBound,
    subjects: subjectCallsSummary,
    violations: Array.from(base.violations.values()),
    failures,
    faults: faultReports,
  };
}

export function replay<W>(m: Model<W>, trace: Trace<W>): ReplayResult<W> {
  const spec = m.spec;
  const applied: Array<{ readonly handle: UsesHandle; readonly key: string }> = [];
  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  if (subjectErrors.length > 0) {
    return { ok: false, finalState: trace.init, violated: [], error: subjectErrors[0]! };
  }

  let current: W = trace.init;
  const violated = new Set<string>();

  try {
    if (trace.fault !== undefined) {
      const faultSpec = spec.faults[trace.fault];
      if (faultSpec === undefined) return { ok: false, finalState: current, violated: [], error: `Unknown fault "${trace.fault}"` };
      for (const swapKey of Object.keys(faultSpec.swap)) {
        const swapFn = faultSpec.swap[swapKey]!;
        const resolved = resolveSwapTarget(trace.fault, swapKey, subjectsMap);
        if ('error' in resolved) {
          return { ok: false, finalState: current, violated: [], error: resolved.error };
        }
        resolved.handle.overrides.set(resolved.fnName, swapFn as (...args: readonly unknown[]) => unknown);
        applied.push({ handle: resolved.handle, key: resolved.fnName });
      }
    }

    const initState = validateAndFreeze(trace.init, 'trace.init');
    current = initState;
    const initKey = canonicalKey(initState);
    if (!spec.init.some((candidate) => canonicalKey(validateAndFreeze(candidate, 'init')) === initKey)) {
      return { ok: false, finalState: current, violated: [], error: 'trace.init does not match any model init state' };
    }
    if (spec.bound !== undefined && !spec.bound(initState)) {
      return { ok: false, finalState: current, violated: [], error: 'trace.init violates bound()' };
    }

    const checkInvs = (state: W): void => {
      for (const invName of Object.keys(spec.invariants)) {
        if (!spec.invariants[invName]!.holds(state)) violated.add(invName);
      }
    };
    checkInvs(current);

    for (let i = 0; i < trace.steps.length; i += 1) {
      const step = trace.steps[i]!;
      const actionSpec = (step.kind === 'action' ? spec.actions : spec.environment)?.[step.action];
      if (actionSpec === undefined) return { ok: false, finalState: current, violated: Array.from(violated), error: `Step ${i}: unknown ${step.kind} "${step.action}"` };
      const param = step.param !== undefined ? validateAndFreeze(step.param, `trace.steps[${i}].param`) : undefined;
      if (actionSpec.params !== undefined) {
        const validParams = deduplicateParams(validateAndFreeze(actionSpec.params(current), `trace.steps[${i}].params`));
        if (!validParams.some((p) => canonicalKey(p) === canonicalKey(param))) {
          return { ok: false, finalState: current, violated: Array.from(violated), error: `Step ${i}: param not in params() for "${step.action}"` };
        }
      }
      if (actionSpec.when !== undefined && !actionSpec.when(current, param)) {
        return { ok: false, finalState: current, violated: Array.from(violated), error: `Step ${i}: ${step.kind} "${step.action}" is not enabled` };
      }
      const next = validateAndFreeze(actionSpec.next(current, param), `trace.steps[${i}].next`);
      if (spec.bound !== undefined && !spec.bound(next)) {
        return { ok: false, finalState: current, violated: Array.from(violated), error: `Step ${i}: next state violates bound()` };
      }
      if (spec.steps !== undefined) {
        for (const stepName of Object.keys(spec.steps)) {
          if (!spec.steps[stepName]!.holds(current, step, next)) violated.add(stepName);
        }
      }
      current = next;
      checkInvs(current);
    }

    const currKey = canonicalKey(current);
    let hasNonSelfOut = false;
    let truncatedByBound = false;
    for (const entry of listActions(spec)) {
      const paramList = entry.spec.params !== undefined
        ? deduplicateParams(validateAndFreeze(entry.spec.params(current), `${entry.name}.params`))
        : [undefined];
      for (const param of paramList) {
        if (entry.spec.when !== undefined && !entry.spec.when(current, param)) continue;
        const next = validateAndFreeze(entry.spec.next(current, param), `${entry.name}.next`);
        if (spec.bound !== undefined && !spec.bound(next)) {
          truncatedByBound = true;
          continue;
        }
        if (canonicalKey(next) !== currKey) {
          hasNonSelfOut = true;
          break;
        }
      }
      if (hasNonSelfOut) break;
    }
    if (!hasNonSelfOut && !truncatedByBound) {
      const isTerm = spec.terminal !== undefined ? spec.terminal(current) : false;
      if (!isTerm) violated.add('deadlock');
    }

    return { ok: violated.size === 0, finalState: current, violated: Array.from(violated) };
  } catch (err) {
    return { ok: false, finalState: current, violated: Array.from(violated), error: errorMessage(err) };
  } finally {
    for (const item of applied) item.handle.overrides.delete(item.key);
  }
}
