import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import * as altProd from './fixtures/alt-prod.ts';
import * as counterProd from './fixtures/counter-prod.ts';

test('Dead-field vacuity trap rejects unmutated top-level and nested ghost fields', () => {
  const prod = uses(counterProd);
  const mTop = model({
    subjects: { counter: prod },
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

  const rTop = check(mTop);
  assert.equal(rTop.ok, false);
  assert.ok(rTop.failures.some((f) => f.kind === 'vacuity' && f.message.includes('"ghost"')));

  const mNested = model({
    subjects: { counter: prod },
    init: [{ lessons: { l1: { appliedWhileFrozen: 'no', count: 0 } } }],
    actions: {
      step: {
        when: (w) => w.lessons.l1.count < 2,
        next: (w) => ({
          lessons: {
            l1: {
              ...w.lessons.l1,
              count: prod.inc(w.lessons.l1.count),
            },
          },
        }),
      },
    },
    invariants: {
      bounded: {
        claim: 'count <= 2',
        holds: (w) => w.lessons.l1.count <= 2,
      },
    },
    terminal: (w) => w.lessons.l1.count === 2,
    faults: {
      overflow: {
        swap: { inc: (n: number) => n + 5 },
        breaks: ['bounded'],
      },
    },
  });

  const rNested = check(mNested);
  assert.equal(rNested.ok, false);
  assert.ok(rNested.failures.some((f) => f.kind === 'vacuity' && f.message.includes('lessons.l1.appliedWhileFrozen')));
});

test('Shared-mutable determinism trap catches mutating shared object in next() and params()', () => {
  const prod = uses(counterProd);
  const sharedNext = { x: 0 };
  let nextCalls = 0;
  const mSharedNext = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => {
          nextCalls += 1;
          sharedNext.x = prod.inc(w.x) + nextCalls;
          return sharedNext;
        },
      },
    },
    invariants: { ok: { claim: 'x >= 0', holds: (w) => w.x >= 0 } },
    terminal: (w) => w.x >= 1,
    faults: {},
  });
  const rNext = check(mSharedNext);
  assert.equal(rNext.ok, false);
  assert.ok(rNext.failures.some((f) => f.kind === 'determinism'));

  const sharedParams = [1, 2];
  let paramCalls = 0;
  const mSharedParams = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        params: () => {
          paramCalls += 1;
          sharedParams[0] = paramCalls;
          return sharedParams;
        },
        when: (w) => w.x < 1,
        next: (w, d: number) => ({ x: prod.add(w.x, d) }),
      },
    },
    invariants: { ok: { claim: 'x >= 0', holds: (w) => w.x >= 0 } },
    terminal: (w) => w.x >= 1,
    faults: {},
  });
  const rParams = check(mSharedParams);
  assert.equal(rParams.ok, false);
  assert.ok(rParams.failures.some((f) => f.kind === 'determinism'));
});

