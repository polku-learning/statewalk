import { markModel } from './brand.js';
import { DEFAULT_MAX_STATES, checkInvariants, checkStepInvariants, errorMessage, evaluateStateTransitions, expectBool, explore, isHardFailure, listActions, sameStringSet, withSubjectScopes } from './explore.js';
import type { ActionEntry, EvalHooks, HandleScope, SwapFn, UsesHandle } from './explore.js';
import type { CheckFailure, CheckResult, FaultReport, Model, ModelSpec, PropertyViolation, ReplayResult, Trace } from './types.js';
import { canonicalKey, deduplicateParams, formatPath, freezeJson } from './value.js';

export type * from './types.js';

const usesHandles = new WeakMap<object, UsesHandle>();

function resolveSubjects(subjects: Readonly<Record<string, Record<string, unknown>>>): { readonly map: Map<string, UsesHandle>; readonly errors: string[] } {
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

function buildFaultScopes(
  subjectsMap: ReadonlyMap<string, UsesHandle>,
  fault?: { readonly name: string; readonly swap: Readonly<Record<string, (...args: never[]) => unknown>>; readonly baselineCalls?: ReadonlyMap<UsesHandle, ReadonlySet<string>> },
): { readonly scopes: Map<UsesHandle, HandleScope>; readonly errors: readonly string[] } {
  const errors: string[] = [];
  const overridesByHandle = new Map<UsesHandle, Map<string, SwapFn>>();
  for (const swapKey of Object.keys(fault?.swap ?? {})) {
    const dotIdx = swapKey.indexOf('.');
    if (dotIdx <= 0 || dotIdx === swapKey.length - 1) { errors.push(`Fault "${fault!.name}" swap key "${swapKey}" must be qualified as "<subject>.<fn>"`); continue; }
    const subjectName = swapKey.slice(0, dotIdx);
    const fnName = swapKey.slice(dotIdx + 1);
    const handle = subjectsMap.get(subjectName);
    if (handle === undefined) { errors.push(`Fault "${fault!.name}" references unknown subject "${subjectName}"`); continue; }
    if (fault!.baselineCalls !== undefined) {
      if (!fault!.baselineCalls.get(handle)?.has(fnName)) { errors.push(`Fault "${fault!.name}" swap key "${swapKey}" was never called through uses()`); continue; }
    } else if (typeof handle.target[fnName] !== 'function') {
      errors.push(`Fault "${fault!.name}" swap key "${swapKey}" is not a function on subject "${subjectName}"`);
      continue;
    }
    const map = overridesByHandle.get(handle) ?? new Map<string, SwapFn>();
    overridesByHandle.set(handle, map);
    map.set(fnName, fault!.swap[swapKey]! as SwapFn);
  }
  const scopes = new Map<UsesHandle, HandleScope>(Array.from(subjectsMap.values(), (h) => [h, { called: null, overrides: overridesByHandle.get(h) ?? null }]));
  return { scopes, errors };
}

export function uses<T extends Record<string, unknown>>(prodModule: T): T {
  if (typeof prodModule !== 'object' || prodModule === null || Object.getPrototypeOf(prodModule) !== null || (prodModule as Record<PropertyKey, unknown>)[Symbol.toStringTag] !== 'Module') {
    throw new TypeError('uses() expects an ES module namespace object (import * as mod from "...")');
  }
  const scopes: HandleScope[] = [];
  const proxy = new Proxy<Record<string, unknown>>({}, {
    get: (_target, prop): unknown => {
      const value: unknown = Reflect.get(prodModule, prop, prodModule);
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      return (...args: readonly unknown[]): unknown => {
        const active = scopes[scopes.length - 1];
        active?.called?.add(prop);
        return Reflect.apply(active?.overrides?.get(prop) ?? value, prodModule, args);
      };
    },
    has: (_target, prop): boolean => Reflect.has(prodModule, prop),
  });
  usesHandles.set(proxy, { target: prodModule, pushScope: (s) => scopes.push(s), popScope: () => { scopes.pop(); } });
  return proxy as unknown as T;
}

export function model<W>(spec: ModelSpec<W>): Model<W> {
  const m = Object.freeze({ spec });
  markModel(m);
  return m;
}

export function check<W>(m: Model<W>): CheckResult<W> {
  const spec = m.spec;
  const failures: CheckFailure[] = [];
  const declaredProps = new Set<string>();
  if (Object.keys(spec.actions).length === 0) failures.push({ kind: 'soundness', message: 'Model must declare at least one action' });
  for (const group of [spec.invariants, spec.steps, spec.reachable]) {
    for (const name of Object.keys(group ?? {})) {
      if (name === 'deadlock') failures.push({ kind: 'soundness', message: 'Property name "deadlock" is reserved' });
      if (declaredProps.has(name)) failures.push({ kind: 'soundness', message: `Duplicate property name "${name}"` });
      declaredProps.add(name);
    }
  }
  if (declaredProps.size === 0) failures.push({ kind: 'soundness', message: 'Model must declare at least one property (invariants, steps, or reachable)' });
  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  for (const message of subjectErrors) failures.push({ kind: 'soundness', message });
  if (Object.keys(spec.subjects).length === 0) failures.push({ kind: 'soundness', message: 'Model must bind at least one uses() subject' });
  if (failures.length > 0) return { verdict: 'invalid_model', states: 0, edges: 0, truncatedByBound: 0, subjects: {}, violations: [], failures, faults: {} };

  const uniqueHandles = Array.from(new Set(subjectsMap.values()));
  const baselineCalls = new Map<UsesHandle, Set<string>>(uniqueHandles.map((h) => [h, new Set<string>()]));
  const baselineScopes = new Map<UsesHandle, HandleScope>(uniqueHandles.map((h) => [h, { called: baselineCalls.get(h)!, overrides: null }]));
  const emptyScopes = new Map<UsesHandle, HandleScope>(uniqueHandles.map((h) => [h, { called: null, overrides: null }]));

  const base = withSubjectScopes(baselineScopes, () => explore(spec, undefined, false));
  failures.push(...base.failures);

  const subjectCallsSummary: Record<string, readonly string[]> = {};
  for (const [subjectName, handle] of subjectsMap.entries()) {
    const called = Array.from(baselineCalls.get(handle) ?? []).sort();
    subjectCallsSummary[subjectName] = called;
    if (called.length === 0) failures.push({ kind: 'vacuity', message: `Subject "${subjectName}" (uses() module) had 0 invoked functions during exploration` });
  }

  if (!base.failures.some(isHardFailure)) {
    const rev = withSubjectScopes(emptyScopes, () => explore(spec, undefined, true));
    const revHard = rev.failures.filter(isHardFailure);
    if (revHard.length > 0) failures.push(...revHard);
    else if (
      base.states !== rev.states || base.edges !== rev.edges || base.truncatedByBound !== rev.truncatedByBound ||
      !sameStringSet(base.stateKeys, rev.stateKeys) || !sameStringSet(new Set(base.violations.keys()), new Set(rev.violations.keys()))
    ) {
      failures.push({ kind: 'determinism', message: 'Model exploration depends on action evaluation order' });
    }
  }

  const faultReports: Record<string, FaultReport<W>> = {};
  if (!failures.some(isHardFailure)) {
    for (const entry of listActions(spec)) {
      const stats = base.actionStats.get(entry.key)!;
      if (!stats.fired) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" never fired in any reachable state` });
      if (entry.spec.when !== undefined) {
        if (!stats.sawTrue) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" when() was never true` });
        if (!stats.sawFalse) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" when() was never false` });
      }
      if (entry.spec.params !== undefined && !stats.sawMultiParams) failures.push({ kind: 'vacuity', message: `${entry.kind} "${entry.name}" params() never returned >= 2 distinct values` });
    }
    if (spec.terminal !== undefined) {
      if (!base.terminalStats.sawTrue) failures.push({ kind: 'vacuity', message: 'terminal() was never true in any reachable state' });
      if (!base.terminalStats.sawFalse) failures.push({ kind: 'vacuity', message: 'terminal() was never false in any reachable state' });
    }
    for (const [pathKey, segments] of base.initPaths.entries()) {
      if (base.fieldValues.get(pathKey)!.size < 2) failures.push({ kind: 'vacuity', message: `State field "${formatPath(segments)}" never changes value across reachable states` });
    }

    const brokenByAnyFault = new Set<string>();
    for (const faultName of Object.keys(spec.faults)) {
      const faultSpec = spec.faults[faultName]!;
      const built = Object.keys(faultSpec.swap).length === 0 || faultSpec.breaks.length === 0
        ? { scopes: new Map<UsesHandle, HandleScope>(), errors: [`Fault "${faultName}" must specify non-empty swap and breaks`] }
        : buildFaultScopes(subjectsMap, { name: faultName, swap: faultSpec.swap, baselineCalls });
      if (built.errors.length > 0) {
        for (const message of built.errors) failures.push({ kind: 'fault', message });
        faultReports[faultName] = { broken: [], violations: {} };
        continue;
      }
      const faultOutcome = withSubjectScopes(built.scopes, () => explore(spec, faultName, false));
      for (const f of faultOutcome.failures) {
        if (isHardFailure(f)) failures.push({ kind: f.kind, message: `Fault "${faultName}" failed: ${f.message}`, ...(f.trace !== undefined ? { trace: f.trace } : {}) });
      }
      const broken: string[] = [];
      for (const expectedProp of faultSpec.breaks) {
        if (!declaredProps.has(expectedProp) && expectedProp !== 'deadlock') failures.push({ kind: 'fault', message: `Fault "${faultName}" references unknown property "${expectedProp}" in breaks` });
        else if (faultOutcome.violations.has(expectedProp)) { broken.push(expectedProp); brokenByAnyFault.add(expectedProp); }
        else failures.push({ kind: 'fault', property: expectedProp, message: `Fault "${faultName}" did not break expected property "${expectedProp}"` });
      }
      faultReports[faultName] = { broken: broken.sort(), violations: Object.fromEntries(faultOutcome.violations.entries()) as Record<string, PropertyViolation<W>> };
    }
    for (const propName of declaredProps) {
      if (!brokenByAnyFault.has(propName)) failures.push({ kind: 'vacuity', property: propName, message: `Property "${propName}" is not broken by any declared fault` });
    }
  }

  const summary = { states: base.states, edges: base.edges, subjects: subjectCallsSummary, faults: faultReports };
  if (failures.length === 0) {
    return base.truncatedByBound > 0
      ? { ...summary, verdict: 'verified_within_bound', truncatedByBound: base.truncatedByBound, violations: [], failures: [] }
      : { ...summary, verdict: 'verified', truncatedByBound: 0, violations: [], failures: [] };
  }
  const violations = Array.from(base.violations.values());
  return { ...summary, verdict: !failures.some(isHardFailure) && violations.length > 0 ? 'counterexample' : 'invalid_model', truncatedByBound: base.truncatedByBound, violations, failures };
}

function checkReplayReachable<W>(spec: ModelSpec<W>, actions: readonly ActionEntry<W>[], startState: W, hooks: EvalHooks, violated: Set<string>): void {
  const remaining = new Set<string>(Object.keys(spec.reachable ?? {}));
  if (remaining.size === 0) return;
  const maxStates = spec.maxStates ?? DEFAULT_MAX_STATES;
  const queue: W[] = [startState];
  const seen = new Set<string>([canonicalKey(startState)]);
  for (let head = 0; head < queue.length && remaining.size > 0; head += 1) {
    const curr = queue[head]!;
    for (const name of Array.from(remaining)) if (expectBool(spec.reachable![name]!.goal(curr), `Reachable "${name}" goal()`)) remaining.delete(name);
    if (remaining.size === 0) break;
    for (const t of evaluateStateTransitions(spec, actions, curr, canonicalKey(curr), hooks).transitions) {
      if (!seen.has(t.nextKey)) {
        if (seen.size >= maxStates) throw new Error(`Reachable check exceeded maxStates (${maxStates})`);
        seen.add(t.nextKey);
        queue.push(t.nextState);
      }
    }
  }
  for (const name of remaining) violated.add(name);
}

export function replay<W>(m: Model<W>, trace: Trace<W>): ReplayResult<W> {
  const spec = m.spec;
  const { map: subjectsMap, errors: subjectErrors } = resolveSubjects(spec.subjects);
  if (subjectErrors.length > 0) return { status: 'error', finalState: trace.init, violated: [], error: subjectErrors[0]! };
  const faultSpec = trace.fault !== undefined ? spec.faults[trace.fault] : undefined;
  if (trace.fault !== undefined && faultSpec === undefined) return { status: 'error', finalState: trace.init, violated: [], error: `Unknown fault "${trace.fault}"` };
  const built = buildFaultScopes(subjectsMap, trace.fault !== undefined ? { name: trace.fault, swap: faultSpec!.swap } : undefined);
  if (built.errors.length > 0) return { status: 'error', finalState: trace.init, violated: [], error: built.errors[0]! };

  return withSubjectScopes(built.scopes, () => {
    let current: W = trace.init;
    const violated = new Set<string>();
    const errResult = (error: string): ReplayResult<W> => ({ status: 'error', finalState: current, violated: Array.from(violated), error });
    const evalBool = (fn: () => unknown, label: string): boolean => expectBool(fn(), label);
    const onViol = (name: string): void => { violated.add(name); };

    try {
      current = freezeJson(trace.init, 'trace.init');
      const initKey = canonicalKey(current);
      if (!spec.init.some((candidate) => canonicalKey(freezeJson(candidate, 'init')) === initKey)) return errResult('trace.init does not match any model init state');
      if (spec.bound !== undefined && !expectBool(spec.bound(current), 'bound()')) return errResult('trace.init violates bound()');
      checkInvariants(spec, current, evalBool, onViol);

      for (let i = 0; i < trace.steps.length; i += 1) {
        const step = trace.steps[i]!;
        const actionSpec = (step.kind === 'action' ? spec.actions : spec.environment)?.[step.action];
        if (actionSpec === undefined) return errResult(`Step ${i}: unknown ${step.kind} "${step.action}"`);
        if (actionSpec.params === undefined && step.param !== undefined) return errResult(`Step ${i}: unexpected param for parameterless ${step.kind} "${step.action}"`);
        const param = step.param !== undefined ? freezeJson(step.param, `trace.steps[${i}].param`) : undefined;
        if (actionSpec.params !== undefined) {
          if (step.param === undefined) return errResult(`Step ${i}: missing required param for "${step.action}"`);
          const rawParams = actionSpec.params(current);
          if (!Array.isArray(rawParams)) return errResult(`Step ${i}: Action "${step.action}" params() must return an array`);
          if (!deduplicateParams(freezeJson(rawParams, `trace.steps[${i}].params`)).some((p) => canonicalKey(p) === canonicalKey(param))) return errResult(`Step ${i}: param not in params() for "${step.action}"`);
        }
        if (actionSpec.when !== undefined && !expectBool(actionSpec.when(current, param), `Action "${step.action}" when()`)) return errResult(`Step ${i}: ${step.kind} "${step.action}" is not enabled`);
        const next = freezeJson(actionSpec.next(current, param), `trace.steps[${i}].next`);
        if (spec.bound !== undefined && !expectBool(spec.bound(next), 'bound()')) return errResult(`Step ${i}: next state violates bound()`);
        checkStepInvariants(spec, current, step, next, evalBool, onViol);
        current = next;
        checkInvariants(spec, current, evalBool, onViol);
      }

      const actions = listActions(spec);
      const replayHooks: EvalHooks = {
        doubleCheck: false, runGuard: (fn) => fn(), runBool: (fn, label) => expectBool(fn(), label),
        failDeterminism: (label) => { throw new Error(`${label} is non-deterministic`); },
        failSoundness: (message) => { throw new Error(message); },
      };
      try {
        if (evaluateStateTransitions(spec, actions, current, canonicalKey(current), replayHooks).isDeadlock) violated.add('deadlock');
        checkReplayReachable(spec, actions, current, replayHooks, violated);
      } catch (err) { if (violated.size === 0) return errResult(errorMessage(err)); }
      return violated.size === 0 ? { status: 'ok', finalState: current } : { status: 'violated', finalState: current, violated: Array.from(violated) };
    } catch (err) { return errResult(errorMessage(err)); }
  });
}
