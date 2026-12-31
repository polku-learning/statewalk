import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, uses } from '../dist/index.js';
import * as counterProd from './fixtures/counter-prod.ts';

function expectOrderDependence(res: ReturnType<typeof check>): void {
  assert.equal(res.verdict, 'invalid_model');
  assert.ok(
    res.failures.some(
      (f) => f.kind === 'determinism' && f.message === 'Model exploration depends on action evaluation order',
    ),
    JSON.stringify(res.failures, null, 2),
  );
}

test('4-lane 128-bit digest detects target swaps, param swaps, action-key swaps, and state-outcome flips', () => {
  const prod = uses(counterProd);

  let targetCursor: unknown = null;
  let targetFirst: 'a' | 'b' | null = null;
  const targetSwapModel = model({
    subjects: { counter: prod },
    init: [{ stage: 0 }],
    actions: {
      routeAlpha: {
        when: (w) => w.stage === 0,
        next: (w) => {
          if (w !== targetCursor) {
            targetCursor = w;
            targetFirst = 'a';
          }
          return { stage: targetFirst === 'a' ? prod.inc(w.stage) : prod.inc(w.stage) + 1 };
        },
      },
      routeBeta: {
        when: (w) => w.stage === 0,
        next: (w) => {
          if (w !== targetCursor) {
            targetCursor = w;
            targetFirst = 'b';
          }
          return { stage: targetFirst === 'a' ? prod.inc(w.stage) + 1 : prod.inc(w.stage) };
        },
      },
      finish: {
        when: (w) => w.stage === 1 || w.stage === 2,
        next: () => ({ stage: 3 }),
      },
    },
    invariants: {
      bounded: { claim: 'stage <= 3', holds: (w) => w.stage <= 3 },
    },
    terminal: (w) => w.stage === 3,
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 10 }, breaks: ['bounded'] },
    },
  });
  expectOrderDependence(check(targetSwapModel));

  let paramCursor: unknown = null;
  let paramFirst: 'a' | 'b' | null = null;
  const paramSwapModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      choose: {
        params: () => ['alpha', 'beta'] as const,
        when: (w) => w.n === 0,
        next: (w, p) => {
          if (w !== paramCursor) {
            paramCursor = w;
            paramFirst = 'a';
          }
          const delta = paramFirst === 'a' ? (p === 'alpha' ? 1 : 2) : p === 'alpha' ? 2 : 1;
          return { n: prod.inc(w.n) + delta - 1 };
        },
      },
      side: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== paramCursor) {
            paramCursor = w;
            paramFirst = 'b';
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
  expectOrderDependence(check(paramSwapModel));

  let keyCursor: unknown = null;
  let keyFirst: 'action' | 'env' | null = null;
  const actionKeySwapModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      tick: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== keyCursor) {
            keyCursor = w;
            keyFirst = 'action';
          }
          return { n: keyFirst === 'action' ? prod.inc(w.n) : prod.inc(w.n) + 1 };
        },
      },
    },
    environment: {
      tick: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== keyCursor) {
            keyCursor = w;
            keyFirst = 'env';
          }
          return { n: keyFirst === 'action' ? prod.inc(w.n) + 1 : prod.inc(w.n) };
        },
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.n > 0,
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 10 }, breaks: ['bounded'] },
    },
  });
  expectOrderDependence(check(actionKeySwapModel));

  let terminalCursor: unknown = null;
  let terminalMode: 'a' | 'b' | null = null;
  const terminalFlipModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      goOne: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== terminalCursor) {
            terminalCursor = w;
            terminalMode = 'a';
          }
          return { n: prod.inc(w.n) };
        },
      },
      goTwo: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== terminalCursor) {
            terminalCursor = w;
            terminalMode = 'b';
          }
          return { n: prod.inc(w.n) + 1 };
        },
      },
      loopNonTerminal: {
        when: (w) => (terminalMode === 'a' ? w.n === 2 : w.n === 1),
        next: () => ({ n: 0 }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => (terminalMode === 'a' ? w.n === 1 : w.n === 2),
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 10 }, breaks: ['bounded'] },
    },
  });
  expectOrderDependence(check(terminalFlipModel));

  let goalCursor: unknown = null;
  let goalMode: 'a' | 'b' | null = null;
  const goalFlipModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      left: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== goalCursor) {
            goalCursor = w;
            goalMode = 'a';
          }
          return { n: prod.inc(w.n) };
        },
      },
      right: {
        when: (w) => w.n === 0,
        next: (w) => {
          if (w !== goalCursor) {
            goalCursor = w;
            goalMode = 'b';
          }
          return { n: prod.inc(w.n) + 1 };
        },
      },
      reset: {
        when: (w) => w.n > 0,
        next: () => ({ n: 0 }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    reachable: {
      hitTarget: {
        claim: 'can reach target',
        goal: (w) => (goalMode === 'a' ? w.n === 1 : w.n === 2),
      },
    },
    faults: {
      overflow: { swap: { 'counter.inc': (n: number) => n + 10 }, breaks: ['bounded'] },
      stuck: { swap: { 'counter.inc': () => 0 }, breaks: ['hitTarget'] },
    },
  });
  expectOrderDependence(check(goalFlipModel));
});

