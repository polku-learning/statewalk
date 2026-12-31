import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import type { ActionSpec, JsonValue, Model, ModelSpec } from '../dist/index.js';
import * as oracleSub from './fixtures/oracle-subjects.ts';

type NestedConfig = {
  readonly region: string;
  readonly limits: readonly number[];
  readonly flags: { readonly retry: boolean; readonly mode: string };
};

type SharedState = {
  readonly counter: number;
  readonly epoch: number;
  readonly config: NestedConfig;
  readonly tags: readonly string[];
};

function makeConfig(epoch: number): NestedConfig {
  return {
    region: epoch === 0 ? 'us-east' : 'eu-west',
    limits: [epoch + 1, epoch + 2, epoch + 3],
    flags: { retry: epoch === 0, mode: epoch === 0 ? 'fast' : 'safe' },
  };
}

function makeSharedModel(onCheckStep?: (prev: SharedState, next: SharedState) => void): Model<SharedState> {
  const sub = uses(oracleSub);
  return model<SharedState>({
    subjects: { sub },
    init: [{ counter: 0, epoch: 0, config: makeConfig(0), tags: ['alpha', 'beta'] }],
    actions: {
      advance: {
        when: (w) => w.counter < 3,
        next: (w) => ({ ...w, counter: sub.inc(w.counter) }),
      },
      switchEpoch: {
        when: (w) => w.counter === 3,
        next: (w) => {
          const nextEpoch = w.epoch === 0 ? 1 : 0;
          return {
            counter: 0,
            epoch: nextEpoch,
            config: makeConfig(nextEpoch),
            tags: nextEpoch === 0 ? ['alpha', 'beta'] : ['gamma', 'delta'],
          };
        },
      },
    },
    invariants: {
      bounded: {
        claim: 'counter in 0..3 and epoch in 0..1',
        holds: (w) => w.counter >= 0 && w.counter <= 3 && (w.epoch === 0 || w.epoch === 1),
      },
    },
    steps: {
      preserveOrSwitch: {
        claim: 'advance preserves config and tags; switchEpoch resets counter',
        holds: (prev, step, next) => {
          if (step.action === 'advance' && onCheckStep !== undefined) {
            onCheckStep(prev, next);
          }
          return step.action === 'advance' ? next.counter === prev.counter + 1 : next.counter === 0;
        },
      },
    },
    faults: {
      overshoot: {
        swap: { 'sub.inc': (n: number) => n + 10 },
        breaks: ['bounded', 'preserveOrSwitch'],
      },
    },
  });
}

test('Unchanged nested objects and arrays preserve reference identity (===) across check() transitions and replay() steps', () => {
  let observedAdvanceSteps = 0;
  let configMatches = 0;
  let limitsMatches = 0;
  let flagsMatches = 0;
  let tagsMatches = 0;

  const res = check(
    makeSharedModel((prev, next) => {
      observedAdvanceSteps += 1;
      if (next.config === prev.config) configMatches += 1;
      if (next.config.limits === prev.config.limits) limitsMatches += 1;
      if (next.config.flags === prev.config.flags) flagsMatches += 1;
      if (next.tags === prev.tags) tagsMatches += 1;
    }),
  );

  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 8);
  assert.ok(observedAdvanceSteps >= 6);
  assert.equal(configMatches, observedAdvanceSteps);
  assert.equal(limitsMatches, observedAdvanceSteps);
  assert.equal(flagsMatches, observedAdvanceSteps);
  assert.equal(tagsMatches, observedAdvanceSteps);

  const trace = {
    init: { counter: 0, epoch: 0, config: makeConfig(0), tags: ['alpha', 'beta'] },
    steps: [
      { kind: 'action' as const, action: 'advance' },
      { kind: 'action' as const, action: 'advance' },
      { kind: 'action' as const, action: 'advance' },
      { kind: 'action' as const, action: 'switchEpoch' },
      { kind: 'action' as const, action: 'advance' },
      { kind: 'action' as const, action: 'advance' },
    ],
  };

  const rep = replay(makeSharedModel(), trace);
  assert.equal(rep.status, 'ok');
  assert.equal(rep.states.length, 7);

  const s0: SharedState = rep.states[0]!;
  for (const idx of [1, 2, 3]) {
    const si: SharedState = rep.states[idx]!;
    assert.equal(si.config, s0.config);
    assert.equal(si.config.limits, s0.config.limits);
    assert.equal(si.config.flags, s0.config.flags);
    assert.equal(si.tags, s0.tags);
  }

  const s4: SharedState = rep.states[4]!;
  assert.notEqual(s4.config, s0.config);
  assert.notEqual(s4.tags, s0.tags);
  for (const idx of [5, 6]) {
    const si: SharedState = rep.states[idx]!;
    assert.equal(si.config, s4.config);
    assert.equal(si.config.limits, s4.config.limits);
    assert.equal(si.config.flags, s4.config.flags);
    assert.equal(si.tags, s4.tags);
  }
});

