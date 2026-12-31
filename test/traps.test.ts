import assert from 'node:assert/strict';
import test from 'node:test';
import { isModel } from '../dist/brand.js';
import { check, model, replay, uses } from '../dist/index.js';
import type { JsonValue } from '../dist/index.js';
import * as counterProd from './fixtures/counter-prod.ts';
import * as orderSwapProd from './fixtures/order-swap-prod.ts';

test('Pre-exploration invalidity returns invalid_model immediately with 0 explored states and no fake deadlock', () => {
  const prod = uses(counterProd);

  const invalidModels = [
    model({
      subjects: { counter: prod },
      init: [{ x: 0 }],
      actions: {},
      invariants: { ok: { claim: 'ok', holds: () => true } },
      faults: {},
    }),
    model({
      subjects: { counter: prod },
      init: [{ x: 0 }],
      actions: { step: { when: (w) => w.x < 1, next: (w) => ({ x: prod.inc(w.x) }) } },
      invariants: {},
      terminal: (w) => w.x === 1,
      faults: {},
    }),
    model({
      subjects: { counter: prod },
      init: [{ x: 0 }],
      actions: { step: { when: (w) => w.x < 1, next: (w) => ({ x: prod.inc(w.x) }) } },
      invariants: { deadlock: { claim: 'reserved', holds: () => true } },
      terminal: (w) => w.x === 1,
      faults: {},
    }),
    model({
      subjects: {},
      init: [{ x: 0 }],
      actions: { step: { when: (w) => w.x < 1, next: (w) => ({ x: w.x + 1 }) } },
      invariants: { ok: { claim: 'ok', holds: () => true } },
      terminal: (w) => w.x === 1,
      faults: {},
    }),
  ];

  for (const m of invalidModels) {
    const res = check(m);
    assert.equal(res.verdict, 'invalid_model');
    assert.equal(res.states, 0);
    assert.equal(res.violations.length, 0);
    assert.ok(res.failures.some((f) => f.kind === 'soundness'));
  }

  const mBareSwap = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: { step: { when: (w) => w.n < 1, next: (w) => ({ n: prod.inc(w.n) }) } },
    invariants: { ok: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { bare: { swap: { inc: (n: number) => n + 5 }, breaks: ['ok'] } },
  });
  const rBare = check(mBareSwap);
  assert.equal(rBare.verdict, 'invalid_model');
  assert.ok(rBare.failures.some((f) => f.kind === 'fault'));
});

test('replay() rejects unexpected params, rejects non-boolean predicates, and surfaces error while preserving violated when later when() throws', () => {
  const prod = uses(counterProd);

  const mBase = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });

  const unexpectedParam = replay(mBase, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step', param: 1 }],
  });
  assert.equal(unexpectedParam.status, 'error');

  const nonBoolModels = [
    model({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: { step: { when: () => ('yes' as unknown as boolean), next: (w) => ({ n: prod.inc(w.n) }) } },
      invariants: { ok: { claim: 'ok', holds: () => true } },
      faults: {},
    }),
    model({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: { step: { next: (w) => ({ n: prod.inc(w.n) }) } },
      invariants: { ok: { claim: 'ok', holds: () => (1 as unknown as boolean) } },
      faults: {},
    }),
    model({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: { step: { next: (w) => ({ n: prod.inc(w.n) }) } },
      bound: () => (1 as unknown as boolean),
      invariants: { ok: { claim: 'ok', holds: () => true } },
      faults: {},
    }),
    model({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: { step: { when: () => false, next: (w) => ({ n: prod.inc(w.n) }) } },
      terminal: () => (0 as unknown as boolean),
      invariants: { ok: { claim: 'ok', holds: () => true } },
      faults: {},
    }),
  ];

  for (const m of nonBoolModels) {
    const r = replay(m, { init: { n: 0 }, steps: m.spec.actions['step']!.when ? [{ kind: 'action', action: 'step' }] : [] });
    if (r.status !== 'error') {
      const r0 = replay(m, { init: { n: 0 }, steps: [] });
      assert.equal(r0.status, 'error');
    }
  }

  const mThrowAfterViol = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      breakIt: {
        when: (w) => w.n === 0,
        next: (w) => ({ n: prod.inc(w.n) + 10 }),
      },
      fragile: {
        when: (w) => {
          if (w.n > 5) throw new Error('corrupted state');
          return false;
        },
        next: (w) => w,
      },
    },
    invariants: { bounded: { claim: 'n <= 5', holds: (w) => w.n <= 5 } },
    faults: {},
  });
  const rPreserved = replay(mThrowAfterViol, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'breakIt' }],
  });
  assert.equal(rPreserved.status, 'error');
  assert.equal(rPreserved.failedStep, undefined);
  assert.match(rPreserved.error, /corrupted state/);
  assert.ok(rPreserved.violated.includes('bounded'));

  const mWithEnv = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    environment: {
      tick: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: w.n }),
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });

  for (const protoKey of ['toString', 'constructor', 'valueOf', '__proto__']) {
    const rFault = replay(mWithEnv, { init: { n: 0 }, steps: [], fault: protoKey });
    assert.equal(rFault.status, 'error');
    assert.match(rFault.error, /Unknown fault/);
    const rAction = replay(mWithEnv, { init: { n: 0 }, steps: [{ kind: 'action', action: protoKey }] });
    assert.equal(rAction.status, 'error');
    assert.match(rAction.error, /unknown action/);
    const rEnv = replay(mWithEnv, { init: { n: 0 }, steps: [{ kind: 'environment', action: protoKey }] });
    assert.equal(rEnv.status, 'error');
    assert.match(rEnv.error, /unknown environment/);
  }

  for (const badKind of ['bogus', '', '__proto__']) {
    const rBadKind = replay(mWithEnv, {
      init: { n: 0 },
      steps: [{ kind: badKind as unknown as 'action', action: 'tick' }],
    });
    assert.equal(rBadKind.status, 'error');
    assert.match(rBadKind.error, /invalid step kind/);
  }

  const mNegZero = model<{ readonly n: number; readonly arr: readonly number[]; readonly nested: { readonly v: number } }>({
    subjects: { counter: prod },
    init: [{ n: -0, arr: [-0], nested: { v: -0 } }],
    actions: {
      step: {
        params: () => [-0, 1],
        when: (w) => w.n < 2,
        next: (w, delta: number) =>
          Object.is(delta, -0)
            ? { n: 99, arr: [99], nested: { v: 99 } }
            : delta === 0
              ? { n: -0, arr: [-0], nested: { v: -0 } }
              : { n: prod.inc(w.n), arr: [1], nested: { v: 1 } },
      },
    },
    invariants: {
      noNegZero: {
        claim: 'no -0 values and n <= 2',
        holds: (w) => !Object.is(w.n, -0) && !Object.is(w.arr[0], -0) && !Object.is(w.nested.v, -0) && w.n <= 2,
      },
    },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['noNegZero'] } },
  });

  const rNegZero = check(mNegZero);
  assert.equal(rNegZero.verdict, 'verified', JSON.stringify(rNegZero.failures, null, 2));
  const negZeroFaultTrace = rNegZero.faults['overflow']!.violations['noNegZero']!.trace;
  assert.equal(Object.is(negZeroFaultTrace.init.n, 0), true);
  assert.equal(Object.is(negZeroFaultTrace.init.arr[0], 0), true);
  assert.equal(Object.is(negZeroFaultTrace.init.nested.v, 0), true);
  const rNegZeroJson = replay(mNegZero, JSON.parse(JSON.stringify(negZeroFaultTrace)));
  assert.equal(rNegZeroJson.status, 'violated');
  assert.ok(rNegZeroJson.violated.includes('noNegZero'));

  const rNegZeroReplay = replay(mNegZero, {
    init: { n: -0, arr: [-0], nested: { v: -0 } },
    steps: [{ kind: 'action', action: 'step', param: -0 }],
  });
  assert.equal(rNegZeroReplay.status, 'ok');
  assert.equal(Object.is(rNegZeroReplay.finalState.n, 0), true);
  assert.equal(Object.is(rNegZeroReplay.finalState.arr[0], 0), true);
  assert.equal(Object.is(rNegZeroReplay.finalState.nested.v, 0), true);
});

