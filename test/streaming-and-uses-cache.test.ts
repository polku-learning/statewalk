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

test('check() tracks uniform-init late-changing array fields in O(V) without per-edge canonical serialization', () => {
  type ArrayWorld = {
    readonly n: number;
    readonly a0: readonly number[];
    readonly a1: readonly number[];
    readonly a2: readonly number[];
    readonly a3: readonly number[];
    readonly a4: readonly number[];
    readonly a5: readonly number[];
    readonly a6: readonly number[];
    readonly a7: readonly number[];
  };

  const stateCount = 200;
  const fanout = 10;
  const params = Array.from({ length: fanout }, (_, i) => i + 1);
  const baseArr = Array.from({ length: 32 }, (_, i) => i);
  const altArr = Array.from({ length: 32 }, (_, i) => i + 1);

  const buildModel = (changeAt: number) => {
    const sub = uses(oracleSub);
    return model<ArrayWorld>({
      subjects: { sub },
      init: [{
        n: 0,
        a0: baseArr,
        a1: baseArr,
        a2: baseArr,
        a3: baseArr,
        a4: baseArr,
        a5: baseArr,
        a6: baseArr,
        a7: baseArr,
      }],
      actions: {
        step: {
          params: () => params,
          when: (w) => w.n < stateCount - 1,
          next: (w, p) => {
            const nextN = p === 1
              ? Math.min(stateCount - 1, sub.inc(w.n, 1))
              : (w.n === 0 ? 1 : w.n - 1);
            const arr = nextN >= changeAt ? altArr : baseArr;
            return {
              n: nextN,
              a0: arr,
              a1: arr,
              a2: arr,
              a3: arr,
              a4: arr,
              a5: arr,
              a6: arr,
              a7: arr,
            };
          },
        },
      },
      invariants: {
        nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
      },
      terminal: (w) => w.n === stateCount - 1,
      faults: {
        neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
      },
      maxStates: stateCount + 10,
    });
  };

  const lateModel = buildModel(stateCount - 1);
  const origStringify = JSON.stringify;
  let numberStringifyCalls = 0;
  JSON.stringify = ((value: unknown, replacer?: unknown, space?: unknown) => {
    if (typeof value === 'number') numberStringifyCalls += 1;
    return origStringify(value, replacer as Parameters<typeof JSON.stringify>[1], space as Parameters<typeof JSON.stringify>[2]);
  }) as typeof JSON.stringify;

  let lateRes: ReturnType<typeof check<ArrayWorld>>;
  try {
    lateRes = check(lateModel);
  } finally {
    JSON.stringify = origStringify;
  }

  assert.equal(lateRes.verdict, 'verified', JSON.stringify(lateRes.failures, null, 2));
  assert.equal(lateRes.states, stateCount);
  assert.equal(lateRes.edges, (stateCount - 1) * fanout);
  assert.equal(
    numberStringifyCalls,
    0,
    `expected zero canonicalKey JSON.stringify(number) allocations during vacuity gate 3, got ${numberStringifyCalls}`,
  );
});