test('Externally Object.freeze()d objects are never trusted: mutable children, accessors, symbols, -0, non-JSON, sparse arrays, and cycles behave identically to uncached runs', () => {
  const shallowFrozenWithMutableChild = Object.freeze({
    counter: 0,
    nested: { mutable: 1 },
  });
  const subMutable = uses(oracleSub);
  let sawFrozenNested = false;
  const mutableChildModel = model<{ readonly counter: number; readonly nested: { readonly mutable: number } }>({
    subjects: { sub: subMutable },
    init: [shallowFrozenWithMutableChild],
    actions: {
      step: {
        when: (w) => w.counter < 1,
        next: (w) => {
          sawFrozenNested = Object.isFrozen(w.nested);
          return { counter: subMutable.inc(w.counter), nested: { mutable: w.nested.mutable + 1 } };
        },
      },
      reset: {
        when: (w) => w.counter === 1,
        next: () => shallowFrozenWithMutableChild,
      },
    },
    invariants: {
      ok: { claim: 'counter <= 1', holds: (w) => w.counter <= 1 },
    },
    faults: {
      bad: { swap: { 'sub.inc': () => 5 }, breaks: ['ok'] },
    },
  });
  const mutableRes = check(mutableChildModel);
  assert.equal(mutableRes.verdict, 'verified', JSON.stringify(mutableRes.failures, null, 2));
  assert.equal(sawFrozenNested, true);
  assert.equal(Object.isFrozen(shallowFrozenWithMutableChild.nested), false);

  const frozenWithGetter = Object.freeze(
    Object.defineProperty({ counter: 0 }, 'sneaky', {
      enumerable: true,
      get: () => 42,
    }),
  );
  const subGetter = uses(oracleSub);
  const getterRes = check(
    model<{ readonly counter: number; readonly sneaky: number }>({
      subjects: { sub: subGetter },
      init: [{ counter: 0, sneaky: 1 }],
      actions: {
        step: {
          next: (w) => {
            subGetter.inc(w.counter);
            return frozenWithGetter as unknown as { readonly counter: number; readonly sneaky: number };
          },
        },
      },
      invariants: { ok: { claim: 'true', holds: () => true } },
      faults: {},
    }),
  );
  assert.equal(getterRes.verdict, 'invalid_model');
  assert.ok(getterRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('Accessor property not allowed')));

  const sym = Symbol('hidden');
  const frozenWithSymbol = Object.freeze({ counter: 0, [sym]: 'secret' });
  const subSym = uses(oracleSub);
  const symRes = check(
    model<{ readonly counter: number }>({
      subjects: { sub: subSym },
      init: [frozenWithSymbol],
      actions: {
        step: { next: (w) => ({ counter: subSym.inc(w.counter) }) },
      },
      invariants: { ok: { claim: 'true', holds: () => true } },
      faults: {},
    }),
  );
  assert.equal(symRes.verdict, 'invalid_model');
  assert.ok(symRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('Symbol property not allowed')));

  const frozenWithNegZero = Object.freeze({ counter: -0, nested: Object.freeze({ v: -0 }) });
  const subNegZero = uses(oracleSub);
  let sawNormalizedZero = false;
  const negZeroModel = model<{ readonly counter: number; readonly nested: { readonly v: number } }>({
    subjects: { sub: subNegZero },
    init: [frozenWithNegZero],
    actions: {
      inc: {
        when: (w) => w.counter === 0,
        next: (w) => ({ counter: subNegZero.inc(w.counter), nested: { v: 1 } }),
      },
      reset: {
        when: (w) => w.counter === 1,
        next: () => frozenWithNegZero,
      },
    },
    invariants: {
      noNegZero: {
        claim: 'no -0 values remain',
        holds: (w) => {
          if (w.counter === 0) {
            sawNormalizedZero = !Object.is(w.counter, -0) && !Object.is(w.nested.v, -0);
          }
          return !Object.is(w.counter, -0) && !Object.is(w.nested.v, -0) && w.counter <= 1;
        },
      },
    },
    faults: {
      overflow: { swap: { 'sub.inc': () => 9 }, breaks: ['noNegZero'] },
    },
  });
  const negZeroRes = check(negZeroModel);
  assert.equal(negZeroRes.verdict, 'verified', JSON.stringify(negZeroRes.failures, null, 2));
  assert.equal(sawNormalizedZero, true);

  const frozenWithNaN = Object.freeze({ counter: 0, bad: Number.NaN });
  const subNaN = uses(oracleSub);
  const nanRes = check(
    model<{ readonly counter: number; readonly bad: number }>({
      subjects: { sub: subNaN },
      init: [frozenWithNaN],
      actions: { step: { next: (w) => ({ counter: subNaN.inc(w.counter), bad: 0 }) } },
      invariants: { ok: { claim: 'true', holds: () => true } },
      faults: {},
    }),
  );
  assert.equal(nanRes.verdict, 'invalid_model');
  assert.ok(nanRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('Non-finite number')));

  const frozenWithDate = Object.freeze({ counter: 0, at: new Date(0) });
  const subDate = uses(oracleSub);
  const dateRes = check(
    model<{ readonly counter: number; readonly at: JsonValue }>({
      subjects: { sub: subDate },
      init: [frozenWithDate as unknown as { readonly counter: number; readonly at: JsonValue }],
      actions: { step: { next: (w) => ({ counter: subDate.inc(w.counter), at: null }) } },
      invariants: { ok: { claim: 'true', holds: () => true } },
      faults: {},
    }),
  );
  assert.equal(dateRes.verdict, 'invalid_model');
  assert.ok(dateRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('Non-JSON value')));

  const sparse = new Array<number>(2);
  sparse[0] = 1;
  Object.freeze(sparse);
  const subSparse = uses(oracleSub);
  const sparseRes = check(
    model<{ readonly arr: readonly number[] }>({
      subjects: { sub: subSparse },
      init: [{ arr: sparse }],
      actions: { step: { next: (w) => ({ arr: [subSparse.inc(w.arr[0]!)] }) } },
      invariants: { ok: { claim: 'true', holds: () => true } },
      faults: {},
    }),
  );
  assert.equal(sparseRes.verdict, 'invalid_model');
  assert.ok(sparseRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('Sparse array hole')));

  const cyclic: Record<string, unknown> = { counter: 0 };
  cyclic['self'] = cyclic;
  Object.freeze(cyclic);
  const subCycle = uses(oracleSub);
  const cycleRes = check(
    model<{ readonly counter: number }>({
      subjects: { sub: subCycle },
      init: [cyclic as unknown as { readonly counter: number }],
      actions: { step: { next: (w) => ({ counter: subCycle.inc(w.counter) }) } },
      invariants: { ok: { claim: 'true', holds: () => true } },
      faults: {},
    }),
  );
  assert.equal(cycleRes.verdict, 'invalid_model');
  assert.ok(cycleRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('Circular reference')));

  const replayGetter = replay(makeSharedModel(), {
    init: frozenWithGetter as unknown as SharedState,
    steps: [],
  });
  assert.equal(replayGetter.status, 'error');
  assert.ok(replayGetter.error.includes('Accessor property not allowed'));

  const repA = replay(makeSharedModel(), {
    init: { counter: 0, epoch: 0, config: makeConfig(0), tags: ['alpha', 'beta'] },
    steps: [{ kind: 'action', action: 'advance' }],
  });
  const repB = replay(makeSharedModel(), {
    init: repA.states[0]!,
    steps: [{ kind: 'action', action: 'advance' }],
  });
  assert.equal(repA.status, 'ok');
  assert.equal(repB.status, 'ok');
  assert.notEqual(repB.states[0]!.config, repA.states[0]!.config);
  assert.equal(repB.states[1]!.config, repB.states[0]!.config);
});