test('Purity, non-JSON soundness, dot-in-key leaf path separation, __proto__ safety, and WeakSet isModel brand', () => {
  const prod = uses(counterProd);

  const mMutate = model<{ readonly items: number[] }>({
    subjects: { counter: prod },
    init: [{ items: [] }],
    actions: {
      push: {
        when: (w) => w.items.length < 2,
        next: (w) => {
          w.items.push(prod.inc(0));
          return w;
        },
      },
    },
    invariants: { small: { claim: 'length <= 2', holds: (w) => w.items.length <= 2 } },
    terminal: (w) => w.items.length === 2,
    faults: {},
  });
  const rMutate = check(mMutate);
  assert.equal(rMutate.verdict, 'invalid_model');
  assert.ok(rMutate.failures.some((f) => f.kind === 'purity'));

  const circular: Record<string, unknown> = { a: 1 };
  circular['self'] = circular;
  const badInits: readonly unknown[] = [
    { v: Number.NaN },
    { v: Number.POSITIVE_INFINITY },
    { v: new Date() },
    { v: new Map() },
    { v: new Set() },
    { v: [undefined] },
    { v: () => 1 },
    circular,
  ];
  for (const bad of badInits) {
    const rBad = check(
      model({
        subjects: { counter: prod },
        init: [bad as unknown as JsonValue],
        actions: { noop: { next: (w) => w } },
        invariants: { ok: { claim: 'ok', holds: () => true } },
        faults: {},
      }),
    );
    assert.equal(rBad.verdict, 'invalid_model');
    assert.ok(rBad.failures.some((f) => f.kind === 'soundness'));
  }

  const mDotCollision = model({
    subjects: { counter: prod },
    init: [{ 'a.b': { c: 0 }, a: { 'b.c': 0 } }],
    actions: {
      step: {
        when: (w) => w['a.b'].c < 1,
        next: (w) => ({ ...w, 'a.b': { c: prod.inc(w['a.b'].c) } }),
      },
    },
    invariants: { ok: { claim: 'c <= 1', holds: (w) => w['a.b'].c <= 1 } },
    terminal: (w) => w['a.b'].c === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['ok'] } },
  });
  const rDot = check(mDotCollision);
  assert.equal(rDot.verdict, 'invalid_model');
  assert.ok(rDot.failures.some((f) => f.kind === 'vacuity'));

  const protoInit = JSON.parse('{"__proto__":{"v":0}}') as Record<string, { readonly v: number }>;
  const mProto = model({
    subjects: { counter: prod },
    init: [protoInit],
    actions: {
      step: {
        when: (w) => w['__proto__']!.v < 1,
        next: (w) => JSON.parse(`{"__proto__":{"v":${prod.inc(w['__proto__']!.v)}}}`) as Record<string, { readonly v: number }>,
      },
    },
    invariants: { bounded: { claim: 'v <= 1', holds: (w) => w['__proto__']!.v <= 1 } },
    terminal: (w) => w['__proto__']!.v === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rProto = check(mProto);
  assert.equal(rProto.verdict, 'verified', JSON.stringify(rProto.failures, null, 2));
  assert.equal(Object.prototype.hasOwnProperty.call(rProto.faults['overflow']!.violations['bounded']!.trace.init, '__proto__'), true);

  const duckFake = { spec: { subjects: {}, init: [], actions: {}, invariants: {}, faults: {} } };
  assert.equal(isModel(mProto), true);
  assert.equal(isModel(duckFake), false);
});

test('Single-pass descriptor freeze rejects getter smuggling in next(), accessors in init/params/arrays/replay, and preserves DAGs', () => {
  const prod = uses(counterProd);

  const makeSmugglingGetter = (): Record<string, unknown> => {
    let reads = 0;
    return Object.defineProperty({}, 'smuggled', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 1 : Number.NaN;
      },
    });
  };

  const mNextGetter = model<{ readonly n: number; readonly extra?: Record<string, unknown> }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n), extra: makeSmugglingGetter() }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rNextGetter = check(mNextGetter);
  assert.equal(rNextGetter.verdict, 'invalid_model');
  assert.ok(rNextGetter.failures.some((f) => f.kind === 'soundness'));

  const getterInit = Object.defineProperty({}, 'n', {
    enumerable: true,
    get: () => 0,
  }) as { readonly n: number };
  const mInitGetter = model({
    subjects: { counter: prod },
    init: [getterInit],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rInitGetter = check(mInitGetter);
  assert.equal(rInitGetter.verdict, 'invalid_model');
  assert.ok(rInitGetter.failures.some((f) => f.kind === 'soundness'));

  const mParamsGetter = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        params: () => [
          Object.defineProperty({}, 'delta', { enumerable: true, get: () => 1 }),
          Object.defineProperty({}, 'delta', { enumerable: true, get: () => 2 }),
        ],
        when: (w) => w.n === 0,
        next: (w, p) => {
          const delta = (p as { readonly delta: number }).delta;
          return { n: prod.inc(w.n) + delta - 1 };
        },
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n > 0,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rParamsGetter = check(mParamsGetter);
  assert.equal(rParamsGetter.verdict, 'invalid_model');
  assert.ok(rParamsGetter.failures.some((f) => f.kind === 'soundness'));

  const makeArrayAccessor = (): readonly number[] => {
    let reads = 0;
    const arr = [0];
    Object.defineProperty(arr, '0', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 1 : Number.NaN;
      },
    });
    return arr;
  };
  const mArrayAccessor = model<{ readonly n: number; readonly items?: readonly number[] }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n), items: makeArrayAccessor() }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rArrayAccessor = check(mArrayAccessor);
  assert.equal(rArrayAccessor.verdict, 'invalid_model');
  assert.ok(rArrayAccessor.failures.some((f) => f.kind === 'soundness'));

  const mReplayBase = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        params: () => [{ delta: 1 }, { delta: 2 }],
        when: (w) => w.n === 0,
        next: (w, p) => ({ n: prod.inc(w.n) + (p as { readonly delta: number }).delta - 1 }),
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n > 0,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });

  const replayInitGetter = Object.defineProperty({}, 'n', {
    enumerable: true,
    get: () => 0,
  }) as { readonly n: number };
  const rReplayInit = replay(mReplayBase, { init: replayInitGetter, steps: [] });
  assert.equal(rReplayInit.status, 'error');

  const replayParamGetter = Object.defineProperty({}, 'delta', {
    enumerable: true,
    get: () => 1,
  });
  const rReplayParam = replay(mReplayBase, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step', param: replayParamGetter }],
  });
  assert.equal(rReplayParam.status, 'error');

  const shared = { v: 0 };
  const mDag = model<{ readonly a: { readonly v: number }; readonly b: { readonly v: number } }>({
    subjects: { counter: prod },
    init: [{ a: shared, b: shared }],
    actions: {
      step: {
        when: (w) => w.a.v < 1,
        next: (w) => {
          const nextShared = { v: prod.inc(w.a.v) };
          return { a: nextShared, b: nextShared };
        },
      },
    },
    invariants: { bounded: { claim: 'v <= 1', holds: (w) => w.a.v <= 1 && w.b.v <= 1 } },
    terminal: (w) => w.a.v === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rDag = check(mDag);
  assert.equal(rDag.verdict, 'verified', JSON.stringify(rDag.failures, null, 2));
});