test('Double-execution determinism trap catches non-determinism in invariants, steps, bound, terminal, and reachable.goal', () => {
  const prod = uses(counterProd);

  let invFlip = false;
  const mInv = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: prod.inc(w.x) }),
      },
    },
    invariants: {
      flaky: {
        claim: 'flaky invariant',
        holds: () => {
          invFlip = !invFlip;
          return invFlip;
        },
      },
    },
    terminal: (w) => w.x === 1,
    faults: {},
  });
  assert.ok(check(mInv).failures.some((f) => f.kind === 'determinism'));

  let stepFlip = false;
  const mStep = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: prod.inc(w.x) }),
      },
    },
    invariants: { ok: { claim: 'ok', holds: (w) => w.x <= 1 } },
    steps: {
      flakyStep: {
        claim: 'flaky step',
        holds: () => {
          stepFlip = !stepFlip;
          return stepFlip;
        },
      },
    },
    terminal: (w) => w.x === 1,
    faults: {},
  });
  assert.ok(check(mStep).failures.some((f) => f.kind === 'determinism'));

  let boundFlip = false;
  const mBound = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: prod.inc(w.x) }),
      },
    },
    bound: () => {
      boundFlip = !boundFlip;
      return boundFlip;
    },
    invariants: { ok: { claim: 'ok', holds: (w) => w.x <= 1 } },
    faults: {},
  });
  assert.ok(check(mBound).failures.some((f) => f.kind === 'determinism'));

  let termFlip = false;
  const mTerm = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: prod.inc(w.x) }),
      },
    },
    invariants: { ok: { claim: 'ok', holds: (w) => w.x <= 1 } },
    terminal: () => {
      termFlip = !termFlip;
      return termFlip;
    },
    faults: {},
  });
  assert.ok(check(mTerm).failures.some((f) => f.kind === 'determinism'));

  let goalFlip = false;
  const mGoal = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: prod.inc(w.x) }),
      },
    },
    invariants: { ok: { claim: 'ok', holds: (w) => w.x <= 1 } },
    reachable: {
      flakyGoal: {
        claim: 'flaky goal',
        goal: () => {
          goalFlip = !goalFlip;
          return goalFlip;
        },
      },
    },
    terminal: (w) => w.x === 1,
    faults: {},
  });
  assert.ok(check(mGoal).failures.some((f) => f.kind === 'determinism'));
});

test('Wall-clock and RNG trap deterministically rejects Date.now(), Math.random(), performance.now(), and hidden closure state', () => {
  const prod = uses(counterProd);

  const mDateNow = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x === 0,
        next: () => ({ x: Date.now() }),
      },
    },
    invariants: { ok: { claim: 'x >= 0', holds: (w) => w.x >= 0 } },
    terminal: (w) => w.x > 0,
    faults: {},
  });
  const rDate = check(mDateNow);
  assert.equal(rDate.ok, false);
  assert.ok(rDate.failures.some((f) => f.kind === 'soundness' && f.message.includes('Date.now')));

  const mRandom = model({
    subjects: { counter: prod },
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
  const rRand = check(mRandom);
  assert.equal(rRand.ok, false);
  assert.ok(rRand.failures.some((f) => f.kind === 'soundness' && f.message.includes('Math.random')));

  const mPerf = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x === 0,
        next: () => ({ x: performance.now() }),
      },
    },
    invariants: { ok: { claim: 'x >= 0', holds: (w) => w.x >= 0 } },
    terminal: (w) => w.x > 0,
    faults: {},
  });
  const rPerf = check(mPerf);
  assert.equal(rPerf.ok, false);
  assert.ok(rPerf.failures.some((f) => f.kind === 'soundness' && f.message.includes('performance.now')));

  assert.equal(typeof Date.now(), 'number');
  assert.equal(typeof Math.random(), 'number');
  assert.equal(typeof performance.now(), 'number');

  let hidden = 0;
  const mClosure = model({
    subjects: { counter: prod },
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
  const rClosure = check(mClosure);
  assert.equal(rClosure.ok, false);
  assert.ok(rClosure.failures.some((f) => f.kind === 'determinism'));
});

