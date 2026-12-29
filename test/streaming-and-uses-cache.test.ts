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
  assert.equal(nextCalls, maxStates * 2);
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

test('explore() streams spec.init lazily and bounds bound() and freeze work to O(maxStates)', () => {
  const sub = uses(oracleSub);
  const maxStates = 5;
  const initCount = 2000;
  const init = Array.from({ length: initCount }, (_, i) => ({ n: i }));
  let boundCalls = 0;

  const m = model({
    subjects: { sub },
    init,
    bound: (w) => {
      boundCalls += 1;
      return w.n >= 0;
    },
    actions: {
      inc: {
        when: (w) => w.n < initCount,
        next: (w) => ({ n: sub.inc(w.n, 1) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n >= initCount,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
    maxStates,
  });

  const origFreeze = Object.freeze;
  let initFreezes = 0;
  Object.freeze = (<T>(obj: T): T => {
    if (typeof obj === 'object' && obj !== null && !Array.isArray(obj) && Object.hasOwn(obj, 'n')) {
      initFreezes += 1;
    }
    return origFreeze(obj);
  }) as typeof Object.freeze;

  let res: ReturnType<typeof check<{ readonly n: number }>>;
  try {
    res = check(m);
  } finally {
    Object.freeze = origFreeze;
  }

  assert.equal(res.verdict, 'invalid_model');
  assert.ok(res.failures.some((f) => f.kind === 'limit'));
  assert.equal(res.states, maxStates);
  assert.ok(boundCalls <= (maxStates + 1) * 2, `expected <= ${(maxStates + 1) * 2} bound() calls, got ${boundCalls}`);
  assert.ok(initFreezes <= maxStates + 1, `expected <= ${maxStates + 1} init freezes, got ${initFreezes}`);
});

test('evaluateStateTransitions() streams params() lazily on maxStates while preserving vacuity gate 5 and determinism', () => {
  const sub = uses(oracleSub);
  const maxStates = 10;
  const fanout = 2000;
  const paramObjs = Array.from({ length: fanout }, (_, i) => ({ d: i + 1 }));

  const mLimit = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => paramObjs,
        when: (w) => w.n === 0,
        next: (w, p) => ({ n: sub.inc(w.n, (p as { readonly d: number }).d) }),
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

  const origFreeze = Object.freeze;
  let paramFreezes = 0;
  Object.freeze = (<T>(obj: T): T => {
    if (typeof obj === 'object' && obj !== null && !Array.isArray(obj) && Object.hasOwn(obj, 'd')) {
      paramFreezes += 1;
    }
    return origFreeze(obj);
  }) as typeof Object.freeze;

  let resLimit: ReturnType<typeof check<{ readonly n: number }>>;
  try {
    resLimit = check(mLimit);
  } finally {
    Object.freeze = origFreeze;
  }

  assert.equal(resLimit.verdict, 'invalid_model');
  assert.ok(resLimit.failures.some((f) => f.kind === 'limit'));
  assert.equal(resLimit.states, maxStates);
  assert.ok(paramFreezes <= maxStates, `expected <= ${maxStates} param freezes, got ${paramFreezes}`);

  const mDupOnly = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => [{ d: 1 }, { d: 1 }],
        when: (w) => w.n === 0,
        next: (w, p) => ({ n: sub.inc(w.n, (p as { readonly d: number }).d) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n > 0,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const resDupOnly = check(mDupOnly);
  assert.equal(resDupOnly.verdict, 'invalid_model');
  assert.ok(resDupOnly.failures.some((f) => f.kind === 'vacuity' && f.message.includes('>= 2 distinct values')));

  let lenFlip = 0;
  const mLenNonDet = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => {
          lenFlip += 1;
          return lenFlip % 2 === 1 ? [{ d: 1 }, { d: 2 }] : [{ d: 1 }];
        },
        when: (w) => w.n === 0,
        next: (w, p) => ({ n: sub.inc(w.n, (p as { readonly d: number }).d) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n > 0,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const resLenNonDet = check(mLenNonDet);
  assert.equal(resLenNonDet.verdict, 'invalid_model');
  assert.ok(resLenNonDet.failures.some((f) => f.kind === 'determinism'));

  let elemFlip = 0;
  const mElemNonDet = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      branch: {
        params: () => {
          elemFlip += 1;
          return elemFlip % 2 === 1 ? [{ d: 1 }, { d: 2 }] : [{ d: 1 }, { d: 3 }];
        },
        when: (w) => w.n === 0,
        next: (w, p) => ({ n: sub.inc(w.n, (p as { readonly d: number }).d) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n > 0,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const resElemNonDet = check(mElemNonDet);
  assert.equal(resElemNonDet.verdict, 'invalid_model');
  assert.ok(resElemNonDet.failures.some((f) => f.kind === 'determinism'));
});

test('replay() validates step params without freezing rawParams and short-circuits on early matches', () => {
  const sub = uses(oracleSub);
  const stepsCount = 5;
  const rawParams = Array.from({ length: 200 }, (_, i) => ({ d: i + 1 }));
  const rawParamSet = new WeakSet<object>(rawParams);

  const m = model<{ readonly n: number }>({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: {
        params: (w) => (w.n < stepsCount ? rawParams : []),
        when: (w) => w.n < stepsCount,
        next: (w, p) => ({ n: sub.inc(w.n, (p as { readonly d: number }).d) }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 5', holds: (w) => w.n <= stepsCount },
    },
    terminal: (w) => w.n >= stepsCount,
    faults: {
      overflow: { swap: { 'sub.inc': (n: number) => n + 10 }, breaks: ['bounded'] },
    },
  });

  const trace = {
    init: { n: 0 },
    steps: Array.from({ length: stepsCount }, () => ({
      kind: 'action' as const,
      action: 'step',
      param: { d: 1 },
    })),
  };

  const origFreeze = Object.freeze;
  const origKeys = Object.keys;
  let paramObjFreezes = 0;
  let rawParamKeyScans = 0;

  Object.freeze = (<T>(obj: T): T => {
    if (typeof obj === 'object' && obj !== null && !Array.isArray(obj) && Object.hasOwn(obj, 'd')) {
      paramObjFreezes += 1;
    }
    return origFreeze(obj);
  }) as typeof Object.freeze;
  Object.keys = ((obj: object): string[] => {
    if (rawParamSet.has(obj)) rawParamKeyScans += 1;
    return origKeys(obj);
  }) as typeof Object.keys;

  let rep: ReturnType<typeof replay<{ readonly n: number }>>;
  try {
    rep = replay(m, trace);
  } finally {
    Object.freeze = origFreeze;
    Object.keys = origKeys;
  }

  assert.equal(rep.status, 'ok');
  assert.equal(paramObjFreezes, stepsCount, `expected ${stepsCount} step.param freezes and 0 rawParams freezes, got ${paramObjFreezes}`);
  assert.equal(rawParamKeyScans, stepsCount, `expected ${stepsCount} short-circuited rawParams scans, got ${rawParamKeyScans}`);

  const repUnknown = replay(m, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step', param: { d: 999 } }],
  });
  assert.equal(repUnknown.status, 'error');
  assert.equal(repUnknown.failedStep, 0);

  const sparseParams: Array<{ readonly d: number }> = new Array(2);
  sparseParams[1] = { d: 1 };
  const mSparse = model<{ readonly n: number }>({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: {
        params: () => sparseParams,
        when: (w) => w.n === 0,
        next: (w, p) => ({ n: sub.inc(w.n, (p as { readonly d: number }).d) }),
      },
    },
    invariants: { bounded: { claim: 'n <= 5', holds: (w) => w.n <= 5 } },
    terminal: (w) => w.n > 0,
    faults: {},
  });
  const repSparse = replay(mSparse, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step', param: { d: 1 } }],
  });
  assert.equal(repSparse.status, 'error');
  assert.equal(repSparse.failedStep, 0);
});
