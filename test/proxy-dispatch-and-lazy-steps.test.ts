import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import type { TraceStep } from '../dist/index.js';

test('parameterless actions reuse a single frozen TraceStep across transitions', () => {
  const modUrl =
    'data:text/javascript,' +
    encodeURIComponent('export function inc(n) { return n + 1; }');

  return import(modUrl).then((mod) => {
    const sub = uses(mod as { readonly inc: (n: number) => number });
    const seenSteps = new Set<TraceStep>();

    const m = model({
      subjects: { sub },
      init: [{ n: 0 }],
      actions: {
        advance: {
          when: (w) => w.n < 5,
          next: (w) => ({ n: sub.inc(w.n) }),
        },
      },
      invariants: {
        bounded: { claim: 'n <= 5', holds: (w) => w.n <= 5 },
      },
      steps: {
        monotonic: {
          claim: 'n increases by 1',
          holds: (prev, step, next) => {
            seenSteps.add(step);
            return step.kind === 'action' && step.action === 'advance' && next.n === prev.n + 1;
          },
        },
      },
      terminal: (w) => w.n === 5,
      faults: {
        jump: {
          swap: { 'sub.inc': (n: number) => n + 10 },
          breaks: ['bounded', 'monotonic'],
        },
      },
    });

    const res = check(m);
    assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
    assert.equal(seenSteps.size, 3);
    for (const step of seenSteps) {
      assert.equal(Object.isFrozen(step), true);
      assert.deepEqual(step, { kind: 'action', action: 'advance' });
    }
  });
});

test('uses() supports 0..5 arguments, preserves module this binding, and swaps destructured wrappers', async () => {
  const modUrl =
    'data:text/javascript,' +
    encodeURIComponent(`
export const tag = 'ok';
export function f0() { return this?.tag === 'ok' ? 1 : -100; }
export function f1(a) { return a + 1; }
export function f2(a, b) { return a + b; }
export function f3(a, b, c) { return a + b + c; }
export function f4(a, b, c, d) { return a + b + c + d; }
export function f5(a, b, c, d, e) { return a + b + c + d + e; }
`);
  const mod = (await import(modUrl)) as {
    readonly tag: string;
    readonly f0: () => number;
    readonly f1: (a: number) => number;
    readonly f2: (a: number, b: number) => number;
    readonly f3: (a: number, b: number, c: number) => number;
    readonly f4: (a: number, b: number, c: number, d: number) => number;
    readonly f5: (a: number, b: number, c: number, d: number, e: number) => number;
  };
  const sub = uses(mod);
  const { f0, f1, f2, f3, f4, f5 } = sub;

  assert.equal(sub.tag, 'ok');
  assert.equal(f0(), 1);
  assert.equal(f1(2), 3);
  assert.equal(f2(1, 2), 3);
  assert.equal(f3(1, 2, 3), 6);
  assert.equal(f4(1, 2, 3, 4), 10);
  assert.equal(f5(1, 2, 3, 4, 5), 15);

  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => {
          const sum = f0() + f1(w.n) + f2(0, 0) + f3(0, 0, 0) + f4(0, 0, 0, 0) + f5(0, 0, 0, 0, 0);
          return { n: sum - 1 };
        },
      },
    },
    invariants: {
      small: { claim: 'n <= 1', holds: (w) => w.n <= 1 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      badF5: {
        swap: { 'sub.f5': () => 99 },
        breaks: ['small'],
      },
    },
  });

  const res = check(m);
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.deepEqual(res.subjects.sub, ['f0', 'f1', 'f2', 'f3', 'f4', 'f5']);
  assert.equal(f5(1, 2, 3, 4, 5), 15);
});