test('StepInfo and nested step.param are frozen in both check() and replay(), and replay() strips extra step properties', () => {
  const prod = uses(counterProd);

  const mMutateAction = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    steps: {
      corruptAction: {
        claim: 'step.action cannot be mutated',
        holds: (_prev, step) => {
          (step as { action: string }).action = 'CORRUPTED';
          return true;
        },
      },
    },
    terminal: (w) => w.n === 1,
    faults: {},
  });

  const checkMutateAction = check(mMutateAction);
  assert.equal(checkMutateAction.verdict, 'invalid_model');
  assert.ok(checkMutateAction.failures.some((f) => f.kind === 'purity'));

  const callerActionStep = { kind: 'action' as const, action: 'step' };
  const replayMutateAction = replay(mMutateAction, {
    init: { n: 0 },
    steps: [callerActionStep],
  });
  assert.equal(replayMutateAction.status, 'error');
  assert.equal(callerActionStep.action, 'step');

  const mMutateParam = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      add: {
        params: () => [{ nested: { d: 1 } }, { nested: { d: 2 } }],
        when: (w) => w.n === 0,
        next: (w, p) => {
          const param = p as { readonly nested: { readonly d: number } };
          return { n: prod.inc(w.n) + param.nested.d };
        },
      },
    },
    invariants: { bounded: { claim: 'n <= 3', holds: (w) => w.n <= 3 } },
    steps: {
      corruptParam: {
        claim: 'nested step.param cannot be mutated',
        holds: (_prev, step) => {
          (step.param as { nested: { d: number } }).nested.d = 999;
          return true;
        },
      },
    },
    terminal: (w) => w.n > 0,
    faults: {},
  });

  const checkMutateParam = check(mMutateParam);
  assert.equal(checkMutateParam.verdict, 'invalid_model');
  assert.ok(checkMutateParam.failures.some((f) => f.kind === 'purity'));

  const callerParam = { nested: { d: 1 } };
  const callerParamStep = { kind: 'action' as const, action: 'add', param: callerParam };
  const replayMutateParam = replay(mMutateParam, {
    init: { n: 0 },
    steps: [callerParamStep],
  });
  assert.equal(replayMutateParam.status, 'error');
  assert.equal(callerParam.nested.d, 1);

  const mCleanStep = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    steps: {
      cleanShape: {
        claim: 'step is frozen, omits param when parameterless, and has no extra keys',
        holds: (_prev, step) =>
          Object.isFrozen(step) &&
          !('param' in step) &&
          !('extra' in step) &&
          step.action === 'step' &&
          step.kind === 'action',
      },
    },
    terminal: (w) => w.n === 1,
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] },
    },
  });

  const replayClean = replay(mCleanStep, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step', extra: 'shouldBeStripped' } as { kind: 'action'; action: string }],
  });
  assert.equal(replayClean.status, 'ok');
});


