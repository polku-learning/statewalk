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
import * as oracleSub from './fixtures/oracle-subjects.ts';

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
  gateWhen?: (prev: AnyWorld) => boolean,
): Record<string, ActionSpec<AnyWorld>> {
  const out: Record<string, ActionSpec<AnyWorld>> = {};
  for (const [k, a] of Object.entries(actions)) {
    const wrappedWhen =
      gateWhen !== undefined
        ? (w: AnyWorld, p: unknown): boolean => gateWhen(w) && (a.when === undefined || a.when(w, p))
        : a.when;
    out[k] = {
      ...(a.params !== undefined ? { params: a.params } : {}),
      ...(wrappedWhen !== undefined ? { when: wrappedWhen } : {}),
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
    name: 'when-disabled dummy param',
    apply: (t) => {
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params === undefined)!;
      const targetAction = base.actions[targetKey]!;
      return {
        ...base,
        actions: {
          ...base.actions,
          [targetKey]: {
            params: () => ['real', 'dummy'],
            when: (w, p) => p === 'real' && (targetAction.when !== undefined ? targetAction.when(w, undefined) : true),
            next: (w) => targetAction.next(w, undefined),
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'coupled gate-2 dummy param',
    apply: (t) => {
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params === undefined)!;
      const targetAction = base.actions[targetKey]!;
      return {
        ...base,
        actions: {
          ...base.actions,
          [targetKey]: {
            params: (w) =>
              (targetAction.when !== undefined ? targetAction.when(w, undefined) : true)
                ? [1, 2, 999]
                : [999],
            when: (_w, p) => p !== 999,
            next: (w) => targetAction.next(w, undefined),
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'self-loop-only dummy param',
    apply: (t) => {
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params === undefined)!;
      const targetAction = base.actions[targetKey]!;
      return {
        ...base,
        actions: {
          ...base.actions,
          [targetKey]: {
            params: () => ['real', 'selfLoopDummy'],
            ...(targetAction.when !== undefined ? { when: (w) => targetAction.when!(w, undefined) } : {}),
            next: (w, p) => (p === 'selfLoopDummy' ? w : targetAction.next(w, undefined)),
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'bound-pruned dummy param',
    apply: (t) => {
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params === undefined)!;
      const targetAction = base.actions[targetKey]!;
      return {
        ...base,
        bound: (w) => !('__pruned' in w) && (base.bound !== undefined ? base.bound(w) : true),
        actions: {
          ...base.actions,
          [targetKey]: {
            params: () => ['real', 'boundDummy'],
            ...(targetAction.when !== undefined ? { when: (w) => targetAction.when!(w, undefined) } : {}),
            next: (w, p) => (p === 'boundDummy' ? { ...w, __pruned: true } : targetAction.next(w, undefined)),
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
    name: 'bound-pruned terminal outgoing edge',
    apply: (t) => {
      const base = t.buildClean();
      const gateProbe = (w: AnyWorld): boolean => w['probe'] === 1;
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, probe: 0 })),
        bound: (w) => (base.bound === undefined || base.bound(w)) && (w['probe'] as number) <= 1,
        actions: {
          ...wrapActions(base.actions, (next, prev) => ({ ...next, probe: prev['probe']! }), gateProbe),
          bumpProbe: {
            when: (w) => w['probe'] === 0 || (base.terminal !== undefined ? base.terminal(w) : false),
            next: (w) => ({ ...w, probe: (w['probe'] as number) + 1 }),
          },
        },
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, probe: prev['probe']! }), gateProbe) }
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
    name: 'array subclass in next',
    apply: (t) => {
      class SubArray<T> extends Array<T> {}
      const base = t.buildClean();
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          const arr = new SubArray<number>();
          arr.push(1);
          return { ...next, subArr: arr };
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call array subclass in next',
    apply: (t) => {
      class SubArray<T> extends Array<T> {}
      const base = t.buildClean();
      let calls = 0;
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          calls += 1;
          if (calls % 2 === 1) return { ...next, subArr: [1] };
          const arr = new SubArray<number>();
          arr.push(1);
          return { ...next, subArr: arr };
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'extra array property in next',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          const arr: number[] = [1];
          (arr as unknown as Record<string, unknown>)['extra'] = 'hidden';
          return { ...next, extraArr: arr };
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call extra array property in next',
    apply: (t) => {
      const base = t.buildClean();
      let calls = 0;
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          calls += 1;
          if (calls % 2 === 1) return { ...next, extraArr: [1] };
          const arr: number[] = [1];
          (arr as unknown as Record<string, unknown>)['extra'] = 'hidden';
          return { ...next, extraArr: arr };
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'own array symbol in next',
    apply: (t) => {
      const sym = Symbol('arrSym');
      const base = t.buildClean();
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          const arr: number[] = [1];
          (arr as unknown as Record<symbol, unknown>)[sym] = 'hidden';
          return { ...next, symArr: arr };
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call own array symbol in next',
    apply: (t) => {
      const sym = Symbol('arrSym');
      const base = t.buildClean();
      let calls = 0;
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          calls += 1;
          if (calls % 2 === 1) return { ...next, symArr: [1] };
          const arr: number[] = [1];
          (arr as unknown as Record<symbol, unknown>)[sym] = 'hidden';
          return { ...next, symArr: arr };
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'non-enumerable object property in next',
    apply: (t) => {
      const base = t.buildClean();
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          const out: AnyWorld = { ...next };
          Object.defineProperty(out, 'hidden', { value: 1, enumerable: false });
          return out;
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call non-enumerable object property in next',
    apply: (t) => {
      const base = t.buildClean();
      let calls = 0;
      return {
        ...base,
        actions: wrapActions(base.actions, (next) => {
          calls += 1;
          if (calls % 2 === 1) return next;
          const out: AnyWorld = { ...next };
          Object.defineProperty(out, 'hidden', { value: 1, enumerable: false });
          return out;
        }),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'array subclass in params',
    apply: (t) => {
      class SubArray<T> extends Array<T> {}
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params !== undefined) ?? Object.keys(base.actions)[0]!;
      const targetAction = base.actions[targetKey]!;
      return {
        ...base,
        actions: {
          ...base.actions,
          [targetKey]: {
            ...targetAction,
            params: (w) => {
              const baseParams = targetAction.params !== undefined ? targetAction.params(w) : [1, 2];
              const sub = new SubArray<unknown>();
              for (const item of baseParams) sub.push(item);
              return sub;
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call array subclass in params',
    apply: (t) => {
      class SubArray<T> extends Array<T> {}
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
              if (calls % 2 === 1) return [...baseParams];
              const sub = new SubArray<unknown>();
              for (const item of baseParams) sub.push(item);
              return sub;
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'extra array property in params',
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
            params: (w) => {
              const baseParams = targetAction.params !== undefined ? [...targetAction.params(w)] : [1, 2];
              (baseParams as unknown as Record<string, unknown>)['extra'] = 'hidden';
              return baseParams;
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call extra array property in params',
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
              const baseParams = targetAction.params !== undefined ? [...targetAction.params(w)] : [1, 2];
              if (calls % 2 === 0) {
                (baseParams as unknown as Record<string, unknown>)['extra'] = 'hidden';
              }
              return baseParams;
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'own array symbol in params',
    apply: (t) => {
      const sym = Symbol('paramsSym');
      const base = t.buildClean();
      const targetKey = Object.keys(base.actions).find((k) => base.actions[k]!.params !== undefined) ?? Object.keys(base.actions)[0]!;
      const targetAction = base.actions[targetKey]!;
      return {
        ...base,
        actions: {
          ...base.actions,
          [targetKey]: {
            ...targetAction,
            params: (w) => {
              const baseParams = targetAction.params !== undefined ? [...targetAction.params(w)] : [1, 2];
              (baseParams as unknown as Record<symbol, unknown>)[sym] = 'hidden';
              return baseParams;
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call own array symbol in params',
    apply: (t) => {
      const sym = Symbol('paramsSym');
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
              const baseParams = targetAction.params !== undefined ? [...targetAction.params(w)] : [1, 2];
              if (calls % 2 === 0) {
                (baseParams as unknown as Record<symbol, unknown>)[sym] = 'hidden';
              }
              return baseParams;
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'non-enumerable object property in params',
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
              const p1: Record<string, unknown> = { v: 1 };
              Object.defineProperty(p1, 'hidden', { value: 1, enumerable: false });
              return [p1, { v: 2 }];
            },
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'second-call non-enumerable object property in params',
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
            params: () => {
              calls += 1;
              const p1: Record<string, unknown> = { v: 1 };
              if (calls % 2 === 0) {
                Object.defineProperty(p1, 'hidden', { value: 1, enumerable: false });
              }
              return [p1, { v: 2 }];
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
  {
    name: 'oracle-only uses() and fault swap',
    apply: (t) => {
      const base = t.buildClean();
      const oracleOnly = uses(oracleSub);
      const invariants: Record<string, ModelSpec<AnyWorld>['invariants'][string]> = {};
      const allProps: string[] = [];
      for (const [k, inv] of Object.entries(base.invariants)) {
        allProps.push(k);
        invariants[k] = {
          claim: inv.claim,
          holds: (w) => oracleOnly.identity(1) === 1 && inv.holds(w),
        };
      }
      const steps =
        base.steps !== undefined
          ? Object.fromEntries(
              Object.entries(base.steps).map(([k, st]) => {
                allProps.push(k);
                return [
                  k,
                  {
                    claim: st.claim,
                    holds: (prev: AnyWorld, info: Parameters<typeof st.holds>[1], next: AnyWorld) =>
                      oracleOnly.identity(1) === 1 && st.holds(prev, info, next),
                  },
                ];
              }),
            )
          : undefined;
      const reachable =
        base.reachable !== undefined
          ? Object.fromEntries(
              Object.entries(base.reachable).map(([k, r]) => {
                allProps.push(k);
                return [
                  k,
                  {
                    claim: r.claim,
                    goal: (w: AnyWorld) => oracleOnly.identity(1) === 1 && r.goal(w),
                  },
                ];
              }),
            )
          : undefined;
      return {
        ...base,
        subjects: { oracleOnly },
        invariants,
        ...(steps !== undefined ? { steps } : {}),
        ...(reachable !== undefined ? { reachable } : {}),
        faults: {
          oracleSwap: {
            swap: { 'oracleOnly.identity': () => 0 },
            breaks: allProps,
          },
        },
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
  {
    name: 'order-dependent transition permutation',
    apply: (t) => {
      const base = t.buildClean();
      let stateCursor: unknown = null;
      let firstAtState: 'A' | 'B' | null = null;
      return {
        ...base,
        init: base.init.map((w) => ({ ...w, slot: 0 })),
        actions: {
          ...wrapActions(base.actions, (next, prev) => ({ ...next, slot: prev['slot']! })),
          flipA: {
            when: (w) => w['slot'] === 0 && !(base.terminal?.(w) ?? false),
            next: (w) => {
              if (w !== stateCursor) {
                stateCursor = w;
                firstAtState = 'A';
              }
              return { ...w, slot: firstAtState === 'A' ? 1 : 2 };
            },
          },
          flipB: {
            when: (w) => w['slot'] === 0 && !(base.terminal?.(w) ?? false),
            next: (w) => {
              if (w !== stateCursor) {
                stateCursor = w;
                firstAtState = 'B';
              }
              return { ...w, slot: firstAtState === 'B' ? 1 : 2 };
            },
          },
        },
        ...(base.environment !== undefined
          ? { environment: wrapActions(base.environment, (next, prev) => ({ ...next, slot: prev['slot']! })) }
          : {}),
      };
    },
    expectedVerdicts: ['invalid_model'],
  },
];

const SOUNDNESS_CORRUPTIONS = new Set<string>([
  'getter smuggling in next',
  'second-call getter smuggling in next',
  'array subclass in next',
  'second-call array subclass in next',
  'extra array property in next',
  'second-call extra array property in next',
  'own array symbol in next',
  'second-call own array symbol in next',
  'non-enumerable object property in next',
  'second-call non-enumerable object property in next',
  'array subclass in params',
  'second-call array subclass in params',
  'extra array property in params',
  'second-call extra array property in params',
  'own array symbol in params',
  'second-call own array symbol in params',
  'non-enumerable object property in params',
  'second-call non-enumerable object property in params',
]);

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
        corruption.name === 'order-dependent transition permutation' ||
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
        corruption.name === 'when-disabled dummy param' ||
        corruption.name === 'self-loop-only dummy param' ||
        corruption.name === 'bound-pruned dummy param'
      ) {
        assert.ok(
          mutated.failures.some(
            (f) => f.kind === 'vacuity' && f.message.includes('fewer than 2 distinct parameter values'),
          ),
          `${target.name} + "${corruption.name}": must trigger Gate 5 vacuity failure`,
        );
      }
      if (corruption.name === 'coupled gate-2 dummy param') {
        assert.ok(
          mutated.failures.some(
            (f) => f.kind === 'vacuity' && f.message.includes('when() was never false for any firing parameter'),
          ),
          `${target.name} + "${corruption.name}": must trigger Gate 2 vacuity failure`,
        );
      }
      if (SOUNDNESS_CORRUPTIONS.has(corruption.name)) {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'soundness'),
          `${target.name} + "${corruption.name}": must trigger soundness failure`,
        );
      }
      if (corruption.name === 'bound-pruned terminal outgoing edge') {
        assert.ok(
          mutated.failures.some(
            (f) => f.kind === 'soundness' && f.message === 'Terminal state has outgoing non-self-loop transitions',
          ),
          `${target.name} + "${corruption.name}": must trigger terminal outgoing soundness failure`,
        );
      }
      const hasBaselineHardFailure = mutated.failures.some(
        (f) =>
          (f.kind === 'soundness' || f.kind === 'purity' || f.kind === 'determinism' || f.kind === 'limit') &&
          !f.message.startsWith('Fault "'),
      );
      if (hasBaselineHardFailure) {
        assert.equal(
          mutated.failures.some((f) => f.kind === 'vacuity'),
          false,
          `${target.name} + "${corruption.name}": baseline hard failure must not emit vacuity failures: ${JSON.stringify(mutated.failures)}`,
        );
        assert.equal(
          mutated.failures.some((f) => f.kind === 'fault'),
          false,
          `${target.name} + "${corruption.name}": baseline hard failure must not emit fault failures: ${JSON.stringify(mutated.failures)}`,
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
      if (corruption.name === 'oracle-only uses() and fault swap') {
        assert.ok(
          mutated.failures.some((f) => f.kind === 'vacuity' && f.message.includes('0 invoked functions')),
          `${target.name} + "${corruption.name}": must trigger vacuity gate 4 failure`,
        );
        assert.ok(
          mutated.failures.some((f) => f.kind === 'fault'),
          `${target.name} + "${corruption.name}": must trigger fault swap validation failure`,
        );
      }
    }
  }
});

test('State-partitioned parameters across phases satisfy Gate 2 and Gate 5', () => {
  const clean = buildCoverageGrantSpec();
  const res = check(
    model({
      ...clean,
      actions: {
        ...clean.actions,
        toggleFreeze: {
          params: () => ['freeze', 'unfreeze'] as const,
          when: (w, op) => (op === 'freeze' ? !w.frozen && w.remaining > 0 : w.frozen),
          next: (w, op) => ({ ...w, frozen: op === 'freeze' }),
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
    }),
  );
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
});

test('Metamorphic Gate 6 law rejects bound-pruning faults that only push reachable properties into bound() truncation', () => {
  const grantBase = buildCoverageGrantSpec();
  const grantBoundFault = check(
    model({
      ...grantBase,
      bound: (w) => w.remaining <= 2,
      faults: {
        ...grantBase.faults,
        boundPruneOnly: {
          swap: { 'grant.applyGrant': () => 99 },
          breaks: ['canExhaust'],
        },
      },
    }),
  );
  assert.equal(grantBoundFault.verdict, 'invalid_model');
  assert.ok(
    grantBoundFault.failures.some(
      (f) =>
        f.kind === 'fault' &&
        f.property === 'canExhaust' &&
        f.message.includes('Fault "boundPruneOnly" did not break expected property "canExhaust"'),
    ),
    `Expected Gate 6 fault failure for CoverageGrant boundPruneOnly, got ${JSON.stringify(grantBoundFault.failures)}`,
  );

  const outboxBase = buildOutboxSpec();
  const outboxBoundFault = check(
    model({
      ...outboxBase,
      actions: {
        ...outboxBase.actions,
        claimOutbox: {
          when: (w) => w.outboxPhase === 'pending',
          next: (w) => ({
            ...w,
            outboxPhase: 'publishing' as const,
            attempts: w.attempts + 1,
          }),
        },
      },
      bound: (w) => w.attempts <= 2,
      faults: {
        ...outboxBase.faults,
        boundPruneOnly: {
          swap: {
            'outbox.onRelayOutcome'() {
              return [{ type: 'requeue' as const }];
            },
          },
          breaks: ['canFinish'],
        },
      },
    }),
  );
  assert.equal(outboxBoundFault.verdict, 'invalid_model');
  assert.ok(
    outboxBoundFault.failures.some(
      (f) =>
        f.kind === 'fault' &&
        f.property === 'canFinish' &&
        f.message.includes('Fault "boundPruneOnly" did not break expected property "canFinish"'),
    ),
    `Expected Gate 6 fault failure for Outbox boundPruneOnly, got ${JSON.stringify(outboxBoundFault.failures)}`,
  );
});
