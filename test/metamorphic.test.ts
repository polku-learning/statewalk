import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, uses } from '../dist/index.js';
import type { ActionSpec, FaultSpec, JsonValue, ModelSpec } from '../dist/index.js';
import * as counterProd from './fixtures/counter-prod.ts';
import {
  buildConfigSecretCacheSpec,
  buildCoverageGrantSpec,
  buildOutboxSpec,
  buildQueueOnceAckSpec,
} from './fixtures/reference-models.ts';
import * as constantCacheProd from './fixtures/constant-cache-prod.ts';
import * as constantGrantProd from './fixtures/constant-grant-prod.ts';
import * as constantOutboxProd from './fixtures/constant-outbox-prod.ts';
import * as constantQueueProd from './fixtures/constant-queue-prod.ts';

type AnyWorld = Record<string, JsonValue>;

type ReferenceTarget = {
  readonly name: string;
  readonly buildClean: () => ModelSpec<AnyWorld>;
  readonly buildConstantSubject: () => ModelSpec<AnyWorld>;
};

const REFERENCE_TARGETS: readonly ReferenceTarget[] = [
  {
    name: 'QueueOnceAck',
    buildClean: () => buildQueueOnceAckSpec() as unknown as ModelSpec<AnyWorld>,
    buildConstantSubject: () =>
      buildQueueOnceAckSpec(constantQueueProd) as unknown as ModelSpec<AnyWorld>,
  },
  {
    name: 'CoverageGrant',
    buildClean: () => buildCoverageGrantSpec() as unknown as ModelSpec<AnyWorld>,
    buildConstantSubject: () =>
      buildCoverageGrantSpec(constantGrantProd) as unknown as ModelSpec<AnyWorld>,
  },
  {
    name: 'ConfigSecretCache',
    buildClean: () => buildConfigSecretCacheSpec() as unknown as ModelSpec<AnyWorld>,
    buildConstantSubject: () =>
      buildConfigSecretCacheSpec(constantCacheProd) as unknown as ModelSpec<AnyWorld>,
  },
  {
    name: 'Outbox',
    buildClean: () => buildOutboxSpec() as unknown as ModelSpec<AnyWorld>,
    buildConstantSubject: () =>
      buildOutboxSpec(constantOutboxProd) as unknown as ModelSpec<AnyWorld>,
  },
];

function wrapActions(
  actions: Readonly<Record<string, ActionSpec<AnyWorld>>>,
  mapNext: (next: AnyWorld, prev: AnyWorld) => AnyWorld,
): Record<string, ActionSpec<AnyWorld>> {
  const out: Record<string, ActionSpec<AnyWorld>> = {};
  for (const [k, a] of Object.entries(actions)) {
    out[k] = {
      ...(a.params !== undefined ? { params: a.params } : {}),
      ...(a.when !== undefined ? { when: a.when } : {}),
      next: (w, p) => mapNext(a.next(w, p), w),
    };
  }
  return out;
}

type Corruption = {
  readonly name: string;
  readonly apply: (target: ReferenceTarget) => ModelSpec<AnyWorld>;
  readonly expectedVerdicts: readonly ('counterexample' | 'invalid_model')[];
};