test('check() and replay() reject invalid maxStates and explore() enforces maxStates during init seeding', () => {
  const prod = uses(counterProd);
  const invalidMaxStates: readonly number[] = [
    Number.NaN,
    0,
    -1,
    1.5,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ];

  for (const maxStates of invalidMaxStates) {
    const mInvalid = model({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: {
        step: {
          when: (w) => w.n < 1,
          next: (w) => ({ n: prod.inc(w.n) }),
        },
      },
      invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
      terminal: (w) => w.n === 1,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
      maxStates,
    });

    const checkRes = check(mInvalid);
    assert.equal(checkRes.verdict, 'invalid_model', `expected invalid_model for maxStates=${String(maxStates)}`);
    assert.equal(checkRes.states, 0);
    assert.equal(checkRes.violations.length, 0);
    assert.ok(checkRes.failures.some((f) => f.kind === 'soundness'));

    const replayRes = replay(mInvalid, { init: { n: 0 }, steps: [] });
    assert.equal(replayRes.status, 'error', `expected replay error for maxStates=${String(maxStates)}`);
    assert.deepEqual(replayRes.violated, []);
    assert.ok(replayRes.error.length > 0);
  }

  const mInitExceeds = model({
    subjects: { counter: prod },
    init: [{ n: 0 }, { n: 1 }, { n: 2 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    maxStates: 1,
  });
  const rInitExceeds = check(mInitExceeds);
  assert.equal(rInitExceeds.verdict, 'invalid_model');
  assert.equal(rInitExceeds.states, 1);
  assert.ok(rInitExceeds.failures.some((f) => f.kind === 'limit'));

  const mDupInit = model({
    subjects: { counter: prod },
    init: [{ n: 0 }, { n: 0 }],
    actions: {
      step: {
        when: () => false,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n === 0', holds: (w) => w.n === 0 } },
    terminal: (w) => w.n === 0,
    faults: {},
    maxStates: 1,
  });
  const rDupInit = check(mDupInit);
  assert.equal(rDupInit.states, 1);
  assert.equal(rDupInit.failures.some((f) => f.kind === 'limit'), false);
});


test('uses() Proxy forwards ownKeys and getOwnPropertyDescriptor while preserving call tracking, fault swaps, and invariants', async () => {
  const prod = uses(counterProd);
  const expectedKeys = Object.keys(counterProd);

  assert.deepEqual(Object.keys(prod), expectedKeys);
  assert.deepEqual(
    Object.entries(prod).map(([k]) => k),
    expectedKeys,
  );
  assert.equal(Object.entries(prod).every(([, v]) => typeof v === 'function'), true);

  const descriptors = Object.getOwnPropertyDescriptors(prod);
  assert.deepEqual(Object.keys(descriptors), expectedKeys);
  for (const key of expectedKeys) {
    const desc = descriptors[key];
    assert.ok(desc !== undefined);
    assert.equal(desc.configurable, false);
    assert.equal(desc.enumerable, true);
    assert.equal(typeof desc.value, 'function');
  }

  const tagDesc = Object.getOwnPropertyDescriptor(prod, Symbol.toStringTag);
  assert.ok(tagDesc !== undefined);
  assert.equal(tagDesc.configurable, false);
  assert.equal(tagDesc.enumerable, false);
  assert.equal(tagDesc.value, 'Module');
  assert.equal(Object.getOwnPropertyDescriptor(prod, 'doesNotExist'), undefined);

  assert.throws(() => uses(prod), TypeError);

  const spreadProd = { ...prod };
  const assignedProd = Object.assign({}, prod);
  assert.deepEqual(Object.keys(spreadProd), expectedKeys);
  assert.deepEqual(Object.keys(assignedProd), expectedKeys);

  const mSpread = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: spreadProd.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rSpread = check(mSpread);
  assert.equal(rSpread.verdict, 'verified', JSON.stringify(rSpread.failures, null, 2));

  const mAssigned = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: assignedProd.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rAssigned = check(mAssigned);
  assert.equal(rAssigned.verdict, 'verified', JSON.stringify(rAssigned.failures, null, 2));

  const descInc = descriptors.inc.value as (n: number) => number;
  const mDesc = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: descInc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rDesc = check(mDesc);
  assert.equal(rDesc.verdict, 'verified', JSON.stringify(rDesc.failures, null, 2));

  const mixedUrl = 'data:text/javascript,export const STEP = 2; export function bump(n) { return n + STEP; }';
  const mixedMod = (await import(mixedUrl)) as { readonly STEP: number; readonly bump: (n: number) => number };
  const mixed = uses(mixedMod);
  const spreadMixed = { ...mixed };
  assert.deepEqual(Object.keys(mixed), ['STEP', 'bump']);
  assert.equal(spreadMixed.STEP, 2);
  assert.equal(Object.getOwnPropertyDescriptor(mixed, 'STEP')?.value, 2);
  assert.equal(spreadMixed.bump(1), 3);
});


test('Multi-init transition into already-visited init state satisfies vacuity gate 3', () => {
  const prod = uses(counterProd);
  const m = model({
    subjects: { counter: prod },
    init: [{ n: 0 }, { n: 1 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const res = check(m);
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 2);
  assert.equal(res.edges, 1);
});

test('Fused freezeAndKey eliminates throwaway doubleCheck clones, param re-hashing, and BFS/replay pop key recomputation', () => {
  const prod = uses(counterProd);
  let nextCalls = 0;
  let paramsCalls = 0;
  const m = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        params: () => {
          paramsCalls += 1;
          return [{ d: 1 }, { d: 2 }, { d: 1 }];
        },
        when: (w, p) => w.n + (p as { readonly d: number }).d <= 2,
        next: (w, p) => {
          nextCalls += 1;
          return { n: prod.inc(w.n) + (p as { readonly d: number }).d - 1 };
        },
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    reachable: { reach2: { claim: 'can reach 2', goal: (w) => w.n === 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded', 'reach2'] } },
  });

  const isStateObj = (v: unknown): boolean =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.hasOwn(v, 'n');
  const isParamObj = (v: unknown): boolean =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.hasOwn(v, 'd');

  const origFreeze = Object.freeze;
  const origKeys = Object.keys;
  const origOwnNames = Object.getOwnPropertyNames;
  let stateFreezes = 0;
  let paramFreezes = 0;
  let stateKeyScans = 0;
  let paramKeyScans = 0;

  Object.freeze = (<T>(obj: T): T => {
    if (isStateObj(obj)) stateFreezes += 1;
    if (isParamObj(obj)) paramFreezes += 1;
    return origFreeze(obj);
  }) as typeof Object.freeze;
  Object.keys = ((obj: object): string[] => {
    if (isStateObj(obj)) stateKeyScans += 1;
    if (isParamObj(obj)) paramKeyScans += 1;
    return origKeys(obj);
  }) as typeof Object.keys;
  Object.getOwnPropertyNames = ((obj: object): string[] => {
    if (isStateObj(obj)) stateKeyScans += 1;
    if (isParamObj(obj)) paramKeyScans += 1;
    return origOwnNames(obj);
  }) as typeof Object.getOwnPropertyNames;

  let res: ReturnType<typeof check<{ readonly n: number }>>;
  try {
    res = check(m);
  } finally {
    Object.freeze = origFreeze;
    Object.keys = origKeys;
    Object.getOwnPropertyNames = origOwnNames;
  }

  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 3);
  assert.equal((nextCalls - res.edges) % 2, 0);
  assert.equal((paramsCalls - res.states) % 2, 0);
  const expectedExploreCount = 3;
  const totalNextEvaluations = res.edges + (nextCalls - res.edges) / 2;
  const totalParamsEvaluations = res.states + (paramsCalls - res.states) / 2;
  assert.equal(stateFreezes, expectedExploreCount + totalNextEvaluations);
  assert.equal(paramFreezes, totalParamsEvaluations * 3);
  assert.equal(stateKeyScans, expectedExploreCount + 1 + nextCalls);
  assert.equal(paramKeyScans, paramsCalls * 3);

  let replayNextCalls = 0;
  let replayStateFreezes = 0;
  let replayStateKeyScans = 0;
  const mReplay = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => {
          replayNextCalls += 1;
          return { n: prod.inc(w.n) };
        },
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    reachable: { reach2: { claim: 'can reach 2', goal: (w) => w.n === 2 } },
    terminal: (w) => w.n === 2,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded', 'reach2'] } },
  });

  Object.freeze = (<T>(obj: T): T => {
    if (isStateObj(obj)) replayStateFreezes += 1;
    return origFreeze(obj);
  }) as typeof Object.freeze;
  Object.keys = ((obj: object): string[] => {
    if (isStateObj(obj)) replayStateKeyScans += 1;
    return origKeys(obj);
  }) as typeof Object.keys;
  Object.getOwnPropertyNames = ((obj: object): string[] => {
    if (isStateObj(obj)) replayStateKeyScans += 1;
    return origOwnNames(obj);
  }) as typeof Object.getOwnPropertyNames;

  let rep: ReturnType<typeof replay<{ readonly n: number }>>;
  try {
    rep = replay(mReplay, { init: { n: 0 }, steps: [] });
  } finally {
    Object.freeze = origFreeze;
    Object.keys = origKeys;
    Object.getOwnPropertyNames = origOwnNames;
  }

  assert.equal(rep.status, 'ok');
  assert.equal(replayStateFreezes, 1 + replayNextCalls / 2);
  assert.equal(replayStateKeyScans, 2 + replayNextCalls);
});

test('Terminal state with bound-pruned outgoing non-self-loop transition fails soundness with invalid_model', () => {
  const prod = uses(counterProd);

  const m = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      inc: {
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    bound: (w) => w.n <= 2,
    terminal: (w) => w.n === 2,
    invariants: {
      nonNeg: {
        claim: 'n >= 0',
        holds: (w) => w.n >= 0,
      },
    },
    faults: {
      neg: {
        swap: { 'counter.inc': () => -1 },
        breaks: ['nonNeg'],
      },
    },
  });

  const res = check(m);
  assert.equal(res.verdict, 'invalid_model');
  assert.ok(
    res.failures.some(
      (f) => f.kind === 'soundness' && f.message === 'Terminal state has outgoing non-self-loop transitions',
    ),
    JSON.stringify(res.failures, null, 2),
  );
});

test('Baseline hard failures suppress subject zero-call vacuity and fault checks while preserving subjects summary', () => {
  const prod = uses(counterProd);

  const mSoundness = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: Number.NaN }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });

  const mPurity = model<{ readonly items: number[] }>({
    subjects: { counter: prod },
    init: [{ items: [] }],
    actions: {
      push: {
        when: (w) => w.items.length < 1,
        next: (w) => {
          w.items.push(1);
          return { items: [prod.inc(0)] };
        },
      },
    },
    invariants: { small: { claim: 'length <= 1', holds: (w) => w.items.length <= 1 } },
    terminal: (w) => w.items.length === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['small'] } },
  });

  let whenCalls = 0;
  const mDeterminism = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => {
          whenCalls += 1;
          return whenCalls % 2 === 1 && w.n < 1;
        },
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });

  const mLimit = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }, { n: 1 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    maxStates: 1,
  });

  const hardCases = [
    { kind: 'soundness' as const, res: check(mSoundness) },
    { kind: 'purity' as const, res: check(mPurity) },
    { kind: 'determinism' as const, res: check(mDeterminism) },
    { kind: 'limit' as const, res: check(mLimit) },
  ];

  for (const c of hardCases) {
    assert.equal(c.res.verdict, 'invalid_model', `${c.kind}: expected invalid_model`);
    assert.ok(c.res.failures.some((f) => f.kind === c.kind), `${c.kind}: expected ${c.kind} failure`);
    assert.equal(
      c.res.failures.some((f) => f.kind === 'vacuity'),
      false,
      `${c.kind}: unexpected vacuity failure: ${JSON.stringify(c.res.failures)}`,
    );
    assert.equal(
      c.res.failures.some((f) => f.kind === 'fault'),
      false,
      `${c.kind}: unexpected fault failure: ${JSON.stringify(c.res.failures)}`,
    );
    assert.deepEqual({ ...c.res.subjects }, { counter: [] }, `${c.kind}: expected subjects summary with empty array`);
  }

  const mUnusedSubject = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: w.n + 1 }),
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: {},
  });
  const rUnused = check(mUnusedSubject);
  assert.equal(rUnused.verdict, 'invalid_model');
  assert.ok(rUnused.failures.some((f) => f.kind === 'vacuity' && f.message.includes('Subject "counter"')));
  assert.deepEqual({ ...rUnused.subjects }, { counter: [] });
});

