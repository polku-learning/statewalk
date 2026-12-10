import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import type { ActionSpec, Model, ModelSpec, PropertyViolation } from '../dist/index.js';
import { buildConfigSecretCache, buildCoverageGrant, buildQueueOnceAck } from './fixtures/reference-models.ts';

type OracleViolation = { readonly property: string; readonly kind: 'invariant' | 'step' | 'reachable' | 'deadlock'; readonly minLen: number };
type OracleResult = {
  readonly verdict: 'verified' | 'verified_within_bound' | 'counterexample';
  readonly states: number;
  readonly violations: ReadonlyMap<string, OracleViolation>;
};

function naiveOracle<W>(spec: ModelSpec<W>): OracleResult {
  const keyOf = (w: W): string => JSON.stringify(w);
  const actions = [
    ...Object.entries(spec.actions).map(([name, a]) => ({ name, kind: 'action' as const, a })),
    ...Object.entries(spec.environment ?? {}).map(([name, a]) => ({ name, kind: 'environment' as const, a })),
  ];
  const nodes: Array<{ state: W; depth: number; inEdges: number[] }> = [];
  const seen = new Map<string, number>();
  const violations = new Map<string, OracleViolation>();
  let truncated = 0;
  const record = (v: OracleViolation): void => {
    if (!violations.has(v.property)) violations.set(v.property, v);
  };
  const visit = (state: W, depth: number): number => {
    const k = keyOf(state);
    const existing = seen.get(k);
    if (existing !== undefined) return existing;
    const id = nodes.length;
    nodes.push({ state, depth, inEdges: [] });
    seen.set(k, id);
    for (const [name, inv] of Object.entries(spec.invariants)) {
      if (!inv.holds(state)) record({ property: name, kind: 'invariant', minLen: depth });
    }
    return id;
  };
  for (const initState of spec.init) visit(initState, 0);
  for (let i = 0; i < nodes.length; i += 1) {
    const u = nodes[i]!;
    const uKey = keyOf(u.state);
    let hasOut = false;
    let nodeTruncated = false;
    for (const { name, kind, a } of actions) {
      const params = a.params ? a.params(u.state) : [undefined];
      for (const p of params) {
        if (a.when && !a.when(u.state, p)) continue;
        const next = a.next(u.state, p);
        if (spec.bound && !spec.bound(next)) {
          nodeTruncated = true;
          continue;
        }
        const step = a.params ? { action: name, kind, param: p as never } : { action: name, kind };
        for (const [sName, sInv] of Object.entries(spec.steps ?? {})) {
          if (!sInv.holds(u.state, step, next)) record({ property: sName, kind: 'step', minLen: u.depth + 1 });
        }
        const target = visit(next, u.depth + 1);
        if (keyOf(next) !== uKey) {
          hasOut = true;
          nodes[target]!.inEdges.push(i);
        }
      }
    }
    if (nodeTruncated) truncated += 1;
    if (!hasOut && !nodeTruncated && !(spec.terminal && spec.terminal(u.state))) {
      record({ property: 'deadlock', kind: 'deadlock', minLen: u.depth });
    }
  }
  for (const [rName, rSpec] of Object.entries(spec.reachable ?? {})) {
    const good = new Set<number>();
    const q: number[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      if (rSpec.goal(nodes[i]!.state)) {
        good.add(i);
        q.push(i);
      }
    }
    for (let h = 0; h < q.length; h += 1) {
      for (const prev of nodes[q[h]!]!.inEdges) {
        if (!good.has(prev)) {
          good.add(prev);
          q.push(prev);
        }
      }
    }
    const badIdx = nodes.findIndex((_, idx) => !good.has(idx));
    if (badIdx !== -1) record({ property: rName, kind: 'reachable', minLen: nodes[badIdx]!.depth });
  }
  const verdict = violations.size > 0 ? 'counterexample' : truncated > 0 ? 'verified_within_bound' : 'verified';
  return { verdict, states: nodes.length, violations };
}

function reverseActionsSpec<W>(spec: ModelSpec<W>): ModelSpec<W> {
  const revActions: Record<string, ActionSpec<W>> = {};
  for (const [k, v] of Object.entries(spec.actions).reverse()) {
    revActions[k] = v;
  }
  const revEnv = spec.environment
    ? Object.fromEntries(Object.entries(spec.environment).reverse())
    : undefined;
  return {
    ...spec,
    actions: revActions,
    ...(revEnv !== undefined ? { environment: revEnv } : {}),
  };
}

type S = { readonly s: number };

type OracleCase = {
  readonly name: string;
  readonly build: () => ModelSpec<S>;
  readonly faultCheck?: {
    readonly faultName: string;
    readonly oracleFaultSpec: () => ModelSpec<S>;
  };
};