type DiffState = {
  readonly x: number;
  readonly y: number;
  readonly payload: { readonly items: readonly number[]; readonly meta: { readonly label: string } };
};

function uncachedOracle(spec: ModelSpec<DiffState>): {
  readonly verdict: 'verified' | 'verified_within_bound' | 'counterexample';
  readonly states: number;
  readonly edges: number;
  readonly violationSteps: ReadonlyMap<string, number>;
} {
  const canonical = (v: unknown): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(Object.is(v, -0) ? 0 : v);
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  };
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const actions = [
    ...Object.entries(spec.actions).map(([name, a]) => ({ name, kind: 'action' as const, a })),
    ...Object.entries(spec.environment ?? {}).map(([name, a]) => ({ name, kind: 'environment' as const, a })),
  ];
  const nodes: Array<{ state: DiffState; depth: number; inEdges: number[] }> = [];
  const seen = new Map<string, number>();
  const violationSteps = new Map<string, number>();
  let edges = 0;
  let truncated = 0;

  const visit = (raw: DiffState, depth: number): number => {
    const state = clone(raw);
    const k = canonical(state);
    const existing = seen.get(k);
    if (existing !== undefined) return existing;
    const id = nodes.length;
    nodes.push({ state, depth, inEdges: [] });
    seen.set(k, id);
    for (const [name, inv] of Object.entries(spec.invariants)) {
      if (!inv.holds(state) && !violationSteps.has(name)) violationSteps.set(name, depth);
    }
    return id;
  };

  for (const initState of spec.init) visit(initState, 0);
  for (let i = 0; i < nodes.length; i += 1) {
    const u = nodes[i]!;
    const uKey = canonical(u.state);
    let hasOut = false;
    let nodeTruncated = false;
    for (const { name, kind, a } of actions) {
      const params = a.params ? a.params(u.state) : [undefined];
      for (const p of params) {
        if (a.when && !a.when(u.state, p)) continue;
        const next = clone(a.next(u.state, p));
        if (spec.bound && !spec.bound(next)) {
          nodeTruncated = true;
          continue;
        }
        edges += 1;
        const step = a.params ? { action: name, kind, param: p as never } : { action: name, kind };
        for (const [sName, sInv] of Object.entries(spec.steps ?? {})) {
          if (!sInv.holds(u.state, step, next) && !violationSteps.has(sName)) violationSteps.set(sName, u.depth + 1);
        }
        const target = visit(next, u.depth + 1);
        if (canonical(next) !== uKey) {
          hasOut = true;
          nodes[target]!.inEdges.push(i);
        }
      }
    }
    if (nodeTruncated) truncated += 1;
    if (!hasOut && !nodeTruncated && !(spec.terminal && spec.terminal(u.state)) && !violationSteps.has('deadlock')) {
      violationSteps.set('deadlock', u.depth);
    }
  }

  for (const [rName, rSpec] of Object.entries(spec.reachable ?? {})) {
    const good = new Set<number>();
    const q: number[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      if (rSpec.goal(nodes[i]!.state)) {
        good.add(i);
        q.push(i);
      }
    }
    for (let h = 0; h < q.length; h += 1) {
      for (const prev of nodes[q[h]!]!.inEdges) {
        if (!good.has(prev)) {
          good.add(prev);
          q.push(prev);
        }
      }
    }
    const badIdx = nodes.findIndex((_, idx) => !good.has(idx));
    if (badIdx !== -1 && !violationSteps.has(rName)) violationSteps.set(rName, nodes[badIdx]!.depth);
  }

  const verdict = violationSteps.size > 0 ? 'counterexample' : truncated > 0 ? 'verified_within_bound' : 'verified';
  return { verdict, states: nodes.length, edges, violationSteps };
}