test('uses() enforces ES module namespace immutability traps and classifies subject mutations as purity', () => {
  const prod = uses(counterProd);
  const mutableProd = prod as unknown as Record<string, unknown>;

  assert.equal(Object.getPrototypeOf(prod), null);
  assert.equal(Object.isExtensible(prod), false);
  assert.equal(Object.preventExtensions(prod), prod);
  assert.equal(Reflect.setPrototypeOf(prod, null), true);
  assert.equal(Reflect.setPrototypeOf(prod, {}), false);
  assert.equal(Object.setPrototypeOf(prod, null), prod);
  assert.throws(() => Object.setPrototypeOf(prod, {}), TypeError);
  assert.throws(() => uses(prod), TypeError);

  const extensibleFake = Object.create(null) as Record<PropertyKey, unknown>;
  Object.defineProperty(extensibleFake, Symbol.toStringTag, {
    value: 'Module',
    writable: false,
    enumerable: false,
    configurable: false,
  });
  extensibleFake['inc'] = (n: number) => n + 1;
  assert.throws(() => uses(extensibleFake as Record<string, unknown>), TypeError);

  assert.throws(() => {
    mutableProd['inc'] = () => 999;
  }, TypeError);
  assert.equal(prod.inc(1), 2);

  assert.throws(() => {
    mutableProd['extra'] = 1;
  }, TypeError);
  assert.equal('extra' in prod, false);

  assert.throws(() => {
    delete mutableProd['inc'];
  }, TypeError);
  assert.equal(prod.inc(1), 2);

  assert.throws(() => {
    Object.defineProperty(prod, 'extra', { value: 1 });
  }, TypeError);
  assert.throws(() => {
    Object.defineProperty(prod, 'inc', { value: () => 999 });
  }, TypeError);

  assert.equal(Reflect.set(prod, 'inc', () => 999), false);
  assert.equal(Reflect.deleteProperty(prod, 'inc'), false);
  assert.equal(Reflect.defineProperty(prod, 'extra', { value: 1 }), false);

  assert.throws(() => Object.freeze(prod), TypeError);
  assert.throws(() => Object.seal(prod), TypeError);
  assert.equal(prod.inc(1), 2);

  const mutations: readonly { readonly name: string; readonly mutate: (target: Record<string, unknown>) => void }[] = [
    {
      name: 'write',
      mutate: (target) => {
        target['inc'] = () => 999;
      },
    },
    {
      name: 'delete',
      mutate: (target) => {
        delete target['inc'];
      },
    },
    {
      name: 'defineProperty',
      mutate: (target) => {
        Object.defineProperty(target, 'extra', { value: 1 });
      },
    },
    {
      name: 'setPrototypeOf',
      mutate: (target) => {
        Object.setPrototypeOf(target, {});
      },
    },
    {
      name: 'freeze',
      mutate: (target) => {
        Object.freeze(target);
      },
    },
  ];

  for (const { name, mutate } of mutations) {
    const subj = uses(counterProd);
    const mutableSubj = subj as unknown as Record<string, unknown>;
    const m = model({
      subjects: { counter: subj },
      init: [{ n: 0 }],
      actions: {
        step: {
          when: (w) => w.n < 2,
          next: (w) => {
            mutate(mutableSubj);
            return { n: subj.inc(w.n) };
          },
        },
      },
      invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
      terminal: (w) => w.n === 2,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    });
    const res = check(m);
    assert.equal(res.verdict, 'invalid_model', `expected invalid_model for ${name}`);
    assert.equal(
      res.failures.some((f) => f.kind === 'purity'),
      true,
      `expected purity failure for ${name}, got: ${JSON.stringify(res.failures)}`,
    );
  }
});