const CORRUPTIONS: readonly Corruption[] = [
  {
    name: 'constant-returning subject function',
    apply: (t) => t.buildConstantSubject(),
    expectedVerdicts: ['counterexample', 'invalid_model'],
  },
  {
    name: 'deleted fault',
    apply: (t) => ({ ...t.buildClean(), faults: {} }),
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'no-op self-loop action',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        actions: {
          ...base.actions,
          noopStutter: { next: (w) => w },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'nested constant ghost field',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, meta: { ghost: 'const' } })),
        actions: wrapActions(base.actions, (next, prev) => ({ ...next, meta: prev['meta']! })),
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, meta: prev['meta']! })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'array-nested constant ghost field',
    apply: (t) => {
      const base = t.buildClean();
      const bumpItems = (prev: AnyWorld): readonly AnyWorld[] => {
        const prevItems = prev['items'] as readonly { readonly ghost: string; readonly n: number }[];
        const currN = prevItems[0]?.n ?? 0;
        return [{ ghost: 'const', n: currN === 0 ? 1 : 0 }];
      };
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, items: [{ ghost: 'const', n: 0 }] })),
        actions: wrapActions(base.actions, (next, prev) => ({ ...next, items: bumpItems(prev) })),
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, items: bumpItems(prev) })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'multi-init immutable ghost field',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        init: base.init.flatMap((w) => [
          { ...w, ghost: 'a' },
          { ...w, ghost: 'b' },
        ]),
        actions: wrapActions(base.actions, (next, prev) => ({ ...next, ghost: prev['ghost']! })),
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, ghost: prev['ghost']! })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'when relaxation',
    apply: (t) => {
      const base = t.buildClean();
      const firstKey = Object.keys(base.actions)[0]!;
      const firstAction = base.actions[firstKey]!;
      return {
        ...base,
        actions: {
          ...base.actions,
          [firstKey]: {
            ...(firstAction.params !== undefined ? { params: firstAction.params } : {}),
            when: () => true,
            next: firstAction.next,
          },
        },
      };
    },
    expectedVerdicts: ['counterexample', 'invalid_model'],
  },
  {
    name: 'bound tightening',
    apply: (t) => {
      const base = t.buildClean();
      const initKey = JSON.stringify(base.init[0]);
      return {
        ...base,
        bound: (w) => JSON.stringify(w) === initKey,
      };
    },
    expectedVerdicts: ['counterexample', 'invalid_model'],
  },
  {
    name: 'duplicate params',
    apply: (t) => {
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params !== undefined) ?? Object.keys(base.actions)[0]!;
      const targetAction = base.actions[targetKey]!;
      return {
        ...base,
        actions: {
          ...base.actions,
          [targetKey]: {
            ...targetAction,
            params: () => {
              const sample = targetAction.params !== undefined ? targetAction.params(base.init[0]!)[0] : 1;
              return [sample, sample];
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'shared mutable order-dependent state',
    apply: (t) => {
      const base = t.buildClean();
      let sharedFlag = false;
      const firstKey = Object.keys(base.actions)[0]!;
      const firstAction = base.actions[firstKey]!;
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, probe: 0 })),
        actions: {
          readShared: {
            when: (w) => sharedFlag && w['probe'] === 0 && !(base.terminal?.(w) ?? false),
            next: (w) => ({ ...w, probe: 1 }),
          },
          ...wrapActions(base.actions, (next, prev) => ({ ...next, probe: prev['probe']! })),
          [firstKey]: {
            ...(firstAction.params !== undefined ? { params: firstAction.params } : {}),
            ...(firstAction.when !== undefined ? { when: firstAction.when } : {}),
            next: (w, p) => {
              sharedFlag = true;
              return { ...firstAction.next(w, p), probe: w['probe']! };
            },
          },
        },
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, probe: prev['probe']! })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'terminal outgoing edge',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, escaped: false })),
        actions: {
          ...wrapActions(base.actions, (next, prev) => ({ ...next, escaped: prev['escaped']! })),
          escapeTerminal: {
            when: (w) => (base.terminal !== undefined ? base.terminal(w) : false) && w['escaped'] === false,
            next: (w) => ({ ...w, escaped: true }),
          },
        },
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, escaped: prev['escaped']! })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'observable Math.random() nondeterminism in next',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, nonce: 0 })),
        actions: wrapActions(base.actions, (next) => ({ ...next, nonce: Math.random() })),
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, nonce: prev['nonce']! })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'observable crypto.randomUUID() nondeterminism in next',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, reqId: 'init' })),
        actions: wrapActions(base.actions, (next) => ({ ...next, reqId: crypto.randomUUID() })),
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, reqId: prev['reqId']! })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'getter smuggling in next',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          let reads = 0;
          const out: AnyWorld = { ...next };
          Object.defineProperty(out, 'smuggled', {
            enumerable: true,
            get() {
              reads += 1;
              return reads === 1 ? 1 : Number.NaN;
            },
          });
          return out;
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call getter smuggling in next',
    apply: (t) => {
      const base = t.buildClean();
      let calls = 0;
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          calls += 1;
          if (calls % 2 === 1) return next;
          const out: AnyWorld = { ...next };
          Object.defineProperty(out, 'smuggledSecond', {
            enumerable: true,
            get() {
              return 1;
            },
          });
          return out;
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call nondeterminism in params',
    apply: (t) => {
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params !== undefined) ?? Object.keys(base.actions)[0]!;
      const targetAction = base.actions[targetKey]!;
      let calls = 0;
      return {
        ...base,
        actions: {
          ...base.actions,
          [targetKey]: {
            ...targetAction,
            params: (w) => {
              calls += 1;
              const baseParams = targetAction.params !== undefined ? targetAction.params(w) : [1, 2];
              return calls % 2 === 1 ? [...baseParams] : [...baseParams, { extra: calls }];
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'undefined fault swap',
    apply: (t) => {
      const base = t.buildClean();
      const aux = uses(counterProd);
      const firstFaultKey = Object.keys(base.faults)[0]!;
      const firstFault = base.faults[firstFaultKey]!;
      return {
        ...base,
        subjects: { ...base.subjects, aux },
        init: base.init.map((w) => ({ ...w, auxPhase: 0 })),
        actions: {
          ...wrapActions(base.actions, (next, prev) => ({ ...next, auxPhase: prev['auxPhase']! })),
          auxStep: {
            when: (w) => !(base.terminal?.(w) ?? false) && w['auxPhase'] === 0,
            next: (w) => ({ ...w, auxPhase: aux.inc(0) }),
          },
        },
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, auxPhase: prev['auxPhase']! })) }
          : {}),
        faults: {
          ...base.faults,
          [firstFaultKey]: {
            ...firstFault,
            swap: {
              ...firstFault.swap,
              'aux.inc': undefined,
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'non-function fault swap',
    apply: (t) => {
      const base = t.buildClean();
      const firstFaultKey = Object.keys(base.faults)[0]!;
      const firstFault = base.faults[firstFaultKey]!;
      const firstSwapKey = Object.keys(firstFault.swap)[0]!;
      const badSwap = {
        ...firstFault.swap,
        [firstSwapKey]: 123,
      } as unknown as FaultSpec['swap'];
      return {
        ...base,
        faults: {
          ...base.faults,
          [firstFaultKey]: {
            ...firstFault,
            swap: badSwap,
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'uncalled fault swap',
    apply: (t) => {
      const base = t.buildClean();
      const aux = uses(counterProd);
      const firstFaultKey = Object.keys(base.faults)[0]!;
      const firstFault = base.faults[firstFaultKey]!;
      return {
        ...base,
        subjects: { ...base.subjects, aux },
        init: base.init.map((w) => ({ ...w, auxPhase: 0 })),
        actions: {
          ...wrapActions(base.actions, (next, prev) => ({ ...next, auxPhase: prev['auxPhase']! })),
          auxStep1: {
            when: (w) => !(base.terminal?.(w) ?? false) && w['auxPhase'] === 0,
            next: (w) => ({ ...w, auxPhase: aux.inc(0) }),
          },
          auxStep2: {
            when: (w) => !(base.terminal?.(w) ?? false) && w['auxPhase'] === 1,
            next: (w) => ({ ...w, auxPhase: aux.add(1, 1) }),
          },
        },
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, auxPhase: prev['auxPhase']! })) }
          : {}),
        faults: {
          ...base.faults,
          [firstFaultKey]: {
            ...firstFault,
            swap: {
              ...firstFault.swap,
              'aux.inc': () => 0,
              'aux.add': () => 99,
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
];

test('Metamorphic corruption loop rejects 100% of mechanical corruptions across all 4 reference models', () => {
  const origDate = globalThis.Date;
  const origDateNow = Date.now;
  const origMathRandom = Math.random;
  const origPerfNow = performance.now;
  const origRandomUUID = crypto.randomUUID;
  const origGetRandomValues = crypto.getRandomValues;
  for (const target of REFERENCE_TARGETS) {
    const clean = check(model(target.buildClean()));
    assert.equal(clean.verdict, 'verified', `${target.name} clean baseline must verify`);
    assert.equal(globalThis.Date, origDate);
    assert.equal(Date.now, origDateNow);
    assert.equal(Math.random, origMathRandom);
    assert.equal(performance.now, origPerfNow);
    assert.equal(crypto.randomUUID, origRandomUUID);
    assert.equal(crypto.getRandomValues, origGetRandomValues);

    for (const corruption of CORRUPTIONS) {
      const mutated = check(model(corruption.apply(target)));
      assert.ok(
        corruption.expectedVerdicts.includes(mutated.verdict as 'counterexample' | 'invalid_model'),
        `${target.name} + "${corruption.name}": expected ${corruption.expectedVerdicts.join('|')}, got "${mutated.verdict}"`,
      );
      if (
        corruption.name === 'shared mutable order-dependent state' ||
        corruption.name.includes('random') ||
        corruption.name === 'second-call nondeterminism in params'
      ) {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'determinism'),
          `${target.name} + "${corruption.name}": must trigger determinism failure`,
        );
      }
      if (
        corruption.name === 'array-nested constant ghost field' ||
        corruption.name === 'nested constant ghost field'
      ) {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'vacuity' && f.message.includes('(stuck at "const")')),
          `${target.name} + "${corruption.name}": must trigger vacuity failure with stuck value`,
        );
      }
      if (corruption.name === 'no-op self-loop action') {
        assert.ok(
          mutated.failures.some(
            (f) => f.kind === 'vacuity' && f.message.includes('(all attempts were self-loops)'),
          ),
          `${target.name} + "${corruption.name}": must trigger vacuity failure with self-loop cause`,
        );
      }
      if (corruption.name === 'multi-init immutable ghost field') {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'vacuity' && f.message.includes('(stuck at "a", "b")')),
          `${target.name} + "${corruption.name}": must trigger vacuity failure with all stuck values`,
        );
      }
      if (
        corruption.name === 'getter smuggling in next' ||
        corruption.name === 'second-call getter smuggling in next'
      ) {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'soundness'),
          `${target.name} + "${corruption.name}": must trigger soundness failure`,
        );
      }
      if (
        corruption.name === 'undefined fault swap' ||
        corruption.name === 'non-function fault swap'
      ) {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'fault' && f.message.includes('must be a function')),
          `${target.name} + "${corruption.name}": must trigger fault failure for non-function swap`,
        );
        assert.equal(
          mutated.failures.some((f) => f.kind === 'soundness'),
          false,
          `${target.name} + "${corruption.name}": must not crash with soundness failure`,
        );
      }
      if (corruption.name === 'uncalled fault swap') {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'fault' && f.message.includes('never invoked during fault exploration')),
          `${target.name} + "${corruption.name}": must trigger fault failure for uncalled swap`,
        );
      }
    }
  }
});