test('Bound x reachable trap rejects init violating bound and permanently stuck branch hitting bound', () => {
  const prod = uses(counterProd);

  const mBadInit = model({
    subjects: { counter: prod },
    init: [{ n: 5 }],
    actions: {
      step: {
        when: (w) => w.n < 10,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    bound: (w) => w.n <= 2,
    invariants: { ok: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    faults: {},
  });
  const rBadInit = check(mBadInit);
  assert.equal(rBadInit.ok, false);
  assert.ok(rBadInit.failures.some((f) => f.kind === 'soundness' && f.message.includes('bound')));

  const mStuckBranch = model({
    subjects: { counter: prod },
    init: [{ branch: 'start', n: 0 }],
    actions: {
      goGood: {
        when: (w) => w.branch === 'start',
        next: (w) => ({ branch: 'done', n: prod.inc(w.n) }),
      },
      goStuck: {
        when: (w) => w.branch === 'start',
        next: (w) => ({ branch: 'stuck', n: prod.inc(w.n) }),
      },
      climbForever: {
        when: (w) => w.branch === 'stuck',
        next: (w) => ({ ...w, n: prod.inc(w.n) }),
      },
    },
    bound: (w) => w.n <= 2,
    invariants: { ok: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    reachable: {
      canFinish: {
        claim: 'Every state can reach done',
        goal: (w) => w.branch === 'done',
      },
    },
    terminal: (w) => w.branch === 'done',
    faults: {},
  });
  const rStuck = check(mStuckBranch);
  assert.equal(rStuck.ok, false);
  assert.ok(rStuck.truncatedByBound >= 1);
  assert.ok(rStuck.failures.some((f) => f.kind === 'reachable' && f.property === 'canFinish'));
});

test('Empty model trap rejects 0 actions, 0 properties, and 0 bound subjects', () => {
  const prod = uses(counterProd);

  const mNoActions = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {},
    invariants: { ok: { claim: 'ok', holds: () => true } },
    faults: {},
  });
  assert.equal(check(mNoActions).ok, false);
  assert.ok(check(mNoActions).failures.some((f) => f.message.includes('at least one action')));

  const mNoProps = model({
    subjects: { counter: prod },
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: prod.inc(w.x) }),
      },
    },
    invariants: {},
    terminal: (w) => w.x === 1,
    faults: {},
  });
  assert.equal(check(mNoProps).ok, false);
  assert.ok(check(mNoProps).failures.some((f) => f.message.includes('at least one property')));

  const mNoSubjects = model({
    subjects: {},
    init: [{ x: 0 }],
    actions: {
      step: {
        when: (w) => w.x < 1,
        next: (w) => ({ x: w.x + 1 }),
      },
    },
    invariants: { ok: { claim: 'x <= 1', holds: (w) => w.x <= 1 } },
    terminal: (w) => w.x === 1,
    faults: {},
  });
  assert.equal(check(mNoSubjects).ok, false);
  assert.ok(check(mNoSubjects).failures.some((f) => f.message.includes('at least one uses() subject')));
});

test('Terminal vacuity, terminal outgoing transition, and self-loop bypass traps', () => {
  const prod = uses(counterProd);

  const mTermAlwaysTrue = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { ok: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: () => true,
    faults: {
      bad: { swap: { inc: (n: number) => n + 5 }, breaks: ['ok'] },
    },
  });
  const rAlwaysTrue = check(mTermAlwaysTrue);
  assert.equal(rAlwaysTrue.ok, false);
  assert.ok(rAlwaysTrue.failures.some((f) => f.message.includes('Terminal state has outgoing') || f.message.includes('terminal() was never false')));

  const mTermOutgoing = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { ok: { claim: 'n <= 2', holds: (w) => w.n <= 2 } },
    terminal: (w) => w.n >= 1,
    faults: {
      bad: { swap: { inc: (n: number) => n + 5 }, breaks: ['ok'] },
    },
  });
  const rTermOut = check(mTermOutgoing);
  assert.equal(rTermOut.ok, false);
  assert.ok(rTermOut.failures.some((f) => f.kind === 'soundness' && f.message.includes('Terminal state has outgoing')));

  const mSelfLoop = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
      stutter: {
        when: (w) => w.n === 1,
        next: (w) => w,
      },
    },
    invariants: { ok: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    faults: {
      bad: { swap: { inc: (n: number) => n + 5 }, breaks: ['ok'] },
    },
  });
  const rSelfLoop = check(mSelfLoop);
  assert.equal(rSelfLoop.ok, false);
  assert.ok(rSelfLoop.failures.some((f) => f.kind === 'deadlock'));
  assert.ok(rSelfLoop.failures.some((f) => f.kind === 'vacuity' && f.message.includes('stutter') && f.message.includes('never fired')));
});