function makeOracleSuite(): readonly OracleCase[] {
  return [
    {
      name: '4-state clean cycle',
      build: () => {
        const sub = uses({ step: (n: number) => (n + 1) % 4 });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            advance: {
              when: (w) => w.s < 3,
              next: (w) => ({ s: sub.step(w.s) }),
            },
            wrap: {
              when: (w) => w.s === 3,
              next: (w) => ({ s: sub.step(w.s) }),
            },
          },
          invariants: { inRange: { claim: 's in 0..3', holds: (w) => w.s >= 0 && w.s <= 3 } },
          faults: {
            overflow: { swap: { 'sub.step': (n: number) => n + 10 }, breaks: ['inRange'] },
          },
        };
      },
      faultCheck: {
        faultName: 'overflow',
        oracleFaultSpec: () => {
          const sub = uses({ step: (n: number) => n + 10 });
          return {
            subjects: { sub },
            init: [{ s: 0 }],
            actions: {
              advance: { when: (w) => w.s < 3, next: (w) => ({ s: sub.step(w.s) }) },
              wrap: { when: (w) => w.s === 3, next: (w) => ({ s: sub.step(w.s) }) },
            },
            invariants: { inRange: { claim: 's in 0..3', holds: (w) => w.s >= 0 && w.s <= 3 } },
            faults: {},
          };
        },
      },
    },
    {
      name: '5-state DAG with terminal',
      build: () => {
        const sub = uses({ inc: (n: number, d: number) => n + d });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            add: {
              params: () => [1, 2] as const,
              when: (w, d: number) => w.s + d <= 4,
              next: (w, d: number) => ({ s: sub.inc(w.s, d) }),
            },
          },
          invariants: { le4: { claim: 's <= 4', holds: (w) => w.s <= 4 } },
          terminal: (w) => w.s === 4,
          faults: {
            overshoot: { swap: { 'sub.inc': (n: number, d: number) => n + d + 5 }, breaks: ['le4'] },
          },
        };
      },
    },
    {
      name: 'non-terminal deadlock sink',
      build: () => {
        const sub = uses({ inc: (n: number) => n + 1 });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            step: {
              when: (w) => w.s < 3,
              next: (w) => ({ s: sub.inc(w.s) }),
            },
          },
          invariants: { ok: { claim: 's <= 3', holds: (w) => w.s <= 3 } },
          faults: {},
        };
      },
    },
    {
      name: 'unreachable cycle component',
      build: () => {
        const sub = uses({ next: (n: number) => n + 1 });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            goGood: { when: (w) => w.s === 0, next: (w) => ({ s: sub.next(w.s) }) },
            goTrap: { when: (w) => w.s === 0, next: () => ({ s: 2 }) },
            spinA: { when: (w) => w.s === 2, next: () => ({ s: 3 }) },
            spinB: { when: (w) => w.s === 3, next: () => ({ s: 2 }) },
          },
          invariants: { ok: { claim: 's <= 3', holds: (w) => w.s <= 3 } },
          reachable: { canReach1: { claim: 'always can reach 1', goal: (w) => w.s === 1 } },
          terminal: (w) => w.s === 1,
          faults: {},
        };
      },
    },
    {
      name: 'clean bound truncation yields verified_within_bound',
      build: () => {
        const sub = uses({ inc: (n: number) => n + 1 });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            up: { next: (w) => ({ s: sub.inc(w.s) }) },
          },
          bound: (w) => w.s <= 5,
          invariants: { nonNeg: { claim: 's >= 0', holds: (w) => w.s >= 0 } },
          faults: {
            neg: { swap: { 'sub.inc': () => -1 }, breaks: ['nonNeg'] },
          },
        };
      },
    },
    {
      name: 'bound truncation with stuck branch fails reachable',
      build: () => {
        const sub = uses({ inc: (n: number) => n + 1 });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            finish: { when: (w) => w.s === 0, next: () => ({ s: -1 }) },
            climb: { when: (w) => w.s >= 0, next: (w) => ({ s: sub.inc(w.s) }) },
          },
          bound: (w) => w.s <= 3,
          invariants: { ok: { claim: 's <= 3', holds: (w) => w.s <= 3 } },
          reachable: { goal: { claim: 'can reach -1', goal: (w) => w.s === -1 } },
          terminal: (w) => w.s === -1,
          faults: {},
        };
      },
    },
    {
      name: 'diamond graph finds exact shortest counterexample length',
      build: () => {
        const sub = uses({ hop: (n: number) => n + 1 });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            slowPath: { when: (w) => w.s === 0 || w.s === 1 || w.s === 2 || w.s === 3, next: (w) => ({ s: sub.hop(w.s) }) },
            fastBranch: { when: (w) => w.s === 0, next: () => ({ s: 10 }) },
            fastFail: { when: (w) => w.s === 10, next: () => ({ s: 4 }) },
          },
          invariants: { never4: { claim: 's !== 4', holds: (w) => w.s !== 4 } },
          terminal: (w) => w.s === 4,
          faults: {},
        };
      },
    },
    {
      name: '2-state step invariant violation',
      build: () => {
        const sub = uses({ jump: (n: number) => n + 3 });
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            step1: { when: (w) => w.s === 0, next: () => ({ s: 1 }) },
            bigJump: { when: (w) => w.s === 1, next: (w) => ({ s: sub.jump(w.s) }) },
          },
          invariants: { ok: { claim: 's <= 10', holds: (w) => w.s <= 10 } },
          steps: { maxDelta1: { claim: 'delta <= 1', holds: (prev, _st, next) => next.s - prev.s <= 1 } },
          terminal: (w) => w.s === 4,
          faults: {},
        };
      },
    },
  ];
}