test('Strict own-property and prototype checks reject array subclasses, extra array props, array symbols, non-enumerable props across init, next, params, doubleCheck, and replay', () => {
  const prod = uses(counterProd);
  class SubArray<T> extends Array<T> {}
  const sym = Symbol('hidden');

  const makeExtraArray = (items: readonly number[]): readonly number[] => {
    const arr = [...items];
    (arr as unknown as Record<string, unknown>)['extra'] = 'hidden';
    return arr;
  };
  const makeNonEnumExtraArray = (items: readonly number[]): readonly number[] => {
    const arr = [...items];
    Object.defineProperty(arr, 'extra', { value: 'hidden', enumerable: false });
    return arr;
  };
  const makeSymArray = (items: readonly number[]): readonly number[] => {
    const arr = [...items];
    (arr as unknown as Record<symbol, unknown>)[sym] = 'hidden';
    return arr;
  };
  const makeNonEnumIndexArray = (): readonly number[] => {
    const arr = [1];
    Object.defineProperty(arr, '0', { value: 1, enumerable: false });
    return arr;
  };
  const makeSparseExtraArray = (): readonly number[] => {
    const arr = new Array<number>(2);
    arr[0] = 1;
    (arr as unknown as Record<string, unknown>)['extra'] = 2;
    return arr;
  };
  const makeSubArray = (items: readonly number[]): readonly number[] => {
    const arr = new SubArray<number>();
    for (const item of items) arr.push(item);
    return arr;
  };
  const makeNonEnumObj = (n: number): { readonly n: number } => {
    const obj: { n: number } = { n };
    Object.defineProperty(obj, 'hidden', { value: 'secret', enumerable: false });
    return obj;
  };
  const makeNullProtoNonEnumObj = (n: number): { readonly n: number } => {
    const obj = Object.create(null) as { n: number };
    obj.n = n;
    Object.defineProperty(obj, 'hidden', { value: 'secret', enumerable: false });
    return obj;
  };

  const badInitCases: readonly unknown[] = [
    { n: 0, items: makeSubArray([]) },
    { n: 0, items: makeSubArray([1]) },
    { n: 0, items: makeExtraArray([]) },
    { n: 0, items: makeExtraArray([1]) },
    { n: 0, items: makeNonEnumExtraArray([1]) },
    { n: 0, items: makeSymArray([1]) },
    { n: 0, items: makeNonEnumIndexArray() },
    { n: 0, items: makeSparseExtraArray() },
    makeNonEnumObj(0),
    makeNullProtoNonEnumObj(0),
  ];

  for (const badInit of badInitCases) {
    const m = model<{ readonly n: number; readonly items?: readonly number[] }>({
      subjects: { counter: prod },
      init: [badInit as { readonly n: number; readonly items?: readonly number[] }],
      actions: {
        step: {
          when: (w) => w.n < 1,
          next: (w) => ({ n: prod.inc(w.n), items: [] }),
        },
      },
      invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
      terminal: (w) => w.n === 1,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    });
    const r = check(m);
    assert.equal(r.verdict, 'invalid_model');
    assert.ok(r.failures.some((f) => f.kind === 'soundness'));
  }

  const badNextFactories: readonly ((n: number) => { readonly n: number; readonly items?: readonly number[] })[] = [
    (n) => ({ n, items: makeSubArray([n]) }),
    (n) => ({ n, items: makeExtraArray([n]) }),
    (n) => ({ n, items: makeNonEnumExtraArray([n]) }),
    (n) => ({ n, items: makeSymArray([n]) }),
    (n) => ({ n, items: makeNonEnumIndexArray() }),
    (n) => ({ n, items: makeSparseExtraArray() }),
    (n) => makeNonEnumObj(n),
    (n) => makeNullProtoNonEnumObj(n),
  ];

  for (const makeBadNext of badNextFactories) {
    const mFirst = model<{ readonly n: number; readonly items?: readonly number[] }>({
      subjects: { counter: prod },
      init: [{ n: 0, items: [] }],
      actions: {
        step: {
          when: (w) => w.n < 1,
          next: (w) => makeBadNext(prod.inc(w.n)),
        },
      },
      invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
      terminal: (w) => w.n === 1,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    });
    const rFirst = check(mFirst);
    assert.equal(rFirst.verdict, 'invalid_model');
    assert.ok(rFirst.failures.some((f) => f.kind === 'soundness'));

    let calls = 0;
    const mSecond = model<{ readonly n: number; readonly items?: readonly number[] }>({
      subjects: { counter: prod },
      init: [{ n: 0, items: [] }],
      actions: {
        step: {
          when: (w) => w.n < 1,
          next: (w) => {
            calls += 1;
            const nextN = prod.inc(w.n);
            return calls % 2 === 1 ? { n: nextN, items: [nextN] } : makeBadNext(nextN);
          },
        },
      },
      invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
      terminal: (w) => w.n === 1,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    });
    const rSecond = check(mSecond);
    assert.equal(rSecond.verdict, 'invalid_model');
    assert.ok(rSecond.failures.some((f) => f.kind === 'soundness'));
  }

  const badParamsFactories: readonly (() => readonly unknown[])[] = [
    () => makeSubArray([1, 2]),
    () => makeExtraArray([1, 2]),
    () => makeNonEnumExtraArray([1, 2]),
    () => makeSymArray([1, 2]),
    () => makeNonEnumIndexArray(),
    () => makeSparseExtraArray(),
    () => [makeNonEnumObj(1), { n: 2 }],
    () => [makeNullProtoNonEnumObj(1), { n: 2 }],
  ];

  for (const makeBadParams of badParamsFactories) {
    const mFirst = model<{ readonly n: number }>({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: {
        step: {
          params: () => makeBadParams(),
          when: (w) => w.n === 0,
          next: (w, p) => ({ n: prod.inc(w.n) + (typeof p === 'number' ? p : (p as { readonly n: number }).n) - 1 }),
        },
      },
      invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
      terminal: (w) => w.n > 0,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    });
    const rFirst = check(mFirst);
    assert.equal(rFirst.verdict, 'invalid_model');
    assert.ok(rFirst.failures.some((f) => f.kind === 'soundness'));

    let calls = 0;
    const mSecond = model<{ readonly n: number }>({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: {
        step: {
          params: () => {
            calls += 1;
            return calls % 2 === 1 ? [1, 2] : makeBadParams();
          },
          when: (w) => w.n === 0,
          next: (w, p) => ({ n: prod.inc(w.n) + (typeof p === 'number' ? p : (p as { readonly n: number }).n) - 1 }),
        },
      },
      invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
      terminal: (w) => w.n > 0,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    });
    const rSecond = check(mSecond);
    assert.equal(rSecond.verdict, 'invalid_model');
    assert.ok(rSecond.failures.some((f) => f.kind === 'soundness'));
  }

  const mReplay = model<{ readonly n: number; readonly items: readonly number[] }>({
    subjects: { counter: prod },
    init: [{ n: 0, items: [] }],
    actions: {
      step: {
        params: () => [{ d: 1, tag: [1] }, { d: 2, tag: [2] }],
        when: (w) => w.n === 0,
        next: (w, p) => {
          const param = p as { readonly d: number; readonly tag: readonly number[] };
          return { n: prod.inc(w.n) + param.d - 1, items: param.tag };
        },
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n > 0,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });

  const badReplayInits: readonly unknown[] = [
    { n: 0, items: makeSubArray([]) },
    { n: 0, items: makeExtraArray([]) },
    { n: 0, items: makeSymArray([]) },
    Object.defineProperty({ n: 0, items: [] }, 'hidden', { value: 1, enumerable: false }),
    Object.defineProperty(Object.assign(Object.create(null) as Record<string, unknown>, { n: 0, items: [] }), 'hidden', {
      value: 1,
      enumerable: false,
    }),
  ];
  for (const badInit of badReplayInits) {
    const r = replay(mReplay, { init: badInit as { readonly n: number; readonly items: readonly number[] }, steps: [] });
    assert.equal(r.status, 'error');
  }

  const badReplayParams: readonly unknown[] = [
    { d: 1, tag: makeSubArray([1]) },
    { d: 1, tag: makeExtraArray([1]) },
    { d: 1, tag: makeSymArray([1]) },
    { d: 1, tag: makeNonEnumIndexArray() },
    Object.defineProperty({ d: 1, tag: [1] }, 'hidden', { value: 1, enumerable: false }),
  ];
  for (const badParam of badReplayParams) {
    const r = replay(mReplay, {
      init: { n: 0, items: [] },
      steps: [{ kind: 'action', action: 'step', param: badParam as JsonValue }],
    });
    assert.equal(r.status, 'error');
  }

  const nullProtoInit = Object.assign(Object.create(null) as Record<string, unknown>, { n: 0, items: [] }) as {
    readonly n: number;
    readonly items: readonly number[];
  };
  const mValidNullProto = model<{ readonly n: number; readonly items: readonly number[] }>({
    subjects: { counter: prod },
    init: [nullProtoInit],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) =>
          Object.assign(Object.create(null) as Record<string, unknown>, { n: prod.inc(w.n), items: [1] }) as {
            readonly n: number;
            readonly items: readonly number[];
          },
      },
    },
    invariants: { bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const rValidNullProto = check(mValidNullProto);
  assert.equal(rValidNullProto.verdict, 'verified', JSON.stringify(rValidNullProto.failures, null, 2));
});

test('Reversed-action pass detects order-dependent transition permutations, param permutations, and per-state bound/terminal flips', () => {
  orderSwapProd.resetOrderSwap();
  const swapSub = uses(orderSwapProd);
  const swapModel = model({
    subjects: { router: swapSub },
    init: [{ stage: 0 }],
    actions: {
      routeLeft: {
        when: (w) => w.stage === 0,
        next: (w) => ({ stage: swapSub.routeA(w) }),
      },
      routeRight: {
        when: (w) => w.stage === 0,
        next: (w) => ({ stage: swapSub.routeB(w) }),
      },
      finish: {
        when: (w) => w.stage === 1 || w.stage === 2,
        next: () => ({ stage: 3 }),
      },
    },
    invariants: {
      inBounds: { claim: 'stage stays within 0..3', holds: (w) => w.stage >= 0 && w.stage <= 3 },
    },
    terminal: (w) => w.stage === 3,
    faults: {
      overflow: {
        swap: { 'router.routeA': () => 9 },
        breaks: ['inBounds'],
      },
    },
  });
  const swapRes = check(swapModel);
  assert.equal(swapRes.verdict, 'invalid_model');
  assert.ok(
    swapRes.failures.some(
      (f) => f.kind === 'determinism' && f.message === 'Model exploration depends on action evaluation order',
    ),
    JSON.stringify(swapRes.failures, null, 2),
  );

  const prod = uses(counterProd);
  let paramPassCursor: unknown = null;
  let paramFirstAction: 'a' | 'b' | null = null;
  const paramPermModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      stepA: {
        params: () => [1, 2] as const,
        when: (w) => w.n === 0,
        next: (w, p) => {
          if (w !== paramPassCursor) {
            paramPassCursor = w;
            paramFirstAction = 'a';
          }
          const delta = paramFirstAction === 'a' ? p : 3 - p;
          return { n: prod.inc(w.n) + delta - 1 };
        },
      },
      stepB: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== paramPassCursor) {
            paramPassCursor = w;
            paramFirstAction = 'b';
          }
          return { n: prod.inc(w.n) + 2 };
        },
      },
    },
    invariants: {
      bounded: { claim: 'n <= 3', holds: (w) => w.n <= 3 },
    },
    terminal: (w) => w.n > 0,
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 10 }, breaks: ['bounded'] },
    },
  });
  const paramPermRes = check(paramPermModel);
  assert.equal(paramPermRes.verdict, 'invalid_model');
  assert.ok(
    paramPermRes.failures.some(
      (f) => f.kind === 'determinism' && f.message === 'Model exploration depends on action evaluation order',
    ),
    JSON.stringify(paramPermRes.failures, null, 2),
  );

  let boundFlipMode: 'a' | 'b' | null = null;
  let boundRootRef: unknown = null;
  const boundFlipModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      branchA: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== boundRootRef) {
            boundRootRef = w;
            boundFlipMode = 'a';
          }
          return { n: prod.inc(w.n) };
        },
      },
      branchB: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== boundRootRef) {
            boundRootRef = w;
            boundFlipMode = 'b';
          }
          return { n: prod.inc(w.n) + 1 };
        },
      },
      finish: {
        when: (w) => w.n === 1 || w.n === 2,
        next: () => ({ n: 3 }),
      },
      overflow: {
        when: (w) => (boundFlipMode === 'a' ? w.n === 1 : w.n === 2),
        next: () => ({ n: 10 }),
      },
    },
    bound: (w) => w.n < 10,
    invariants: {
      bounded: { claim: 'n <= 3', holds: (w) => w.n <= 3 },
    },
    terminal: (w) => w.n === 3,
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] },
    },
  });
  const boundFlipRes = check(boundFlipModel);
  assert.equal(boundFlipRes.verdict, 'invalid_model');
  assert.ok(
    boundFlipRes.failures.some(
      (f) => f.kind === 'determinism' && f.message === 'Model exploration depends on action evaluation order',
    ),
    JSON.stringify(boundFlipRes.failures, null, 2),
  );
});

