import assert from 'node:assert/strict';
import test from 'node:test';
import { check, isModel, model, replay, uses } from '../dist/index.js';
import * as counterProd from './fixtures/counter-prod.ts';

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

  const mBareSwap = model({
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

test('replay() rejects unexpected params, rejects non-boolean predicates, and preserves violated when later when() throws', () => {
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
  assert.equal(rPreserved.status, 'violated');
  assert.ok(rPreserved.violated.includes('bounded'));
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
        init: [bad],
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