test('check() preserves vacuity gate 3 soundness for uniform-init, multi-init cross-edges, -0, __proto__, reordered keys, absent paths, and stuck diagnostics', () => {
  const sub1 = uses(oracleSub);
  const crossEdgeModel = model<{ readonly tag: string; readonly n: number }>({
    subjects: { sub: sub1 },
    init: [
      { tag: 'a', n: 0 },
      { tag: 'b', n: 0 },
    ],
    actions: {
      jump: {
        when: (w) => w.tag === 'a' && w.n === 0,
        next: (w) => ({ tag: 'b', n: sub1.inc(w.n, 0) }),
      },
      finish: {
        when: (w) => w.tag === 'b' && w.n === 0,
        next: (w) => ({ tag: 'b', n: sub1.inc(w.n, 1) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.tag === 'b' && w.n === 1,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const crossRes = check(crossEdgeModel);
  assert.equal(crossRes.verdict, 'verified', JSON.stringify(crossRes.failures, null, 2));

  const sub2 = uses(oracleSub);
  const negZeroModel = model<{ readonly n: number; readonly z: number }>({
    subjects: { sub: sub2 },
    init: [{ n: 0, z: -0 }],
    actions: {
      step: {
        when: (w) => w.n === 0,
        next: (w) => ({ n: sub2.inc(w.n, 1), z: 0 }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const negZeroRes = check(negZeroModel);
  assert.equal(negZeroRes.verdict, 'invalid_model');
  assert.ok(
    negZeroRes.failures.some(
      (f) => f.kind === 'vacuity' && f.message === 'State field "z" never changes value across reachable transitions (stuck at 0)',
    ),
    JSON.stringify(negZeroRes.failures, null, 2),
  );

  const sub3 = uses(oracleSub);
  const protoInit = JSON.parse('{"n":0,"box":{"__proto__":1}}') as { readonly n: number; readonly box: Record<string, number> };
  const protoNextSame = JSON.parse('{"n":1,"box":{"__proto__":1}}') as { readonly n: number; readonly box: Record<string, number> };
  const protoStuckModel = model<{ readonly n: number; readonly box: Record<string, number> }>({
    subjects: { sub: sub3 },
    init: [protoInit],
    actions: {
      step: {
        when: (w) => w.n === 0,
        next: (w) => ({ n: sub3.inc(w.n, 1), box: protoNextSame.box }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const protoStuckRes = check(protoStuckModel);
  assert.equal(protoStuckRes.verdict, 'invalid_model');
  assert.ok(
    protoStuckRes.failures.some(
      (f) => f.kind === 'vacuity' && f.message === 'State field "box.__proto__" never changes value across reachable transitions (stuck at 1)',
    ),
    JSON.stringify(protoStuckRes.failures, null, 2),
  );

  const sub4 = uses(oracleSub);
  const protoChangedBox = JSON.parse('{"__proto__":2}') as Record<string, number>;
  const protoChangedModel = model<{ readonly n: number; readonly box: Record<string, number> }>({
    subjects: { sub: sub4 },
    init: [protoInit],
    actions: {
      step: {
        when: (w) => w.n === 0,
        next: (w) => ({ n: sub4.inc(w.n, 1), box: protoChangedBox }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const protoChangedRes = check(protoChangedModel);
  assert.equal(protoChangedRes.verdict, 'verified', JSON.stringify(protoChangedRes.failures, null, 2));

  const sub5 = uses(oracleSub);
  const reorderedObjStuckModel = model<{
    readonly n: number;
    readonly bag: Record<string, number>;
  }>({
    subjects: { sub: sub5 },
    init: [
      { n: 0, bag: {} },
      { n: 0, bag: JSON.parse('{"__proto__":1,"a":2,"b":3}') as Record<string, number> },
    ],
    actions: {
      step: {
        when: (w) => w.n === 0,
        next: (w) => ({
          n: sub5.inc(w.n, 1),
          bag: Object.keys(w.bag).length === 0
            ? {}
            : (JSON.parse('{"b":3,"a":2,"__proto__":1}') as Record<string, number>),
        }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const reorderedObjStuckRes = check(reorderedObjStuckModel);
  assert.equal(reorderedObjStuckRes.verdict, 'invalid_model');
  assert.ok(
    reorderedObjStuckRes.failures.some(
      (f) => f.kind === 'vacuity' && f.message === 'State field "bag" never changes value across reachable transitions (stuck at {"__proto__":1,"a":2,"b":3}, {})',
    ),
    JSON.stringify(reorderedObjStuckRes.failures, null, 2),
  );

  const sub6 = uses(oracleSub);
  const absentLiteralChangeModel = model<{ readonly n: number; readonly note?: string }>({
    subjects: { sub: sub6 },
    init: [{ n: 0, note: '<absent>' }],
    actions: {
      step: {
        when: (w) => w.n === 0,
        next: (w) => ({ n: sub6.inc(w.n, 1) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const absentLiteralChangeRes = check(absentLiteralChangeModel);
  assert.equal(absentLiteralChangeRes.verdict, 'verified', JSON.stringify(absentLiteralChangeRes.failures, null, 2));

  const sub7 = uses(oracleSub);
  const absentLiteralStuckModel = model<{ readonly n: number; readonly opt?: string }>({
    subjects: { sub: sub7 },
    init: [
      { n: 0 },
      { n: 0, opt: '<absent>' },
    ],
    actions: {
      step: {
        when: (w) => w.n === 0,
        next: (w) => (w.opt !== undefined ? { n: sub7.inc(w.n, 1), opt: w.opt } : { n: sub7.inc(w.n, 1) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
    },
  });

  const absentLiteralStuckRes = check(absentLiteralStuckModel);
  assert.equal(absentLiteralStuckRes.verdict, 'invalid_model');
  assert.ok(
    absentLiteralStuckRes.failures.some(
      (f) => f.kind === 'vacuity' && f.message === 'State field "opt" never changes value across reachable transitions (stuck at "<absent>")',
    ),
    JSON.stringify(absentLiteralStuckRes.failures, null, 2),
  );
});