test('uses() requires real ES module namespace, handles frozen modules, and prevents module-wide swap name collisions', () => {
  assert.throws(() => uses({ inc: (n: number) => n + 1 }), TypeError);

  const frozenNs = Object.freeze(
    Object.assign(Object.create(null) as Record<string, unknown>, {
      [Symbol.toStringTag]: 'Module',
      inc(n: number): number {
        return n + 1;
      },
    }),
  ) as { readonly inc: (n: number) => number };
  const wrappedFrozen = uses(frozenNs);
  assert.equal(wrappedFrozen.inc(1), 2);

  const subA = uses(counterProd);
  const subB = uses(altProd);

  const mCollision = model({
    subjects: { a: subA, b: subB },
    init: [{ aVal: 0, bVal: 0 }],
    actions: {
      stepA: {
        when: (w) => w.aVal < 1,
        next: (w) => ({ ...w, aVal: subA.decide(w.aVal) }),
      },
      stepB: {
        when: (w) => w.bVal < 10,
        next: (w) => ({ ...w, bVal: subB.decide(w.bVal) }),
      },
    },
    invariants: {
      aSmall: { claim: 'aVal <= 1', holds: (w) => w.aVal <= 1 },
      bSmall: { claim: 'bVal <= 10', holds: (w) => w.bVal <= 10 },
    },
    terminal: (w) => w.aVal === 1 && w.bVal === 10,
    faults: {
      ambiguous: {
        swap: { decide: (n: number) => n + 100 },
        breaks: ['aSmall'],
      },
    },
  });
  const rCol = check(mCollision);
  assert.equal(rCol.ok, false);
  assert.ok(rCol.failures.some((f) => f.kind === 'fault' && f.message.includes('ambiguous')));

  const mQualified = model({
    subjects: { a: subA, b: subB },
    init: [{ aVal: 0, bVal: 0 }],
    actions: {
      stepA: {
        when: (w) => w.aVal < 1,
        next: (w) => ({ ...w, aVal: subA.decide(w.aVal) }),
      },
      stepB: {
        when: (w) => w.bVal < 10,
        next: (w) => ({ ...w, bVal: subB.decide(w.bVal) }),
      },
    },
    invariants: {
      aSmall: { claim: 'aVal <= 1', holds: (w) => w.aVal <= 1 },
      bSmall: { claim: 'bVal <= 10', holds: (w) => w.bVal <= 10 },
    },
    terminal: (w) => w.aVal === 1 && w.bVal === 10,
    faults: {
      breakA: {
        swap: { 'a.decide': (n: number) => n + 100 },
        breaks: ['aSmall'],
      },
      breakB: {
        swap: { 'b.decide': (n: number) => n + 100 },
        breaks: ['bSmall'],
      },
    },
  });
  const rQual = check(mQualified);
  assert.equal(rQual.ok, true, JSON.stringify(rQual.failures, null, 2));
  assert.deepEqual(rQual.faults['breakA']?.broken, ['aSmall']);
  assert.deepEqual(rQual.faults['breakB']?.broken, ['bSmall']);
});

test('replay() soundness: ok: false on violations, applies fault.swap before check(), checks final deadlock, returns current on error', () => {
  const prod = uses(counterProd);
  const m = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.n === 2,
    faults: {
      overflow: {
        swap: { 'counter.inc': (n: number) => n + 5 },
        breaks: ['bounded'],
      },
    },
  });

  const faultReplayBeforeCheck = replay(m, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step' }],
    fault: 'overflow',
  });
  assert.equal(faultReplayBeforeCheck.ok, false);
  assert.equal(faultReplayBeforeCheck.error, undefined);
  assert.deepEqual(faultReplayBeforeCheck.finalState, { n: 5 });
  assert.ok(faultReplayBeforeCheck.violated.includes('bounded'));

  const cleanReplay = replay(m, {
    init: { n: 0 },
    steps: [
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'step' },
    ],
  });
  assert.equal(cleanReplay.ok, true);
  assert.deepEqual(cleanReplay.violated, []);
  assert.deepEqual(cleanReplay.finalState, { n: 2 });

  const midError = replay(m, {
    init: { n: 0 },
    steps: [
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'unknownAction' },
    ],
  });
  assert.equal(midError.ok, false);
  assert.deepEqual(midError.finalState, { n: 1 });
  assert.ok(midError.error !== undefined);

  const mDeadlock = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { ok: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    faults: {},
  });
  const deadlockReplay = replay(mDeadlock, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step' }],
  });
  assert.equal(deadlockReplay.ok, false);
  assert.ok(deadlockReplay.violated.includes('deadlock'));
});

