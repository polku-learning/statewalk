export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type StepInfo = { readonly action: string; readonly kind: 'action' | 'environment'; readonly param?: JsonValue };
export type ActionSpec<W, P = unknown> = { params?(w: W): readonly P[]; when?(w: W, p: P): boolean; next(w: W, p: P): W };
export type InvariantSpec<W> = { readonly claim: string; holds(w: W): boolean };
export type StepInvariantSpec<W> = { readonly claim: string; holds(prev: W, step: StepInfo, next: W): boolean };
export type ReachableSpec<W> = { readonly claim: string; goal(w: W): boolean };
export type FaultSpec = { readonly swap: Readonly<Record<string, (...args: never[]) => unknown>>; readonly breaks: readonly string[] };

export type ModelSpec<W> = {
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
export type TraceStep = { readonly action: string; readonly kind: 'action' | 'environment'; readonly param?: JsonValue };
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
  readonly violations: readonly PropertyViolation<W>[];
  readonly failures: readonly CheckFailure[];
  readonly faults: Readonly<Record<string, FaultReport<W>>>;
};
export type ReplayResult<W> = { readonly ok: boolean; readonly finalState: W; readonly violated: readonly string[]; readonly error?: string };

type UsesHandle = { readonly target: Record<string, unknown>; readonly overrides: Map<string, (...args: readonly unknown[]) => unknown> };
type ActionEntry<W> = { readonly name: string; readonly kind: 'action' | 'environment'; readonly key: string; readonly spec: ActionSpec<W> };
type GraphNode<W> = {
  readonly id: number;
  readonly key: string;
  readonly state: W;
  readonly parentId: number | null;
  readonly viaStep: TraceStep | null;
  readonly depth: number;
  truncatedByBound: boolean;
  readonly outEdges: number[];
  readonly inEdges: number[];
};
type ActionStats = { fired: boolean; sawTrue: boolean; sawFalse: boolean; sawMultiParams: boolean };
type ExploreOutcome<W> = {
  readonly states: number;
  readonly edges: number;
  readonly violations: Map<string, PropertyViolation<W>>;
  readonly failures: CheckFailure[];
  readonly actionStats: Map<string, ActionStats>;
  readonly initFields: Set<string>;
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
const pendingUses = new Set<UsesHandle>();
const modelOwnedUses = new WeakMap<Model<unknown>, readonly UsesHandle[]>();
const modelActiveUses = new WeakMap<Model<unknown>, readonly UsesHandle[]>();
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
  for (const key of Object.keys(src)) dst[key] = deepCloneAndFreeze(src[key]);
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

function explore<W>(spec: ModelSpec<W>, faultName?: string): ExploreOutcome<W> {
  const maxStates = spec.maxStates ?? DEFAULT_MAX_STATES;
  const actions = listActions(spec);
  const violations = new Map<string, PropertyViolation<W>>();
  const failures: CheckFailure[] = [];
  const actionStats = new Map<string, ActionStats>();
  const initFields = new Set<string>();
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
  const runGuard = <T>(fn: () => T, label: string, nodeId: number, extraStep?: TraceStep, property?: string): T => {
    try {
      return fn();
    } catch (err) {
      return fail(classifyError(err), `${label} threw: ${errorMessage(err)}`, nodeId, extraStep, property);
    }
  };
  const runBool = (fn: () => unknown, label: string, nodeId: number, extraStep?: TraceStep, property?: string): boolean => {
    const val = runGuard(fn, label, nodeId, extraStep, property);
    if (typeof val !== 'boolean') return fail('soundness', `${label} must return a boolean`, nodeId, extraStep, property);
    return val;
  };
  const recordFields = (state: W): void => {
    if (!isPlainObject(state)) return;
    for (const field of initFields) {
      fieldValues.get(field)!.add(Object.prototype.hasOwnProperty.call(state, field) ? canonicalKey(state[field]) : '<absent>');
    }
  };
  const checkInvariantsAt = (nodeId: number): void => {
    const node = nodes[nodeId]!;
    for (const invName of Object.keys(spec.invariants)) {
      const inv = spec.invariants[invName]!;
      if (!runBool(() => inv.holds(node.state), `Invariant "${invName}"`, nodeId, undefined, invName)) {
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

    for (let i = 0; i < spec.init.length; i += 1) {
      const frozenInit = (() => {
        try { return validateAndFreeze(spec.init[i]!, `init[${i}]`); }
        catch (err) { return fail('soundness', `Invalid init state: ${errorMessage(err)}`); }
      })();
      if (isPlainObject(frozenInit)) {
        for (const k of Object.keys(frozenInit)) {
          if (!initFields.has(k)) {
            initFields.add(k);
            fieldValues.set(k, new Set<string>());
          }
        }
      }
      const key = canonicalKey(frozenInit);
      if (keyToId.has(key)) continue;
      const id = nodes.length;
      nodes.push({ id, key, state: frozenInit, parentId: null, viaStep: null, depth: 0, truncatedByBound: false, outEdges: [], inEdges: [] });
      keyToId.set(key, id);
      recordFields(frozenInit);
      checkInvariantsAt(id);
    }

    let head = 0;
    while (head < nodes.length) {
      const u = nodes[head]!;
      head += 1;

      for (const entry of actions) {
        const stats = actionStats.get(entry.key)!;
        const hasParams = entry.spec.params !== undefined;
        let paramList: readonly unknown[] = [undefined];

        if (hasParams) {
          const label = `Action "${entry.name}" params()`;
          const p1 = runGuard(() => entry.spec.params!(u.state), label, u.id);
          const p2 = runGuard(() => entry.spec.params!(u.state), label, u.id);
          if (!Array.isArray(p1) || !Array.isArray(p2)) fail('soundness', `${label} must return an array`, u.id);
          const fp1 = runGuard(() => validateAndFreeze(p1, `${entry.name}.params`), label, u.id);
          const fp2 = runGuard(() => validateAndFreeze(p2, `${entry.name}.params`), label, u.id);
          if (canonicalKey(fp1) !== canonicalKey(fp2)) fail('determinism', `${label} is non-deterministic`, u.id);
          if (new Set(fp1.map((item) => canonicalKey(item))).size >= 2) stats.sawMultiParams = true;
          paramList = fp1;
        }

        for (const param of paramList) {
          if (entry.spec.when !== undefined) {
            const label = `Action "${entry.name}" when()`;
            const e1 = runBool(() => entry.spec.when!(u.state, param), label, u.id);
            const e2 = runBool(() => entry.spec.when!(u.state, param), label, u.id);
            if (e1 !== e2) fail('determinism', `${label} is non-deterministic`, u.id);
            if (e1) {
              stats.sawTrue = true;
            } else {
              stats.sawFalse = true;
              continue;
            }
          }

          const stepInfo = makeStep(entry.kind, entry.name, hasParams, param);
          const nextLabel = `Action "${entry.name}" next()`;
          const n1 = runGuard(() => entry.spec.next(u.state, param), nextLabel, u.id, stepInfo);
          const n2 = runGuard(() => entry.spec.next(u.state, param), nextLabel, u.id, stepInfo);
          const fn1 = runGuard(() => validateAndFreeze(n1, `${entry.name}.next`), nextLabel, u.id, stepInfo);
          const fn2 = runGuard(() => validateAndFreeze(n2, `${entry.name}.next`), nextLabel, u.id, stepInfo);
          const nextKey = canonicalKey(fn1);
          if (nextKey !== canonicalKey(fn2)) fail('determinism', `${nextLabel} is non-deterministic`, u.id, stepInfo);

          if (spec.bound !== undefined && !runBool(() => spec.bound!(fn1), 'bound()', u.id, stepInfo)) {
            u.truncatedByBound = true;
            continue;
          }

          stats.fired = true;

          if (spec.steps !== undefined) {
            for (const stepName of Object.keys(spec.steps)) {
              const stepInv = spec.steps[stepName]!;
              if (!runBool(() => stepInv.holds(u.state, stepInfo, fn1), `Step invariant "${stepName}"`, u.id, stepInfo, stepName)) {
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
            nodes.push({ id: targetId, key: nextKey, state: fn1, parentId: u.id, viaStep: stepInfo, depth: u.depth + 1, truncatedByBound: false, outEdges: [], inEdges: [] });
            keyToId.set(nextKey, targetId);
            recordFields(fn1);
            checkInvariantsAt(targetId);
          }

          u.outEdges.push(targetId);
          nodes[targetId]!.inEdges.push(u.id);
          totalEdges += 1;
        }
      }

      if (u.outEdges.length === 0 && !u.truncatedByBound) {
        const isTerm = spec.terminal !== undefined ? runBool(() => spec.terminal!(u.state), 'terminal()', u.id) : false;
        if (!isTerm) {
          recordViolation(violations, failures, {
            property: 'deadlock',
            kind: 'deadlock',
            claim: 'No non-terminal deadlock state',
            trace: buildTrace(nodes, u.id, undefined, faultName),
          });
        }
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
          const isGoal = runBool(() => reachSpec.goal(node.state), `Reachable "${reachName}" goal()`, node.id, undefined, reachName);
          if (isGoal) {
            goalCount += 1;
            canReach[i] = 1;
            revQueue.push(i);
          } else if (node.truncatedByBound) {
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

  return { states: nodes.length, edges: totalEdges, violations, failures, actionStats, initFields, fieldValues };
}

export function uses<T extends Record<string, unknown>>(prodModule: T): T {
  if (typeof prodModule !== 'object' || prodModule === null) throw new TypeError('uses() expects a module object');
  const handle: UsesHandle = { target: prodModule, overrides: new Map() };
  pendingUses.add(handle);
  return new Proxy(prodModule, {
    get(target, prop, receiver): unknown {
      const value: unknown = Reflect.get(target, prop, receiver);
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
          return Reflect.apply(swapped !== undefined ? swapped : value, target, args);
        };
      }
      return value;
    },
  });
}

export function model<W>(spec: ModelSpec<W>): Model<W> {
  const owned = Array.from(pendingUses);
  pendingUses.clear();
  const instance: Model<W> = Object.freeze({ spec });
  modelOwnedUses.set(instance as Model<unknown>, owned);
  return instance;
}

export function check<W>(m: Model<W>): CheckResult<W> {
  const spec = m.spec;
  const failures: CheckFailure[] = [];
  const declaredProps = new Set<string>();

  for (const group of [spec.invariants, spec.steps, spec.reachable]) {
    if (group === undefined) continue;
    for (const name of Object.keys(group)) {
      if (declaredProps.has(name)) failures.push({ kind: 'soundness', message: `Duplicate property name "${name}"` });
      declaredProps.add(name);
    }
  }

  const baselineCalls = new Map<UsesHandle, Set<string>>();
  activeCallLog = baselineCalls;
  let base: ExploreOutcome<W>;
  try {
    base = explore(spec);
  } finally {
    activeCallLog = null;
  }
  failures.push(...base.failures);

  const owned = modelOwnedUses.get(m as Model<unknown>) ?? [];
  const activeHandles = new Set<UsesHandle>([...owned, ...baselineCalls.keys()]);
  modelActiveUses.set(m as Model<unknown>, Array.from(activeHandles));

  for (const handle of owned) {
    if ((baselineCalls.get(handle)?.size ?? 0) === 0) {
      failures.push({ kind: 'vacuity', message: 'A uses() module had 0 invoked functions during exploration' });
    }
  }

  const hardFail = base.failures.some(isHardFailure);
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
    for (const field of base.initFields) {
      if (base.fieldValues.get(field)!.size < 2) {
        failures.push({ kind: 'vacuity', message: `State field "${field}" never changes value across reachable states` });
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
        let matched = false;
        for (const handle of activeHandles) {
          if (baselineCalls.get(handle)?.has(swapKey)) {
            matched = true;
            applied.push({ handle, key: swapKey });
            handle.overrides.set(swapKey, swapFn as (...args: readonly unknown[]) => unknown);
          }
        }
        if (!matched) {
          swapValid = false;
          failures.push({ kind: 'fault', message: `Fault "${faultName}" swap key "${swapKey}" was never called through uses()` });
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

  return { ok: failures.length === 0, states: base.states, edges: base.edges, violations: Array.from(base.violations.values()), failures, faults: faultReports };
}

export function replay<W>(m: Model<W>, trace: Trace<W>): ReplayResult<W> {
  const spec = m.spec;
  const applied: Array<{ readonly handle: UsesHandle; readonly key: string }> = [];

  if (trace.fault !== undefined) {
    const faultSpec = spec.faults[trace.fault];
    if (faultSpec === undefined) return { ok: false, finalState: trace.init, violated: [], error: `Unknown fault "${trace.fault}"` };
    const handles = modelActiveUses.get(m as Model<unknown>) ?? modelOwnedUses.get(m as Model<unknown>) ?? [];
    for (const swapKey of Object.keys(faultSpec.swap)) {
      const swapFn = faultSpec.swap[swapKey]!;
      for (const handle of handles) {
        if (typeof handle.target[swapKey] === 'function') {
          handle.overrides.set(swapKey, swapFn as (...args: readonly unknown[]) => unknown);
          applied.push({ handle, key: swapKey });
        }
      }
    }
  }

  try {
    const initState = validateAndFreeze(trace.init, 'trace.init');
    const initKey = canonicalKey(initState);
    if (!spec.init.some((candidate) => canonicalKey(candidate) === initKey)) {
      return { ok: false, finalState: initState, violated: [], error: 'trace.init does not match any model init state' };
    }

    let current = initState;
    const violated = new Set<string>();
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
      if (actionSpec.params !== undefined && !actionSpec.params(current).some((p) => canonicalKey(p) === canonicalKey(param))) {
        return { ok: false, finalState: current, violated: Array.from(violated), error: `Step ${i}: param not in params() for "${step.action}"` };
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

    return { ok: true, finalState: current, violated: Array.from(violated) };
  } catch (err) {
    return { ok: false, finalState: trace.init, violated: [], error: errorMessage(err) };
  } finally {
    for (const item of applied) item.handle.overrides.delete(item.key);
  }
}
