import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';

type GrantWorld = {
  readonly remaining: number;
  readonly frozen: boolean;
};

const grantProd = {
  canApply(remaining: number, frozen: boolean, amount: number): boolean {
    return !frozen && remaining >= amount;
  },
  applyGrant(remaining: number, amount: number): number {
    return remaining - amount;
  },
};

test('CoverageGrant enforces 2-state steps.neverApplyWhileFrozen with zero ghost variables', () => {
  const prod = uses(grantProd);

  const grantModel = model<GrantWorld>({
    init: [{ remaining: 2, frozen: false }],
    actions: {
      apply: {
        params: () => [1, 2] as const,
        when: (w, amount: number) => prod.canApply(w.remaining, w.frozen, amount),
        next: (w, amount: number) => ({ ...w, remaining: prod.applyGrant(w.remaining, amount) }),
      },
      freeze: {
        when: (w) => !w.frozen && w.remaining > 0,
        next: (w) => ({ ...w, frozen: true }),
      },
      unfreeze: {
        when: (w) => w.frozen,
        next: (w) => ({ ...w, frozen: false }),
      },
    },
    invariants: {
      nonNegative: {
        claim: 'Remaining grant count is never negative',
        holds: (w) => w.remaining >= 0,
      },
    },
    steps: {
      neverApplyWhileFrozen: {
        claim: 'A frozen grant never has remaining coverage applied',
        holds: (prev, step, next) => !(prev.frozen && step.action === 'apply' && next.remaining < prev.remaining),
      },
    },
    reachable: {
      canExhaust: {
        claim: 'Every reachable state can eventually exhaust remaining coverage',
        goal: (w) => w.remaining === 0,
      },
    },
    terminal: (w) => w.remaining === 0 && !w.frozen,
    faults: {
      skipFrozenCheck: {
        swap: {
          canApply(remaining: number, _frozen: boolean, amount: number): boolean {
            return remaining >= amount;
          },
        },
        breaks: ['neverApplyWhileFrozen'],
      },
      allowOverdraw: {
        swap: {
          canApply(remaining: number, frozen: boolean, _amount: number): boolean {
            return !frozen && remaining > 0;
          },
        },
        breaks: ['nonNegative', 'canExhaust'],
      },
    },
  });

  const result = check(grantModel);
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));

  const frozenViol = result.faults['skipFrozenCheck']?.violations['neverApplyWhileFrozen'];
  assert.ok(frozenViol !== undefined);
  assert.equal(frozenViol.kind, 'step');
  assert.equal(frozenViol.trace.steps.length, 2);
  assert.equal(frozenViol.trace.steps[0]?.action, 'freeze');
  assert.equal(frozenViol.trace.steps[1]?.action, 'apply');

  const replayed = replay(grantModel, frozenViol.trace);
  assert.equal(replayed.ok, true, replayed.error);
  assert.ok(replayed.violated.includes('neverApplyWhileFrozen'));
});
