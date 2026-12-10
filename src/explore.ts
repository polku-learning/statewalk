import type { ActionSpec, CheckFailure, FailureKind, JsonValue, ModelSpec, PropertyViolation, Trace, TraceStep } from './types.js';
import { canonicalKey, collectLeafPaths, deduplicateParams, freezeJson, readPathKey } from './value.js';
import type { PathSegment } from './value.js';

export type SwapFn = (...args: readonly unknown[]) => unknown;
export type HandleScope = { readonly called: Set<string> | null; readonly overrides: ReadonlyMap<string, SwapFn> | null };
export type UsesHandle = { readonly target: Record<string, unknown>; readonly pushScope: (scope: HandleScope) => void; readonly popScope: () => void };
export type ActionEntry<W> = { readonly name: string; readonly kind: 'action' | 'environment'; readonly key: string; readonly spec: ActionSpec<W> };
export type ActionStats = { fired: boolean; sawTrue: boolean; sawFalse: boolean; sawMultiParams: boolean };
export type TerminalStats = { sawTrue: boolean; sawFalse: boolean };
export type EvaluatedTransition<W> = { readonly stepInfo: TraceStep; readonly nextState: W; readonly nextKey: string; readonly isSelfLoop: boolean };
export type StateEvaluation<W> = { readonly transitions: readonly EvaluatedTransition<W>[]; readonly hasNonSelfOut: boolean; readonly truncatedByBound: boolean; readonly isTerminal: boolean; readonly isDeadlock: boolean };
export type EvalHooks = {
  readonly doubleCheck: boolean;
  readonly runGuard: <T>(fn: () => T, label: string, extraStep?: TraceStep) => T;
  readonly runBool: (fn: () => unknown, label: string, extraStep?: TraceStep) => boolean;
  readonly failDeterminism: (label: string, extraStep?: TraceStep) => never;
  readonly failSoundness: (message: string) => never;
  readonly actionStats?: ReadonlyMap<string, ActionStats>;
  readonly terminalStats?: TerminalStats;
};
export type ExploreOutcome<W> = {
  readonly states: number; readonly edges: number; readonly truncatedByBound: number; readonly stateKeys: ReadonlySet<string>;
  readonly violations: Map<string, PropertyViolation<W>>; readonly failures: CheckFailure[]; readonly actionStats: Map<string, ActionStats>;
  readonly terminalStats: TerminalStats; readonly initPaths: Map<string, readonly PathSegment[]>; readonly fieldValues: Map<string, Set<string>>;
};
type GraphNode<W> = { readonly id: number; readonly state: W; readonly parentId: number | null; readonly viaStep: TraceStep | null; truncatedByBound: boolean; readonly inEdges: number[] };

class NonDeterministicError extends Error {
  constructor(api: string) { super(`Non-deterministic API "${api}" is forbidden during model exploration`); }
}
class AbortExplore extends Error {
  readonly failure: CheckFailure;
  constructor(failure: CheckFailure) { super(failure.message); this.failure = failure; }
}

export const DEFAULT_MAX_STATES = 100_000;
export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const isHardFailure = (f: CheckFailure): boolean => f.kind === 'soundness' || f.kind === 'purity' || f.kind === 'determinism' || f.kind === 'limit';
export const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && Array.from(a).every((k) => b.has(k));