function reverseSpec(spec: ModelSpec<DiffState>): ModelSpec<DiffState> {
  const revActions: Record<string, ActionSpec<DiffState>> = {};
  for (const [k, v] of Object.entries(spec.actions).reverse()) {
    revActions[k] = v;
  }
  return { ...spec, actions: revActions };
}

test('Differential and metamorphic checks match uncached reference oracle across verified, bounded, and counterexample models with unchanged frozen subtrees', () => {
  const makeDiffCases = (): readonly { readonly name: string; readonly build: () => ModelSpec<DiffState> }[] => [
    {
      name: 'verified grid with unchanged payload across x/y moves',
      build: () => {
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ x: 0, y: 0, payload: { items: [1, 2, 3], meta: { label: 'init' } } }],
          actions: {
            incX: {
              params: () => [1, 2] as const,
              when: (w, d) => w.x + (d as number) <= 3,
              next: (w, d) => ({ ...w, x: sub.inc(w.x, d as number) }),
            },
            incY: {
              when: (w) => w.y < 2,
              next: (w) => ({ ...w, y: sub.inc(w.y) }),
            },
            reset: {
              when: (w) => w.x === 3 && w.y === 2,
              next: (w) => ({
                x: 0,
                y: 0,
                payload: w.payload.meta.label === 'init'
                  ? { items: [4, 5], meta: { label: 'flipped' } }
                  : { items: [1, 2, 3], meta: { label: 'init' } },
              }),
            },
          },
          invariants: {
            inGrid: { claim: 'x in 0..3 and y in 0..2', holds: (w) => w.x >= 0 && w.x <= 3 && w.y >= 0 && w.y <= 2 },
          },
          reachable: {
            origin: { claim: 'can return to (0, 0)', goal: (w) => w.x === 0 && w.y === 0 },
          },
          faults: {
            overshootX: { swap: { 'sub.inc': (n: number, d = 1) => n + d + 10 }, breaks: ['inGrid', 'origin'] },
          },
        };
      },
    },
    {
      name: 'counterexample with invariant and step violations preserving nested payload',
      build: () => {
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ x: 0, y: 0, payload: { items: [10, 20], meta: { label: 'shared' } } }],
          actions: {
            walk: {
              when: (w) => w.x < 4,
              next: (w) => ({ ...w, x: sub.inc(w.x) }),
            },
            jump: {
              when: (w) => w.x === 1 && w.y === 0,
              next: (w) => ({ ...w, x: sub.jump3(w.x), y: 1 }),
            },
          },
          terminal: (w) => w.x === 4,
          invariants: {
            maxThree: { claim: 'x <= 3', holds: (w) => w.x <= 3 },
          },
          steps: {
            smallStep: { claim: 'dx <= 1', holds: (prev, _s, next) => next.x - prev.x <= 1 },
          },
          faults: {},
        };
      },
    },
  ];

  for (const tc of makeDiffCases()) {
    const expected = uncachedOracle(tc.build());
    const actual = check(model(tc.build()));
    const reversed = check(model(reverseSpec(tc.build())));

    assert.equal(actual.verdict, expected.verdict, `${tc.name}: verdict`);
    assert.equal(actual.states, expected.states, `${tc.name}: states`);
    assert.equal(actual.edges, expected.edges, `${tc.name}: edges`);
    assert.equal(actual.violations.length, expected.violationSteps.size, `${tc.name}: violation count`);

    assert.equal(reversed.verdict, actual.verdict, `${tc.name}: reversed verdict`);
    assert.equal(reversed.states, actual.states, `${tc.name}: reversed states`);
    assert.equal(reversed.edges, actual.edges, `${tc.name}: reversed edges`);

    for (const v of actual.violations) {
      assert.equal(v.trace.steps.length, expected.violationSteps.get(v.property), `${tc.name}: ${v.property} trace len`);
      const rep = replay(model(tc.build()), v.trace);
      assert.equal(rep.status, 'violated');
      assert.ok(rep.violated.includes(v.property));
    }
  }
});