test('uses() handles live ES binding transitions including non-function and restores nested scopes', async () => {
  const modUrl =
    'data:text/javascript,' +
    encodeURIComponent(`
export let op = (n) => n + 1;
export function setOp(v) { op = v; }
`);
  const mod = (await import(modUrl)) as {
    readonly op: (n: number) => number;
    readonly setOp: (v: unknown) => void;
  };
  const sub = uses(mod);

  const w1 = sub.op;
  assert.equal(w1(2), 3);
  assert.equal(Object.getOwnPropertyDescriptor(sub, 'op')?.value, w1);

  mod.setOp(42);
  assert.equal((sub as unknown as { readonly op: unknown }).op, 42);
  assert.equal(Object.getOwnPropertyDescriptor(sub, 'op')?.value, 42);

  mod.setOp((n: number) => n + 2);
  const w2 = sub.op;
  assert.notEqual(w2, w1);
  assert.equal(w2(2), 4);

  const innerModel = model({
    subjects: { sub },
    init: [{ x: 0 }],
    actions: {
      go: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: sub.op(w.x) }),
      },
    },
    invariants: {
      ok: { claim: 'x <= 2', holds: (w) => w.x <= 2 },
    },
    terminal: (w) => w.x >= 1,
    faults: {
      boom: {
        swap: { 'sub.op': () => 100 },
        breaks: ['ok'],
      },
    },
  });

  let nestedReplayStatus = '';
  const outerModel = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      outerStep: {
        when: (w) => w.n < 2,
        next: (w) => {
          const rep = replay(innerModel, {
            init: { x: 0 },
            steps: [{ kind: 'action', action: 'go' }],
            fault: 'boom',
          });
          nestedReplayStatus = rep.status;
          const afterNested = sub.op(w.n);
          return { n: afterNested };
        },
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.n >= 2,
    faults: {
      outerBoom: {
        swap: { 'sub.op': () => 50 },
        breaks: ['bounded'],
      },
    },
  });

  const outerRes = check(outerModel);
  assert.equal(outerRes.verdict, 'verified', JSON.stringify(outerRes.failures, null, 2));
  assert.equal(nestedReplayStatus, 'violated');
  assert.deepEqual(outerRes.subjects.sub, ['op']);
  assert.equal(sub.op(10), 12);
});

test('lazy TraceStep construction matches eager traces on violations, throws, determinism, and replay', async () => {
  const modUrl =
    'data:text/javascript,' +
    encodeURIComponent('export function add(a, b) { return a + b; }');
  const mod = (await import(modUrl)) as { readonly add: (a: number, b: number) => number };
  const sub = uses(mod);

  const mViol = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      addParam: {
        params: () => [1, 2],
        when: (w) => w.n < 4,
        next: (w, p) => ({ n: sub.add(w.n, p) }),
      },
    },
    invariants: {
      underThree: { claim: 'n <= 3', holds: (w) => w.n <= 3 },
    },
    terminal: (w) => w.n >= 4,
    faults: {
      huge: { swap: { 'sub.add': () => 10 }, breaks: ['underThree'] },
    },
  });

  const resViol = check(mViol);
  assert.equal(resViol.verdict, 'counterexample');
  assert.equal(resViol.violations.length, 1);
  const trace = resViol.violations[0]!.trace;
  assert.deepEqual(trace.steps, [
    { kind: 'action', action: 'addParam', param: 2 },
    { kind: 'action', action: 'addParam', param: 2 },
  ]);
  const rep = replay(mViol, trace);
  assert.equal(rep.status, 'violated');
  assert.deepEqual(rep.violated, ['underThree']);

  const mThrow = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      addParam: {
        params: () => [1, 2],
        next: (w, p) => {
          if (p === 2) throw new Error('boom on 2');
          return { n: sub.add(w.n, p) };
        },
      },
    },
    invariants: {
      ok: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    faults: {},
  });

  const resThrow = check(mThrow);
  assert.equal(resThrow.verdict, 'invalid_model');
  const throwFailure = resThrow.failures.find((f) => f.message.includes('boom on 2'));
  assert.ok(throwFailure !== undefined);
  assert.deepEqual(throwFailure.trace?.steps, [{ kind: 'action', action: 'addParam', param: 2 }]);

  let toggle = false;
  const mDet = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      addParam: {
        params: () => [1, 2],
        next: (w, p) => {
          toggle = !toggle;
          return { n: sub.add(w.n, toggle ? p : p + 1) };
        },
      },
    },
    invariants: {
      ok: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    faults: {},
  });

  const resDet = check(mDet);
  assert.equal(resDet.verdict, 'invalid_model');
  const detFailure = resDet.failures.find((f) => f.kind === 'determinism');
  assert.ok(detFailure !== undefined);
  assert.deepEqual(detFailure.trace?.steps, [{ kind: 'action', action: 'addParam', param: 1 }]);
});
