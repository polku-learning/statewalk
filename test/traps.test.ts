import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, uses } from '../dist/index.js';

test('Dead-field vacuity trap rejects unmutated init fields', () => {
  const prod = uses({
    inc(n: number): number {
      return n + 1;
    },
  });
  const m = model({
    init: [{ count: 0, ghost: 1 }],
    actions: {
      step: {
        when: (w) => w.count < 2,
        next: (w) => ({ ...w, count: prod.inc(w.count) }),
      },
    },
    invariants: {
      ghostPositive: {
        claim: 'Ghost field stays positive',
        holds: (w) => w.ghost > 0 && w.count <= 2,
      },
    },
    terminal: (w) => w.count === 2,
    faults: {
      overflow: {
        swap: { inc: (n: number) => n + 5 },
        breaks: ['ghostPositive'],
      },
    },
  });

  const result = check(m);
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.kind === 'vacuity' && f.message.includes('"ghost"')));
});

test('Determinism trap rejects Date.now() / Math.random() / hidden closure state', () => {
  let hidden = 0;
  const mRandom = model({
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: () => ({ x: Math.random() }),
      },
    },
    invariants: { ok: { claim: 'x is finite', holds: (w) => w.x >= 0 } },
    terminal: (w) => w.x >= 1,
    faults: {},
  });
  const r1 = check(mRandom);
  assert.equal(r1.ok, false);
  assert.ok(r1.failures.some((f) => f.kind === 'determinism'));

  const mClosure = model({
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: () => {
          hidden += 1;
          return { x: hidden };
        },
      },
    },
    invariants: { ok: { claim: 'x >= 0', holds: (w) => w.x >= 0 } },
    terminal: (w) => w.x >= 1,
    faults: {},
  });
  const r2 = check(mClosure);
  assert.equal(r2.ok, false);
  assert.ok(r2.failures.some((f) => f.kind === 'determinism'));
});

test('Purity trap rejects in-place mutation of frozen state', () => {
  const m = model<{ readonly items: number[] }>({
    init: [{ items: [] }],
    actions: {
      push: {
        when: (w) => w.items.length < 2,
        next: (w) => {
          w.items.push(1);
          return w;
        },
      },
    },
    invariants: { small: { claim: 'length <= 2', holds: (w) => w.items.length <= 2 } },
    terminal: (w) => w.items.length === 2,
    faults: {},
  });

  const result = check(m);
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.kind === 'purity'));
});

test('Soundness traps reject non-JSON values in state', () => {
  const badInits: readonly unknown[] = [
    { v: Number.NaN },
    { v: Number.POSITIVE_INFINITY },
    { v: new Date() },
    { v: new Map() },
    { v: new Set() },
    { v: [undefined] },
    { v: () => 1 },
  ];

  for (const bad of badInits) {
    const m = model({
      init: [bad],
      actions: { noop: { next: (w) => w } },
      invariants: { ok: { claim: 'ok', holds: () => true } },
      faults: {},
    });
    const res = check(m);
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.kind === 'soundness'));
  }

  const circular: Record<string, unknown> = { a: 1 };
  circular['self'] = circular;
  const mCirc = model({
    init: [circular],
    actions: { noop: { next: (w) => w } },
    invariants: { ok: { claim: 'ok', holds: () => true } },
    faults: {},
  });
  assert.ok(check(mCirc).failures.some((f) => f.kind === 'soundness'));
});

test('Vacuity and fault gates reject missing fault, unbreakable invariant, 1-value params, always-true when, unfired action, unused uses()', () => {
  const prod = uses({
    add(a: number, b: number): number {
      return a + b;
    },
    neverCalled(): number {
      return 0;
    },
  });
  const unusedProd = uses({
    orphan(): number {
      return 42;
    },
  });
  void unusedProd;

  const m = model({
    init: [{ n: 0 }],
    actions: {
      inc: {
        params: () => [1] as const,
        when: () => true,
        next: (w, d: number) => ({ n: prod.add(w.n, d) }),
      },
      deadAction: {
        when: (w) => w.n < 0,
        next: (w) => ({ n: w.n + 1 }),
      },
    },
    bound: (w) => w.n <= 2,
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
      alwaysTrue: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    faults: {
      wrongSwap: {
        swap: { neverCalled: () => 1 },
        breaks: ['bounded'],
      },
      noOpFault: {
        swap: { add: (a: number, b: number) => a + b },
        breaks: ['alwaysTrue'],
      },
    },
  });

  const result = check(m);
  assert.equal(result.ok, false);
  const messages = result.failures.map((f) => f.message);
  assert.ok(messages.some((msg) => msg.includes('uses() module had 0 invoked functions')));
  assert.ok(messages.some((msg) => msg.includes('params() never returned >= 2 distinct values')));
  assert.ok(messages.some((msg) => msg.includes('when() was never false')));
  assert.ok(messages.some((msg) => msg.includes('deadAction') && msg.includes('never fired')));
  assert.ok(messages.some((msg) => msg.includes('neverCalled') && msg.includes('never called through uses()')));
  assert.ok(messages.some((msg) => msg.includes('did not break expected property "alwaysTrue"')));
  assert.ok(messages.some((msg) => msg.includes('not broken by any declared fault')));
});

test('Deadlock check rejects non-terminal state with 0 outgoing transitions', () => {
  const prod = uses({
    nextVal(n: number): number {
      return n + 1;
    },
  });
  const m = model({
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.nextVal(w.n) }),
      },
    },
    invariants: {
      ok: { claim: 'n <= 1', holds: (w) => w.n <= 1 },
    },
    faults: {
      bad: {
        swap: { nextVal: (n: number) => n + 2 },
        breaks: ['ok'],
      },
    },
  });

  const result = check(m);
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.kind === 'deadlock'));
});