test('check() performs zero BigInt digest allocations and fault-pass runtime does not scale with unused digest string length', () => {
  const prod = uses(counterProd);
  const originalAsUintN = BigInt.asUintN;
  let bigIntAsUintNCalls = 0;

  const buildModel = (namePrefix: string, paramPrefix: string, statesCount: number) => {
    const p1 = `${paramPrefix}1`;
    const p2 = `${paramPrefix}2`;
    return model({
      subjects: { counter: prod },
      init: [{ n: 0 }],
      maxStates: statesCount + 10,
      actions: {
        [`${namePrefix}step`]: {
          params: () => [p1, p2] as const,
          when: (w, p) => w.n < statesCount - 1 && (p === p1 || w.n < statesCount - 2),
          next: (w, p) => ({ n: prod.inc(w.n) + (p === p2 ? 1 : 0) }),
        },
        [`${namePrefix}wrap`]: {
          when: (w) => w.n === statesCount - 1,
          next: () => ({ n: 0 }),
        },
      },
      invariants: {
        inv0: { claim: 'n < statesCount', holds: (w) => w.n < statesCount },
        inv1: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
        inv2: { claim: 'n !== statesCount + 1', holds: (w) => w.n !== statesCount + 1 },
        inv3: { claim: 'n !== statesCount + 2', holds: (w) => w.n !== statesCount + 2 },
        inv4: { claim: 'n !== statesCount + 3', holds: (w) => w.n !== statesCount + 3 },
      },
      faults: {
        f0: { swap: { 'counter.inc': (n: number) => (n === statesCount - 2 ? statesCount : n + 1) }, breaks: ['inv0'] },
        f1: { swap: { 'counter.inc': (n: number) => (n === statesCount - 2 ? -1 : n + 1) }, breaks: ['inv1'] },
        f2: {
          swap: { 'counter.inc': (n: number) => (n === statesCount - 2 ? statesCount + 1 : n + 1) },
          breaks: ['inv2'],
        },
        f3: {
          swap: { 'counter.inc': (n: number) => (n === statesCount - 2 ? statesCount + 2 : n + 1) },
          breaks: ['inv3'],
        },
        f4: {
          swap: { 'counter.inc': (n: number) => (n === statesCount - 2 ? statesCount + 3 : n + 1) },
          breaks: ['inv4'],
        },
      },
    });
  };

  try {
    BigInt.asUintN = ((bits: number, bigint: bigint) => {
      bigIntAsUintNCalls += 1;
      return originalAsUintN(bits, bigint);
    }) as typeof BigInt.asUintN;

    const smallModel = buildModel('a_', 'p_', 40);
    const res = check(smallModel);
    assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
    assert.equal(bigIntAsUintNCalls, 0, `expected 0 BigInt.asUintN calls during check(), got ${bigIntAsUintNCalls}`);
  } finally {
    BigInt.asUintN = originalAsUintN;
  }

  const shortModel = buildModel('a_', 'p_', 300);
  const longModel = buildModel('action_name_'.repeat(16), 'parameter_key_'.repeat(16), 300);

  check(shortModel);
  check(longModel);

  const measureMedian = (m: ReturnType<typeof buildModel>): number => {
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const start = performance.now();
      const res = check(m);
      const elapsed = performance.now() - start;
      assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
      samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    return samples[2]!;
  };

  const shortMs = measureMedian(shortModel);
  const longMs = measureMedian(longModel);
  const ratio = longMs / Math.max(shortMs, 0.1);
  assert.ok(
    ratio < 1.8,
    `expected long-name multi-fault check (${longMs.toFixed(2)} ms) not to scale sharply vs short-name (${shortMs.toFixed(2)} ms), ratio=${ratio.toFixed(2)}`,
  );
});