test('Discarded visited, self-loop, and bound-pruned transitions do not insert transient objects into frozenKeys while accepted transitions preserve === identity', () => {
  type DeferredState = {
    readonly x: number;
    readonly box: { readonly v: number };
    readonly shared: { readonly tag: string };
  };

  const sub = uses(oracleSub);
  const visitedNextBoxes = new Set<object>();
  const selfLoopNextBoxes = new Set<object>();
  const boundPrunedBoxes = new Set<object>();
  let capturedVisitedBox: { readonly v: number } | undefined = undefined;
  let reusedCapturedVisitedBox = false;
  let observedAcceptedSharedMatches = 0;
  let observedAcceptedTransitions = 0;

  const deferredModel = model<DeferredState>({
    subjects: { sub },
    init: [{ x: 0, box: { v: 0 }, shared: { tag: 'keep' } }],
    bound: (w) => {
      if (w.x > 3) {
        boundPrunedBoxes.add(w.box);
        return false;
      }
      return true;
    },
    actions: {
      stepOne: {
        when: (w) => w.x === 0,
        next: (w) => ({ x: sub.inc(w.x), box: { v: 1 }, shared: w.shared }),
      },
      revisitZero: {
        when: (w) => w.x === 1,
        next: (w) => ({ x: 0, box: { v: 0 }, shared: w.shared }),
      },
      stayOne: {
        when: (w) => w.x >= 1,
        next: (w) => ({ x: 1, box: { v: 1 }, shared: w.shared }),
      },
      overflowBound: {
        when: (w) => w.x >= 1,
        next: (w) =>
          w.x === 2
            ? { x: 4, box: { v: 4 }, shared: w.shared }
            : { x: 0, box: { v: 0 }, shared: w.shared },
      },
      stepTwo: {
        when: (w) => w.x === 1,
        next: (w) => ({
          x: sub.inc(w.x),
          box: capturedVisitedBox !== undefined ? capturedVisitedBox : { v: 0 },
          shared: w.shared,
        }),
      },
      flipShared: {
        when: (w) => w.x === 2,
        next: (w) => ({
          x: 0,
          box: { v: 0 },
          shared: w.shared.tag === 'keep' ? { tag: 'alt' } : { tag: 'keep' },
        }),
      },
    },
    invariants: {
      inRange: {
        claim: 'x in 0..2',
        holds: (w) => w.x >= 0 && w.x <= 2,
      },
    },
    steps: {
      trackSharing: {
        claim: 'step keeps x in 0..2',
        holds: (prev, step, next) => {
          if (step.action === 'revisitZero') {
            visitedNextBoxes.add(next.box);
            if (capturedVisitedBox === undefined) {
              capturedVisitedBox = next.box;
            }
          }
          if (step.action === 'stayOne' && prev.x === 1) {
            selfLoopNextBoxes.add(next.box);
          }
          if (step.action === 'stepOne' || step.action === 'stepTwo') {
            observedAcceptedTransitions += 1;
            if (next.shared === prev.shared) {
              observedAcceptedSharedMatches += 1;
            }
          }
          if (step.action === 'stepTwo' && capturedVisitedBox !== undefined && next.box === capturedVisitedBox) {
            reusedCapturedVisitedBox = true;
          }
          return next.x >= 0 && next.x <= 2;
        },
      },
    },
    faults: {
      overshoot: {
        swap: { 'sub.inc': (n: number) => n + 3 },
        breaks: ['inRange', 'trackSharing'],
      },
    },
  });

  const cachedObjects = new Set<object>();
  let unfrozenGetCalls = 0;
  const origGet = WeakMap.prototype.get;
  const origSet = WeakMap.prototype.set;

  WeakMap.prototype.get = function get(this: WeakMap<object, unknown>, key: object): unknown {
    if (key !== sub && !Object.isFrozen(key)) {
      unfrozenGetCalls += 1;
    }
    return origGet.call(this, key);
  };
  WeakMap.prototype.set = function set(this: WeakMap<object, unknown>, key: object, value: unknown): WeakMap<object, unknown> {
    cachedObjects.add(key);
    return origSet.call(this, key, value);
  };

  let res: ReturnType<typeof check<DeferredState>>;
  try {
    res = check(deferredModel);
  } finally {
    WeakMap.prototype.get = origGet;
    WeakMap.prototype.set = origSet;
  }

  assert.equal(res.verdict, 'verified_within_bound', JSON.stringify(res.failures, null, 2));
  assert.ok(visitedNextBoxes.size > 0);
  assert.ok(selfLoopNextBoxes.size > 0);
  assert.ok(boundPrunedBoxes.size > 0);
  assert.equal(unfrozenGetCalls, 0);
  for (const box of visitedNextBoxes) {
    assert.equal(cachedObjects.has(box), false);
  }
  for (const box of selfLoopNextBoxes) {
    assert.equal(cachedObjects.has(box), false);
  }
  for (const box of boundPrunedBoxes) {
    assert.equal(cachedObjects.has(box), false);
  }
  assert.equal(reusedCapturedVisitedBox, false);
  assert.ok(observedAcceptedTransitions >= 2);
  assert.equal(observedAcceptedSharedMatches, observedAcceptedTransitions);

  let replayUnfrozenGetCalls = 0;
  WeakMap.prototype.get = function get(this: WeakMap<object, unknown>, key: object): unknown {
    if (key !== sub && !Object.isFrozen(key)) {
      replayUnfrozenGetCalls += 1;
    }
    return origGet.call(this, key);
  };
  let rep: ReturnType<typeof replay<DeferredState>>;
  try {
    rep = replay(deferredModel, {
      init: { x: 0, box: { v: 0 }, shared: { tag: 'keep' } },
      steps: [
        { kind: 'action', action: 'stepOne' },
        { kind: 'action', action: 'stepTwo' },
      ],
    });
  } finally {
    WeakMap.prototype.get = origGet;
  }

  assert.equal(rep.status, 'ok');
  assert.equal(replayUnfrozenGetCalls, 0);
  assert.equal(rep.states.length, 3);
  assert.equal(rep.states[1]!.shared, rep.states[0]!.shared);
  assert.equal(rep.states[2]!.shared, rep.states[0]!.shared);
});

