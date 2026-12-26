import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay } from '../dist/index.js';
import type { ActionSpec, JsonValue, ModelSpec } from '../dist/index.js';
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
    }
  }
});

function compressSubtreesToDag(value: JsonValue, pool: Map<string, JsonValue>): { readonly value: JsonValue; readonly key: string } {
  if (value === null) return { value: null, key: 'null' };
  if (typeof value === 'boolean') return { value, key: value ? 'true' : 'false' };
  if (typeof value === 'number') return { value, key: Object.is(value, -0) ? '0' : String(value) };
  if (typeof value === 'string') return { value, key: JSON.stringify(value) };
  if (Array.isArray(value)) {
    const children: JsonValue[] = [];
    const childKeys: string[] = [];
    for (const item of value) {
      const c = compressSubtreesToDag(item, pool);
      children.push(c.value);
      childKeys.push(c.key);
    }
    const key = `a:[${childKeys.join(',')}]`;
    const existing = pool.get(key);
    if (existing !== undefined) return { value: existing, key };
    pool.set(key, children);
    return { value: children, key };
  }
  const obj = value as Readonly<Record<string, JsonValue>>;
  const keys = Object.keys(obj);
  const out: Record<string, JsonValue> = {};
  const entryMap = new Map<string, string>();
  for (const k of keys) {
    const c = compressSubtreesToDag(obj[k]!, pool);
    out[k] = c.value;
    entryMap.set(k, c.key);
  }
  const sortedKeys = [...keys].sort();
  const key = `o:{${sortedKeys.map((k) => `${JSON.stringify(k)}:${entryMap.get(k)!}`).join(',')}}`;
  const existing = pool.get(key);
  if (existing !== undefined) return { value: existing, key };
  pool.set(key, out);
  return { value: out, key };
}

function dagCompressSpec(spec: ModelSpec<AnyWorld>): ModelSpec<AnyWorld> {
  const compressWorld = (w: AnyWorld): AnyWorld =>
    compressSubtreesToDag(w, new Map<string, JsonValue>()).value as AnyWorld;
  return {
    ...spec,
    init: spec.init.map(compressWorld),
    actions: wrapActions(spec.actions, (next) => compressWorld(next)),
    ...(spec.environment !== undefined
      ? { environment: wrapActions(spec.environment, (next) => compressWorld(next)) }
      : {}),
  };
}

test('Metamorphic DAG-compression law preserves verdict, states, edges, and replay results across all 4 reference models', () => {
  for (const target of REFERENCE_TARGETS) {
    const cleanModel = model(target.buildClean());
    const clean = check(cleanModel);
    assert.equal(clean.verdict, 'verified', `${target.name}: clean baseline must verify`);

    const compressedModel = model(dagCompressSpec(target.buildClean()));
    const compressed = check(compressedModel);
    assert.equal(compressed.verdict, clean.verdict, `${target.name}: DAG compression changed verdict`);
    assert.equal(compressed.states, clean.states, `${target.name}: DAG compression changed state count`);
    assert.equal(compressed.edges, clean.edges, `${target.name}: DAG compression changed edge count`);

    for (const [faultName, report] of Object.entries(clean.faults)) {
      for (const [propName, violation] of Object.entries(report.violations)) {
        const cleanReplay = replay(model(target.buildClean()), violation.trace);
        const compressedReplay = replay(model(dagCompressSpec(target.buildClean())), violation.trace);
        assert.equal(
          compressedReplay.status,
          cleanReplay.status,
          `${target.name} fault "${faultName}" [${propName}]: replay status mismatch`,
        );
        assert.equal(compressedReplay.status, 'violated');
        assert.ok(
          compressedReplay.violated.includes(propName),
          `${target.name} fault "${faultName}" [${propName}]: replay missing violated property`,
        );
        assert.deepEqual(
          compressedReplay.finalState,
          cleanReplay.finalState,
          `${target.name} fault "${faultName}" [${propName}]: replay finalState mismatch`,
        );
      }
    }
  }
});