test('Plain array validation uses single Reflect.ownKeys scan, skips redundant scans on empty and cached frozen params arrays, and rejects externally frozen invalid arrays', () => {
  const prod = uses(counterProd);
  const frozenChoicesRefs = new Set<readonly number[]>();
  const frozenEmptyRefs = new Set<readonly number[]>();

  type ArrayWorld = {
    readonly n: number;
    readonly items: readonly (number | string | boolean | null)[];
    readonly choices: readonly number[];
    readonly empty: readonly number[];
  };

  const initStates: readonly ArrayWorld[] = [
    { n: 0, items: [0, 'init', true, null], choices: [1, 2, 1], empty: [] },
  ];

  const m = model({
    subjects: { counter: prod },
    init: initStates,
    actions: {
      fromCached: {
        params: (w: ArrayWorld) => {
          frozenChoicesRefs.add(w.choices);
          frozenEmptyRefs.add(w.empty);
          return w.choices;
        },
        when: (w, d) => w.n + d <= 2,
        next: (w, d) => {
          const nextN = prod.inc(w.n) + d - 1;
          return {
            n: nextN,
            items: [nextN, 'step', false, null, -0],
            choices: nextN === 2 ? [1, 2] : w.choices,
            empty: nextN === 1 ? [1] : w.empty,
          };
        },
      },
      fromFresh: {
        params: () => [1, 2] as const,
        when: (w, d) => w.n + d <= 2,
        next: (w, d) => ({
          n: prod.inc(w.n) + d - 1,
          items: [d, 'fresh', true, null],
          choices: w.choices,
          empty: [],
        }),
      },
    },
    invariants: {
      bounded: {
        claim: 'n <= 2 and no -0 in items',
        holds: (w) => w.n <= 2 && w.items.every((item) => !Object.is(item, -0)),
      },
    },
    terminal: (w) => w.n === 2,
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] },
    },
  });

  const origReflectOwnKeys = Reflect.ownKeys;
  const origOwnNames = Object.getOwnPropertyNames;
  const origOwnSymbols = Object.getOwnPropertySymbols;
  const origGetOwnPropDesc = Object.getOwnPropertyDescriptor;
  const origFreeze = Object.freeze;

  let arrayReflectOwnKeys = 0;
  let arrayOwnNames = 0;
  let arrayOwnSymbols = 0;
  let cachedChoicesOwnKeys = 0;
  let cachedChoicesDescriptors = 0;
  let cachedEmptyOwnKeys = 0;
  let cachedEmptyFreezes = 0;

  Reflect.ownKeys = ((target: object): (string | symbol)[] => {
    if (Array.isArray(target)) {
      arrayReflectOwnKeys += 1;
      if (frozenChoicesRefs.has(target as readonly number[])) cachedChoicesOwnKeys += 1;
      if (frozenEmptyRefs.has(target as readonly number[])) cachedEmptyOwnKeys += 1;
    }
    return origReflectOwnKeys(target);
  }) as typeof Reflect.ownKeys;

  Object.getOwnPropertyNames = ((target: object): string[] => {
    if (Array.isArray(target)) arrayOwnNames += 1;
    return origOwnNames(target);
  }) as typeof Object.getOwnPropertyNames;

  Object.getOwnPropertySymbols = ((target: object): symbol[] => {
    if (Array.isArray(target)) arrayOwnSymbols += 1;
    return origOwnSymbols(target);
  }) as typeof Object.getOwnPropertySymbols;

  Object.getOwnPropertyDescriptor = ((target: object, prop: PropertyKey): PropertyDescriptor | undefined => {
    if (Array.isArray(target) && frozenChoicesRefs.has(target as readonly number[])) {
      cachedChoicesDescriptors += 1;
    }
    return origGetOwnPropDesc(target, prop);
  }) as typeof Object.getOwnPropertyDescriptor;

  Object.freeze = (<T>(target: T): T => {
    if (Array.isArray(target) && frozenEmptyRefs.has(target as readonly number[])) cachedEmptyFreezes += 1;
    return origFreeze(target);
  }) as typeof Object.freeze;

  let res: ReturnType<typeof check<ArrayWorld>>;
  try {
    res = check(m);
  } finally {
    Reflect.ownKeys = origReflectOwnKeys;
    Object.getOwnPropertyNames = origOwnNames;
    Object.getOwnPropertySymbols = origOwnSymbols;
    Object.getOwnPropertyDescriptor = origGetOwnPropDesc;
    Object.freeze = origFreeze;
  }

  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.ok(arrayReflectOwnKeys > 0, 'expected Reflect.ownKeys to validate uncached arrays');
  assert.equal(arrayOwnNames, 0, 'valid arrays must not invoke Object.getOwnPropertyNames');
  assert.equal(arrayOwnSymbols, 0, 'valid arrays must not invoke Object.getOwnPropertySymbols');
  assert.equal(cachedChoicesOwnKeys, 0, 'cached frozen params array must skip Reflect.ownKeys');
  assert.equal(cachedChoicesDescriptors, 0, 'cached frozen params array must skip getOwnPropertyDescriptor');
  assert.equal(cachedEmptyOwnKeys, 0, 'reused empty frozen array must skip Reflect.ownKeys');
  assert.equal(cachedEmptyFreezes, 0, 'reused empty frozen array must skip Object.freeze');

  const sym = Symbol('frozenSym');
  const frozenExtra = [1, 2];
  (frozenExtra as unknown as Record<string, unknown>)['extra'] = 'bad';
  Object.freeze(frozenExtra);

  const frozenSym = [1, 2];
  (frozenSym as unknown as Record<symbol, unknown>)[sym] = 'bad';
  Object.freeze(frozenSym);

  const frozenSparse = new Array<number>(2);
  frozenSparse[0] = 1;
  Object.freeze(frozenSparse);

  const frozenGetter = [1, 2];
  Object.defineProperty(frozenGetter, '0', { enumerable: true, get: () => 1 });
  Object.freeze(frozenGetter);

  const frozenNaN = Object.freeze([1, Number.NaN]);

  const badFrozenParams: readonly (readonly unknown[])[] = [
    frozenExtra,
    frozenSym,
    frozenSparse,
    frozenGetter,
    frozenNaN,
  ];

  for (const badParams of badFrozenParams) {
    const badModel = model<{ readonly n: number }>({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      actions: {
        step: {
          params: () => badParams,
          when: (w) => w.n === 0,
          next: (w, p) => ({ n: prod.inc(w.n) + (p as number) - 1 }),
        },
      },
      invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
      terminal: (w) => w.n > 0,
      faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
    });
    const badRes = check(badModel);
    assert.equal(badRes.verdict, 'invalid_model');
    assert.ok(badRes.failures.some((f) => f.kind === 'soundness'));
  }

  const frozenNegZeroParams = Object.freeze([-0, 1]);
  let sawNormalizedParam = false;
  const negZeroParamModel = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        params: () => frozenNegZeroParams,
        when: (w) => w.n === 0,
        next: (w, p) => {
          if (p === 0 && !Object.is(p, -0)) sawNormalizedParam = true;
          return { n: prod.inc(w.n) + p };
        },
      },
    },
    invariants: { bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n > 0,
    faults: { overflow: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const negZeroParamRes = check(negZeroParamModel);
  assert.equal(negZeroParamRes.verdict, 'verified', JSON.stringify(negZeroParamRes.failures, null, 2));
  assert.equal(sawNormalizedParam, true);
});