test('Independent 30-line naive oracle agrees on reachable state count, verdict, shortest counterexample length, and action-order invariance', () => {
  for (const tc of makeOracleSuite()) {
    const spec = tc.build();
    const expected = naiveOracle(spec);
    const actual = check(model(spec));

    assert.equal(actual.verdict, expected.verdict, `${tc.name}: verdict mismatch (${actual.verdict} vs ${expected.verdict})`);
    assert.equal(actual.states, expected.states, `${tc.name}: state count mismatch (${actual.states} vs ${expected.states})`);
    assert.equal(actual.violations.length, expected.violations.size, `${tc.name}: violation count mismatch`);

    for (const v of actual.violations) {
      const ov = expected.violations.get(v.property);
      assert.ok(ov !== undefined, `${tc.name}: unexpected violation ${v.property}`);
      assert.equal(v.kind, ov.kind, `${tc.name}: violation kind mismatch for ${v.property}`);
      assert.equal(v.trace.steps.length, ov.minLen, `${tc.name}: shortest trace length mismatch for ${v.property}`);
    }

    const revActual = check(model(reverseActionsSpec(tc.build())));
    assert.equal(revActual.verdict, actual.verdict, `${tc.name}: reversed action order changed verdict`);
    assert.equal(revActual.states, actual.states, `${tc.name}: reversed action order changed state count`);

    if (tc.faultCheck !== undefined) {
      const faultOracle = naiveOracle(tc.faultCheck.oracleFaultSpec());
      const faultReport = actual.faults[tc.faultCheck.faultName];
      assert.ok(faultReport !== undefined, `${tc.name}: missing fault report`);
      for (const [prop, ov] of faultOracle.violations.entries()) {
        if (prop === 'deadlock') continue;
        const fv: PropertyViolation<S> | undefined = faultReport.violations[prop];
        assert.ok(fv !== undefined, `${tc.name}: fault missing violation ${prop}`);
        assert.equal(fv.kind, ov.kind);
        assert.equal(fv.trace.steps.length, ov.minLen);
      }
    }
  }
});

function assertAllCounterexamplesRoundTrip<W>(label: string, makeFresh: () => Model<W>): number {
  const res = check(makeFresh());
  const allViolations: PropertyViolation<W>[] = [...res.violations];
  for (const report of Object.values(res.faults)) {
    for (const v of Object.values(report.violations)) {
      allViolations.push(v);
    }
  }

  for (const v of allViolations) {
    const freshModel = makeFresh();
    const replayed = replay(freshModel, v.trace);
    assert.equal(
      replayed.status,
      'violated',
      `${label} [${v.property}]: expected status "violated", got ${JSON.stringify(replayed)}`,
    );
    assert.ok(
      replayed.violated.includes(v.property),
      `${label} [${v.property}]: replayed.violated=${JSON.stringify(replayed.violated)} missing ${v.property}`,
    );
  }
  return allViolations.length;
}

test('check() -> fresh replay() round-trip invariant holds for all oracle and reference model counterexamples', () => {
  let totalChecked = 0;

  for (const tc of makeOracleSuite()) {
    totalChecked += assertAllCounterexamplesRoundTrip(tc.name, () => model(tc.build()));
  }

  totalChecked += assertAllCounterexamplesRoundTrip('QueueOnceAck', buildQueueOnceAck);
  totalChecked += assertAllCounterexamplesRoundTrip('CoverageGrant', buildCoverageGrant);
  totalChecked += assertAllCounterexamplesRoundTrip('ConfigSecretCache', buildConfigSecretCache);

  assert.ok(totalChecked >= 10, `Expected at least 10 counterexamples round-tripped, got ${totalChecked}`);
});