test('Sanitize __proto__ own keys, reject reserved "deadlock" property, and deduplicate params()', () => {
  const prod = uses(counterProd);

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
    invariants: {
      bounded: { claim: 'v <= 1', holds: (w) => w['__proto__']!.v <= 1 },
    },
    terminal: (w) => w['__proto__']!.v === 1,
    faults: {
      overflow: { swap: { inc: (n: number) => n + 5 }, breaks: ['bounded'] },
    },
  });
  const rProto = check(mProto);
  assert.equal(rProto.ok, true, JSON.stringify(rProto.failures, null, 2));
  assert.equal(Object.prototype.hasOwnProperty.call(rProto.faults['overflow']!.violations['bounded']!.trace.init, '__proto__'), true);

  const mDeadlockName = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: {
      deadlock: { claim: 'collides with reserved name', holds: (w) => w.n <= 1 },
    },
    terminal: (w) => w.n === 1,
    faults: {},
  });
  const rDeadlockName = check(mDeadlockName);
  assert.equal(rDeadlockName.ok, false);
  assert.ok(rDeadlockName.failures.some((f) => f.kind === 'soundness' && f.message.includes('deadlock')));

  let nextCount = 0;
  const mDupParams = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        params: () => [1, 1] as const,
        when: (w) => w.n < 1,
        next: (w, d: number) => {
          nextCount += 1;
          return { n: prod.add(w.n, d) };
        },
      },
    },
    invariants: { ok: { claim: 'n <= 1', holds: (w) => w.n <= 1 } },
    terminal: (w) => w.n === 1,
    faults: { bad: { swap: { add: (a: number, b: number) => a + b + 5 }, breaks: ['ok'] } },
  });
  const rDup = check(mDupParams);
  assert.equal(rDup.ok, false);
  assert.ok(rDup.failures.some((f) => f.kind === 'vacuity' && f.message.includes('params() never returned >= 2 distinct values')));
  assert.equal(rDup.edges, 1);
  assert.ok(nextCount >= 2);
});

test('Purity trap rejects in-place mutation of frozen state', () => {
  const prod = uses(counterProd);
  const m = model<{ readonly items: number[] }>({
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

  const result = check(m);
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.kind === 'purity'));
});

test('Soundness traps reject non-JSON values in state', () => {
  const prod = uses(counterProd);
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
      subjects: { counter: prod },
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
    subjects: { counter: prod },
    init: [circular],
    actions: { noop: { next: (w) => w } },
    invariants: { ok: { claim: 'ok', holds: () => true } },
    faults: {},
  });
  assert.ok(check(mCirc).failures.some((f) => f.kind === 'soundness'));
});

test('Vacuity and fault gates reject missing fault, unbreakable invariant, 1-value params, always-true when, unfired action, unused uses()', () => {
  const prod = uses(counterProd);
  const unusedProd = uses(altProd);

  const m = model({
    subjects: { counter: prod, unused: unusedProd },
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
  assert.ok(messages.some((msg) => msg.includes('had 0 invoked functions')));
  assert.ok(messages.some((msg) => msg.includes('params() never returned >= 2 distinct values')));
  assert.ok(messages.some((msg) => msg.includes('when() was never false')));
  assert.ok(messages.some((msg) => msg.includes('deadAction') && msg.includes('never fired')));
  assert.ok(messages.some((msg) => msg.includes('neverCalled') && msg.includes('never called through uses()')));
  assert.ok(messages.some((msg) => msg.includes('did not break expected property "alwaysTrue"')));
  assert.ok(messages.some((msg) => msg.includes('not broken by any declared fault')));
});

test('Deadlock check rejects non-terminal state with 0 outgoing transitions', () => {
  const prod = uses(counterProd);
  const m = model({
    subjects: { counter: prod },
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