test('Distinct empty arrays preserve callback-visible reference inequality in check and replay', async () => {
  const modUrl: string = 'data:text/javascript,export function advance(n,a,b){return a===b?n+1:n+10;}';
  const subjectMod = (await import(modUrl)) as {
    readonly advance: (n: number, a: readonly number[], b: readonly number[]) => number;
  };
  const subject = uses(subjectMod);

  type IdentityWorld = {
    readonly n: number;
    readonly a: readonly number[];
    readonly b: readonly number[];
  };

  const initModel = model<IdentityWorld>({
    subjects: { subject },
    init: [{ n: 0, a: [], b: [] }],
    actions: {
      step: {
        when: (w) => w.n === 0,
        next: (w) => ({
          n: subject.advance(w.n, w.a, w.b),
          a: [1],
          b: [2],
        }),
      },
    },
    invariants: {
      safe: {
        claim: 'n <= 1',
        holds: (w) => w.n <= 1,
      },
    },
    terminal: (w) => w.n > 0,
    faults: {
      badAdvance: {
        swap: { 'subject.advance': () => 3 },
        breaks: ['safe'],
      },
    },
  });

  const initRes = check(initModel);
  assert.equal(initRes.verdict, 'counterexample');
  const initViolation = initRes.violations[0];
  assert.ok(initViolation !== undefined);
  const initReplay = replay(initModel, initViolation.trace);
  assert.equal(initReplay.status, 'violated');
  assert.equal(initReplay.finalState.n, 10);

  const nextModel = model<IdentityWorld>({
    subjects: { subject },
    init: [{ n: 0, a: [0], b: [1] }],
    actions: {
      prepare: {
        when: (w) => w.n === 0,
        next: () => ({ n: 1, a: [], b: [] }),
      },
      compare: {
        when: (w) => w.n === 1,
        next: (w) => ({
          n: subject.advance(w.n, w.a, w.b),
          a: [2],
          b: [3],
        }),
      },
    },
    invariants: {
      safe: {
        claim: 'n <= 2',
        holds: (w) => w.n <= 2,
      },
    },
    terminal: (w) => w.n > 1,
    faults: {
      badAdvance: {
        swap: { 'subject.advance': () => 5 },
        breaks: ['safe'],
      },
    },
  });

  const nextRes = check(nextModel);
  assert.equal(nextRes.verdict, 'counterexample');
  const nextViolation = nextRes.violations[0];
  assert.ok(nextViolation !== undefined);
  const nextReplay = replay(nextModel, nextViolation.trace);
  assert.equal(nextReplay.status, 'violated');
  assert.equal(nextReplay.finalState.n, 11);
});



