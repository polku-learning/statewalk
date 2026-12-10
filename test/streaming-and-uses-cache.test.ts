import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import * as oracleSub from './fixtures/oracle-subjects.ts';

test('explore() stops evaluating transitions immediately on maxStates limit', () => {
  const sub = uses(oracleSub);
  const fanout = 2000;
  const maxStates = 100;
  const params = Array.from({ length: fanout }, (_, i) => i + 1);
  let nextCalls = 0;

  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => params,
        when: (w) => w.n === 0,
        next: (w, p) => {
          nextCalls += 1;
          return { n: sub.inc(w.n, p) };
        },
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n > 0,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
    maxStates,
  });

  const res = check(m);
  assert.equal(res.verdict, 'invalid_model');
  assert.ok(res.failures.some((f) => f.kind === 'limit'));
  assert.equal(res.states, maxStates);
  assert.ok(nextCalls <= maxStates * 2, `expected <= ${maxStates * 2} next() calls, got ${nextCalls}`);
});

test('fault pass stops evaluating transitions immediately when stopWhenBroken is satisfied', () => {
  const sub = uses(oracleSub);
  const fanout = 1000;
  const params = Array.from({ length: fanout }, (_, i) => i + 1);
  let faultMode = false;
  let faultNextCalls = 0;

  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => params,
        when: (w) => w.n === 0,
        next: (w, p) => {
          const val = sub.inc(w.n, p);
          if (faultMode) faultNextCalls += 1;
          return { n: val };
        },
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n > 0,
    faults: {
      breakFirst: {
        swap: {
          'sub.inc': () => {
            faultMode = true;
            return -1;
          },
        },
        breaks: ['nonNeg'],
      },
    },
  });

  const res = check(m);
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(faultNextCalls, 2, `expected 2 next() calls in fault run, got ${faultNextCalls}`);
});

test('replay() checkReplayReachable aborts immediately on maxStates without evaluating full fanout', () => {
  const sub = uses(oracleSub);
  const fanout = 1000;
  const maxStates = 10;
  const params = Array.from({ length: fanout }, (_, i) => i + 1);
  let nextCalls = 0;

  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => params,
        when: (w) => w.n === 0,
        next: (w, p) => {
          nextCalls += 1;
          return { n: sub.inc(w.n, p) };
        },
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    reachable: {
      neverGoal: { claim: 'can reach -999', goal: (w) => w.n === -999 },
    },
    terminal: (w) => w.n > 0,
    faults: {},
    maxStates,
  });

  const res = replay(m, { init: { n: 0 }, steps: [] });
  assert.equal(res.status, 'error');
  assert.match(res.error, /maxStates/);
  assert.equal(nextCalls, fanout + maxStates);
});

test('uses() caches wrapper identity, refreshes on live ES module binding change, and isolates faults per proxy', async () => {
  const liveUrl =
    'data:text/javascript,' +
    encodeURIComponent(
      'export let compute = (n) => n + 1; export function setCompute(fn) { compute = fn; }',
    );
  const liveMod = (await import(liveUrl)) as {
    readonly compute: (n: number) => number;
    readonly setCompute: (fn: (n: number) => number) => void;
  };

  const subA = uses(liveMod);
  const subB = uses(liveMod);

  const firstA = subA.compute;
  assert.equal(subA.compute, firstA);
  assert.equal(Object.getOwnPropertyDescriptor(subA, 'compute')?.value, firstA);
  assert.notEqual(subA.compute, subB.compute);
  assert.equal(firstA(1), 2);
  assert.equal(subB.compute(1), 2);

  liveMod.setCompute((n: number) => n + 10);
  const refreshedA = subA.compute;
  assert.notEqual(refreshedA, firstA);
  assert.equal(subA.compute, refreshedA);
  assert.equal(refreshedA(1), 11);
  assert.equal(subB.compute(1), 11);

  liveMod.setCompute((n: number) => n + 1);
  const stableA = subA.compute;
  const stableB = subB.compute;
  assert.equal(subA.compute, stableA);
  assert.equal(subB.compute, stableB);

  const m = model({
    subjects: { a: subA, b: subB },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: stableA(w.n) + (stableB(0) - 1) }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.n === 2,
    faults: {
      breakAOnly: {
        swap: { 'a.compute': (n: number) => n + 10 },
        breaks: ['bounded'],
      },
    },
  });

  const res = check(m);
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(subA.compute(5), 6);
  assert.equal(subB.compute(5), 6);
});

test('fault pass stops immediately on step invariant violation and swap-pop remainingPaths enforces vacuity gate 3 on wide states', () => {
  const sub = uses(oracleSub);
  const fanout = 1000;
  const params = Array.from({ length: fanout }, (_, i) => i + 1);
  let faultMode = false;
  let faultNextCalls = 0;

  const mStepFault = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => params,
        when: (w) => w.n === 0,
        next: (w, p) => {
          const val = sub.inc(w.n, p);
          if (faultMode) faultNextCalls += 1;
          return { n: val };
        },
      },
    },
    invariants: {},
    steps: {
      incOnly: {
        claim: 'n increases',
        holds: (prev, _step, next) => next.n > prev.n,
      },
    },
    terminal: (w) => w.n > 0,
    faults: {
      noInc: {
        swap: {
          'sub.inc': () => {
            faultMode = true;
            return 0;
          },
        },
        breaks: ['incOnly'],
      },
    },
  });

  const resStep = check(mStepFault);
  assert.equal(resStep.verdict, 'verified', JSON.stringify(resStep.failures, null, 2));
  assert.equal(faultNextCalls, 2);

  const initWide: Record<string, number> = {};
  for (let i = 0; i < 30; i += 1) initWide[`f${i}`] = 0;

  const mWideStuck = model<Record<string, number>>({
    subjects: { sub },
    init: [initWide],
    actions: {
      bumpMost: {
        when: (w) => (w.f0 ?? 0) < 1,
        next: (w) => {
          const next: Record<string, number> = { ...w };
          for (let i = 0; i < 29; i += 1) next[`f${i}`] = sub.inc(w[`f${i}`] ?? 0);
          return next;
        },
      },
    },
    invariants: {
      bounded: { claim: 'f0 <= 1', holds: (w) => (w.f0 ?? 0) <= 1 },
    },
    terminal: (w) => (w.f0 ?? 0) === 1,
    faults: {
      overflow: { swap: { 'sub.inc': (n: number) => n + 5 }, breaks: ['bounded'] },
    },
  });

  const resWideStuck = check(mWideStuck);
  assert.equal(resWideStuck.verdict, 'invalid_model');
  assert.ok(resWideStuck.failures.some((f) => f.kind === 'vacuity' && f.message.includes('f29')));
});