export function expectBool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must return a boolean`);
  return value;
}

export function listActions<W>(spec: ModelSpec<W>, reverse = false): ActionEntry<W>[] {
  const entries: ActionEntry<W>[] = [
    ...Object.keys(spec.actions).map((name) => ({ name, kind: 'action' as const, key: `action:${name}`, spec: spec.actions[name]! })),
    ...Object.keys(spec.environment ?? {}).map((name) => ({ name, kind: 'environment' as const, key: `environment:${name}`, spec: spec.environment![name]! })),
  ];
  return reverse ? entries.reverse() : entries;
}

export function checkInvariants<W>(spec: ModelSpec<W>, state: W, evalBool: (fn: () => unknown, label: string, name: string) => boolean, onViolation: (name: string, claim: string) => void): void {
  for (const name of Object.keys(spec.invariants)) {
    const inv = spec.invariants[name]!;
    if (!evalBool(() => inv.holds(state), `Invariant "${name}"`, name)) onViolation(name, inv.claim);
  }
}

export function checkStepInvariants<W>(spec: ModelSpec<W>, prev: W, step: TraceStep, next: W, evalBool: (fn: () => unknown, label: string, name: string) => boolean, onViolation: (name: string, claim: string) => void): void {
  for (const name of Object.keys(spec.steps ?? {})) {
    const stepInv = spec.steps![name]!;
    if (!evalBool(() => stepInv.holds(prev, step, next), `Step invariant "${name}"`, name)) onViolation(name, stepInv.claim);
  }
}

function classifyError(err: unknown): 'purity' | 'determinism' | 'soundness' {
  if (err instanceof NonDeterministicError) return 'determinism';
  if (err instanceof TypeError && /read only|not extensible|Cannot add property|Cannot assign|Cannot delete|Cannot define property/i.test(err.message)) return 'purity';
  return 'soundness';
}

function buildTrace<W>(nodes: readonly GraphNode<W>[], targetId: number, extraStep?: TraceStep, faultName?: string): Trace<W> {
  const steps: TraceStep[] = [];
  let cursor: number | null = targetId;
  let rootNode = nodes[targetId]!;
  while (cursor !== null) {
    rootNode = nodes[cursor]!;
    if (rootNode.viaStep !== null) steps.push(rootNode.viaStep);
    cursor = rootNode.parentId;
  }
  steps.reverse();
  if (extraStep !== undefined) steps.push(extraStep);
  return faultName !== undefined ? { init: rootNode.state, steps, fault: faultName } : { init: rootNode.state, steps };
}

export function withDeterministicClockAndRng<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const OrigDate = globalThis.Date;
  const forbid = (api: string): (() => never) => () => { throw new NonDeterministicError(api); };
  const GuardedDate: DateConstructor = new Proxy(OrigDate, {
    apply: (_t, _thisArg, args: readonly unknown[]): string => {
      if (args.length === 0) throw new NonDeterministicError('Date()');
      return Reflect.apply(OrigDate, undefined, args) as string;
    },
    construct: (target, args: readonly unknown[], newTarget): Date => {
      if (args.length === 0) throw new NonDeterministicError('new Date()');
      return Reflect.construct(target, args, newTarget === GuardedDate ? target : newTarget) as Date;
    },
    get: (target, prop, receiver): unknown => (prop === 'now' ? forbid('Date.now()') : Reflect.get(target, prop, receiver)),
  });
  const asObj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null);
  const guards: ReadonlyArray<readonly [Record<string, unknown> | null, string, unknown, boolean]> = [
    [g, 'Date', GuardedDate, false],
    [OrigDate as unknown as Record<string, unknown>, 'now', forbid('Date.now()'), false],
    [Math as unknown as Record<string, unknown>, 'random', forbid('Math.random()'), false],
    [asObj(g['performance']), 'now', forbid('performance.now()'), true],
    [asObj(g['crypto']), 'randomUUID', forbid('crypto.randomUUID()'), true],
    [asObj(g['crypto']), 'getRandomValues', forbid('crypto.getRandomValues()'), true],
  ];
  const restoreFns: Array<() => void> = [];
  for (const [obj, key, replacement, requireFn] of guards) {
    if (obj === null || (requireFn && typeof obj[key] !== 'function')) continue;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc !== undefined && !desc.configurable && !desc.writable) continue;
    try {
      if (desc !== undefined && !desc.writable && desc.configurable) {
        Object.defineProperty(obj, key, { value: replacement, configurable: true, writable: true, ...(desc.enumerable !== undefined ? { enumerable: desc.enumerable } : {}) });
        restoreFns.push(() => Object.defineProperty(obj, key, desc));
      } else {
        const prev = obj[key];
        obj[key] = replacement;
        restoreFns.push(() => { obj[key] = prev; });
      }
    } catch { continue; }
  }
  try { return fn(); } finally { for (let i = restoreFns.length - 1; i >= 0; i -= 1) restoreFns[i]!(); }
}

export function withSubjectScopes<T>(scopes: ReadonlyMap<UsesHandle, HandleScope>, fn: () => T): T {
  const pushed: UsesHandle[] = [];
  for (const [handle, scope] of scopes.entries()) { handle.pushScope(scope); pushed.push(handle); }
  try { return withDeterministicClockAndRng(fn); } finally { for (let i = pushed.length - 1; i >= 0; i -= 1) pushed[i]!.popScope(); }
}

export function evaluateStateTransitions<W>(spec: ModelSpec<W>, actions: readonly ActionEntry<W>[], state: W, currKey: string, hooks: EvalHooks): StateEvaluation<W> {
  const transitions: EvaluatedTransition<W>[] = [];
  let hasNonSelfOut = false;
  let truncatedByBound = false;
  const evalDetJson = <T>(compute: () => T, label: string, extraStep?: TraceStep): { readonly value: T; readonly key: string } => {
    const value = compute();
    const key = canonicalKey(value);
    if (hooks.doubleCheck && key !== canonicalKey(compute())) hooks.failDeterminism(label, extraStep);
    return { value, key };
  };

  for (const entry of actions) {
    const stats = hooks.actionStats?.get(entry.key);
    const hasParams = entry.spec.params !== undefined;
    let paramList: readonly unknown[] = [undefined];
    if (hasParams) {
      const label = `Action "${entry.name}" params()`;
      const { value: frozenParams } = evalDetJson(() => {
        const raw = hooks.runGuard(() => entry.spec.params!(state), label);
        if (!Array.isArray(raw)) hooks.failSoundness(`${label} must return an array`);
        return hooks.runGuard(() => freezeJson(raw, `${entry.name}.params`), label);
      }, label);
      paramList = deduplicateParams(frozenParams);
      if (stats !== undefined && paramList.length >= 2) stats.sawMultiParams = true;
    }

    for (const param of paramList) {
      if (entry.spec.when !== undefined) {
        const enabled = hooks.runBool(() => entry.spec.when!(state, param), `Action "${entry.name}" when()`);
        if (stats !== undefined) stats[enabled ? 'sawTrue' : 'sawFalse'] = true;
        if (!enabled) continue;
      }
      const stepInfo: TraceStep = hasParams ? { action: entry.name, kind: entry.kind, param: param as JsonValue } : { action: entry.name, kind: entry.kind };
      const nextLabel = `Action "${entry.name}" next()`;
      const { value: nextState, key: nextKey } = evalDetJson(() => hooks.runGuard(() => freezeJson(entry.spec.next(state, param), `${entry.name}.next`), nextLabel, stepInfo), nextLabel, stepInfo);
      if (spec.bound !== undefined && !hooks.runBool(() => spec.bound!(nextState), 'bound()', stepInfo)) { truncatedByBound = true; continue; }
      const isSelfLoop = nextKey === currKey;
      if (!isSelfLoop) { hasNonSelfOut = true; if (stats !== undefined) stats.fired = true; }
      transitions.push({ stepInfo, nextState, nextKey, isSelfLoop });
    }
  }

  const isTerminal = spec.terminal !== undefined ? hooks.runBool(() => spec.terminal!(state), 'terminal()') : false;
  if (spec.terminal !== undefined && hooks.terminalStats !== undefined) hooks.terminalStats[isTerminal ? 'sawTrue' : 'sawFalse'] = true;
  return { transitions, hasNonSelfOut, truncatedByBound, isTerminal, isDeadlock: !hasNonSelfOut && !truncatedByBound && !isTerminal };
}

export function explore<W>(spec: ModelSpec<W>, faultName?: string, reverseActions = false): ExploreOutcome<W> {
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

  const fail: (kind: FailureKind, message: string, nodeId?: number, extraStep?: TraceStep, property?: string) => never = (kind, message, nodeId, extraStep, property) => {
    throw new AbortExplore({ kind, message, ...(property !== undefined ? { property } : {}), ...(nodeId !== undefined ? { trace: buildTrace(nodes, nodeId, extraStep, faultName) as Trace } : {}) });
  };
  const runGuard = <T>(fn: () => T, label: string, nodeId?: number, extraStep?: TraceStep, property?: string): T => {
    try { return fn(); } catch (err) { return fail(classifyError(err), `${label} threw: ${errorMessage(err)}`, nodeId, extraStep, property); }
  };
  const runDetBool = (fn: () => unknown, label: string, nodeId?: number, extraStep?: TraceStep, property?: string): boolean => {
    const read = (): boolean => {
      const val = runGuard(fn, label, nodeId, extraStep, property);
      if (typeof val !== 'boolean') return fail('soundness', `${label} must return a boolean`, nodeId, extraStep, property);
      return val;
    };
    const b1 = read();
    if (b1 !== read()) return fail('determinism', `${label} is non-deterministic`, nodeId, extraStep, property);
    return b1;
  };
  const recordViol = (property: string, kind: PropertyViolation<W>['kind'], claim: string, nodeId: number, extraStep?: TraceStep): void => {
    if (violations.has(property)) return;
    const trace = buildTrace(nodes, nodeId, extraStep, faultName);
    violations.set(property, { property, kind, claim, trace });
    failures.push({ kind, property, message: `${kind} "${property}" violated: ${claim}`, trace: trace as Trace });
  };
  const addNode = (state: W, key: string, parentId: number | null, viaStep: TraceStep | null): number => {
    const id = nodes.length;
    nodes.push({ id, state, parentId, viaStep, truncatedByBound: false, inEdges: [] });
    keyToId.set(key, id);
    for (const [pathKey, segments] of initPaths.entries()) fieldValues.get(pathKey)!.add(readPathKey(state, segments));
    checkInvariants(spec, state, (fn, label, name) => runDetBool(fn, label, id, undefined, name), (prop, claim) => recordViol(prop, 'invariant', claim, id));
    return id;
  };

  try {
    if (spec.init.length === 0) fail('soundness', 'Model init must contain at least one state');
    const frozenInits = spec.init.map((raw, i) => {
      let frozen: W;
      try { frozen = freezeJson(raw, `init[${i}]`); } catch (err) { fail('soundness', `Invalid init state: ${errorMessage(err)}`); }
      if (spec.bound !== undefined && !runDetBool(() => spec.bound!(frozen), 'bound()')) fail('soundness', `init[${i}] violates bound()`);
      collectLeafPaths(frozen, [], initPaths);
      return frozen;
    });
    for (const pathKey of initPaths.keys()) fieldValues.set(pathKey, new Set<string>());
    for (const frozenInit of frozenInits) {
      const key = canonicalKey(frozenInit);
      if (!keyToId.has(key)) addNode(frozenInit, key, null, null);
    }

    for (let head = 0; head < nodes.length; head += 1) {
      const u = nodes[head]!;
      const evalRes = evaluateStateTransitions(spec, actions, u.state, canonicalKey(u.state), {
        doubleCheck: true,
        runGuard: (fn, label, extraStep) => runGuard(fn, label, u.id, extraStep),
        runBool: (fn, label, extraStep) => runDetBool(fn, label, u.id, extraStep),
        failDeterminism: (label, extraStep) => fail('determinism', `${label} is non-deterministic`, u.id, extraStep),
        failSoundness: (message) => fail('soundness', message, u.id),
        actionStats,
        terminalStats,
      });
      u.truncatedByBound = evalRes.truncatedByBound;

      for (const t of evalRes.transitions) {
        checkStepInvariants(spec, u.state, t.stepInfo, t.nextState, (fn, label, name) => runDetBool(fn, label, u.id, t.stepInfo, name), (prop, claim) => recordViol(prop, 'step', claim, u.id, t.stepInfo));
        let targetId = keyToId.get(t.nextKey);
        if (targetId === undefined) {
          if (nodes.length >= maxStates) fail('limit', `State space exceeded maxStates (${maxStates})`);
          targetId = addNode(t.nextState, t.nextKey, u.id, t.stepInfo);
        }
        if (!t.isSelfLoop) nodes[targetId]!.inEdges.push(u.id);
        totalEdges += 1;
      }
      if (spec.terminal !== undefined && evalRes.isTerminal && evalRes.hasNonSelfOut && faultName === undefined) fail('soundness', 'Terminal state has outgoing non-self-loop transitions', u.id);
      if (evalRes.isDeadlock) recordViol('deadlock', 'deadlock', 'No non-terminal deadlock state', u.id);
    }

    for (const reachName of Object.keys(spec.reachable ?? {})) {
      const reachSpec = spec.reachable![reachName]!;
      const canReach = new Uint8Array(nodes.length);
      const revQueue: number[] = [];
      for (let i = 0; i < nodes.length; i += 1) {
        if (runDetBool(() => reachSpec.goal(nodes[i]!.state), `Reachable "${reachName}" goal()`, i, undefined, reachName)) { canReach[i] = 1; revQueue.push(i); }
      }
      if (revQueue.length === 0) { recordViol(reachName, 'reachable', reachSpec.claim, 0); continue; }
      for (let rHead = 0; rHead < revQueue.length; rHead += 1) {
        for (const prev of nodes[revQueue[rHead]!]!.inEdges) if (canReach[prev] === 0) { canReach[prev] = 1; revQueue.push(prev); }
      }
      const unreachableId = canReach.indexOf(0);
      if (unreachableId !== -1) recordViol(reachName, 'reachable', reachSpec.claim, unreachableId);
    }
  } catch (err) {
    if (err instanceof AbortExplore) failures.push(err.failure);
    else throw err;
  }

  return { states: nodes.length, edges: totalEdges, truncatedByBound: nodes.filter((n) => n.truncatedByBound).length, stateKeys: new Set(keyToId.keys()), violations, failures, actionStats, terminalStats, initPaths, fieldValues };
}
