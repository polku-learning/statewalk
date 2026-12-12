import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import type { ActionSpec, JsonValue, Model, ModelSpec, PropertyViolation, Trace } from '../dist/index.js';
import { buildConfigSecretCache, buildCoverageGrant, buildQueueOnceAck } from './fixtures/reference-models.ts';
import * as oracleSub from './fixtures/oracle-subjects.ts';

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
  const nodes: Array<{ state: W; depth: number; inEdges: number[]; truncated: boolean }> = [];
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
    nodes.push({ state, depth, inEdges: [], truncated: false });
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
    u.truncated = nodeTruncated;
    if (nodeTruncated) truncated += 1;
    if (!hasOut && !nodeTruncated && !(spec.terminal && spec.terminal(u.state))) {
      record({ property: 'deadlock', kind: 'deadlock', minLen: u.depth });
    }
  }
  for (const [rName, rSpec] of Object.entries(spec.reachable ?? {})) {
    const status = new Uint8Array(nodes.length);
    const q: number[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      if (rSpec.goal(nodes[i]!.state)) {
        status[i] = 1;
        q.push(i);
      }
    }
    for (let h = 0; h < q.length; h += 1) {
      for (const prev of nodes[q[h]!]!.inEdges) {
        if (status[prev] === 0) {
          status[prev] = 1;
          q.push(prev);
        }
      }
    }
    const tq: number[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      if (nodes[i]!.truncated && status[i] === 0) {
        status[i] = 2;
        tq.push(i);
      }
    }
    for (let h = 0; h < tq.length; h += 1) {
      for (const prev of nodes[tq[h]!]!.inEdges) {
        if (status[prev] === 0) {
          status[prev] = 2;
          tq.push(prev);
        }
      }
    }
    const badIdx = nodes.findIndex((_, idx) => status[idx] === 0);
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
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            advance: {
              when: (w) => w.s < 3,
              next: (w) => ({ s: sub.stepMod4(w.s) }),
            },
            wrap: {
              when: (w) => w.s === 3,
              next: (w) => ({ s: sub.stepMod4(w.s) }),
            },
          },
          invariants: { inRange: { claim: 's in 0..3', holds: (w) => w.s >= 0 && w.s <= 3 } },
          faults: {
            overflow: { swap: { 'sub.stepMod4': (n: number) => n + 10 }, breaks: ['inRange'] },
          },
        };
      },
      faultCheck: {
        faultName: 'overflow',
        oracleFaultSpec: () => {
          const sub = uses(oracleSub);
          return {
            subjects: { sub },
            init: [{ s: 0 }],
            actions: {
              advance: { when: (w) => w.s < 3, next: (w) => ({ s: sub.stepPlus10(w.s) }) },
              wrap: { when: (w) => w.s === 3, next: (w) => ({ s: sub.stepPlus10(w.s) }) },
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
        const sub = uses(oracleSub);
        return model({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            add: {
              params: () => [1, 2] as const,
              when: (w, d) => w.s + d <= 4,
              next: (w, d) => ({ s: sub.inc(w.s, d) }),
            },
          },
          invariants: { le4: { claim: 's <= 4', holds: (w) => w.s <= 4 } },
          terminal: (w) => w.s === 4,
          faults: {
            overshoot: { swap: { 'sub.inc': (n: number, d = 1) => n + d + 5 }, breaks: ['le4'] },
          },
        }).spec;
      },
    },
    {
      name: 'non-terminal deadlock sink',
      build: () => {
        const sub = uses(oracleSub);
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
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            goGood: { when: (w) => w.s === 0, next: (w) => ({ s: sub.inc(w.s) }) },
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
        const sub = uses(oracleSub);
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
      name: 'bound truncation with goal beyond bound yields verified_within_bound',
      build: () => {
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            finish: { when: (w) => w.s === 0, next: () => ({ s: -1 }) },
            climb: { when: (w) => w.s >= 0, next: (w) => ({ s: sub.inc(w.s) }) },
          },
          bound: (w) => w.s <= 3,
          invariants: { ok: { claim: 's >= -1 and s <= 3', holds: (w) => w.s >= -1 && w.s <= 3 } },
          reachable: { goal: { claim: 'can reach -1', goal: (w) => w.s === -1 } },
          terminal: (w) => w.s === -1,
          faults: {
            underflow: { swap: { 'sub.inc': () => -2 }, breaks: ['ok'] },
            closedCycle: {
              swap: { 'sub.inc': (n: number) => (n === 0 ? 1 : n === 1 ? 2 : 1) },
              breaks: ['goal'],
            },
          },
        };
      },
    },
    {
      name: 'bound truncation with closed trap branch fails reachable',
      build: () => {
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            finish: { when: (w) => w.s === 0, next: () => ({ s: -1 }) },
            climb: { when: (w) => w.s >= 0, next: (w) => ({ s: sub.inc(w.s) }) },
            enterTrap: { when: (w) => w.s === 0, next: () => ({ s: -2 }) },
            trapA: { when: (w) => w.s === -2, next: () => ({ s: -3 }) },
            trapB: { when: (w) => w.s === -3, next: () => ({ s: -2 }) },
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
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            slowPath: { when: (w) => w.s === 0 || w.s === 1 || w.s === 2 || w.s === 3, next: (w) => ({ s: sub.inc(w.s) }) },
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
        const sub = uses(oracleSub);
        return {
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            step1: { when: (w) => w.s === 0, next: () => ({ s: 1 }) },
            bigJump: { when: (w) => w.s === 1, next: (w) => ({ s: sub.jump3(w.s) }) },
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

function assertLimitTraceRoundTrip<W>(label: string, makeFresh: () => Model<W>, trace: Trace<W>): void {
  for (const candidate of [trace, JSON.parse(JSON.stringify(trace)) as Trace<W>]) {
    const replayed = replay(makeFresh(), candidate);
    assert.equal(replayed.states.length, candidate.steps.length + 1, `${label}: limit trace states length mismatch`);
    assert.deepEqual(replayed.states[0], candidate.init, `${label}: limit trace states[0] mismatch`);
    if (replayed.status === 'error') {
      assert.equal(replayed.failedStep, undefined, `${label}: limit trace failed during step replay: ${replayed.error}`);
    } else {
      assert.deepEqual(replayed.states[replayed.states.length - 1], replayed.finalState, `${label}: limit trace finalState mismatch`);
    }
  }
}

function assertAllCounterexamplesRoundTrip<W>(label: string, makeFresh: () => Model<W>): number {
  const res = check(makeFresh());
  const allViolations: PropertyViolation<W>[] = [...res.violations];
  for (const report of Object.values(res.faults)) {
    for (const v of Object.values(report.violations)) {
      allViolations.push(v);
    }
  }

  for (const v of allViolations) {
    for (const trace of [v.trace, JSON.parse(JSON.stringify(v.trace)) as Trace<W>]) {
      const freshModel = makeFresh();
      const replayed = replay(freshModel, trace);
      assert.equal(
        replayed.status,
        'violated',
        `${label} [${v.property}]: expected status "violated", got ${JSON.stringify(replayed)}`,
      );
      assert.ok(
        replayed.violated.includes(v.property),
        `${label} [${v.property}]: replayed.violated=${JSON.stringify(replayed.violated)} missing ${v.property}`,
      );
      assert.equal(replayed.states.length, trace.steps.length + 1, `${label} [${v.property}]: states length mismatch`);
      assert.deepEqual(replayed.states[0], trace.init, `${label} [${v.property}]: states[0] mismatch`);
      assert.deepEqual(replayed.states[replayed.states.length - 1], replayed.finalState, `${label} [${v.property}]: states[last] mismatch`);
    }
  }
  for (const f of res.failures) {
    if (f.kind === 'limit') {
      assert.ok(f.trace !== undefined, `${label}: limit failure missing trace`);
      assertLimitTraceRoundTrip(label, makeFresh, f.trace);
    }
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

test('Exhaustive 3-state all-edge-subsets (64 non-terminal + 15 terminal graphs) agree with Floyd-Warshall matrix oracle and replay every counterexample', () => {
  const directedEdges: readonly [number, number][] = [
    [0, 1],
    [0, 2],
    [1, 0],
    [1, 2],
    [2, 0],
    [2, 1],
  ];

  const cases: Array<{ readonly mask: number; readonly withTerminal2: boolean }> = [];
  for (let mask = 1; mask < 64; mask += 1) {
    cases.push({ mask, withTerminal2: false });
    if ((mask & (1 << 4)) === 0 && (mask & (1 << 5)) === 0) {
      cases.push({ mask, withTerminal2: true });
    }
  }

  for (const { mask, withTerminal2 } of cases) {
    const adj: boolean[][] = [
      [false, false, false],
      [false, false, false],
      [false, false, false],
    ];
    for (let bit = 0; bit < directedEdges.length; bit += 1) {
      if ((mask & (1 << bit)) !== 0) {
        const [u, v] = directedEdges[bit]!;
        adj[u]![v] = true;
      }
    }

    const reach: boolean[][] = [
      [true, adj[0]![1]!, adj[0]![2]!],
      [adj[1]![0]!, true, adj[1]![2]!],
      [adj[2]![0]!, adj[2]![1]!, true],
    ];
    for (let k = 0; k < 3; k += 1) {
      for (let i = 0; i < 3; i += 1) {
        for (let j = 0; j < 3; j += 1) {
          if (reach[i]![k] && reach[k]![j]) reach[i]![j] = true;
        }
      }
    }

    const reachableStates = [0, 1, 2].filter((v) => reach[0]![v]);
    const expectedDeadlock = reachableStates.some((u) => !(withTerminal2 && u === 2) && ![0, 1, 2].some((v) => adj[u]![v]));
    const expectedReach2Violation = reachableStates.some((u) => !reach[u]![2]);

    const makeGraphModel = (): Model<S> => {
      const sub = uses(oracleSub);
      return model<S>({
        subjects: { sub },
        init: [{ s: 0 }],
        actions: {
          move: {
            params: (w) => [0, 1, 2].filter((v) => adj[w.s]![v]),
            next: (_w, dst: number) => ({ s: sub.identity(dst) }),
          },
        },
        invariants: { inBounds: { claim: 's in 0..2', holds: (w) => w.s >= 0 && w.s <= 2 } },
        reachable: { canReach2: { claim: 'can always reach 2', goal: (w) => w.s === 2 } },
        ...(withTerminal2 ? { terminal: (w: S) => w.s === 2 } : {}),
        faults: {},
      });
    };

    const res = check(makeGraphModel());
    const tag = `mask=${mask},terminal=${String(withTerminal2)}`;
    assert.equal(res.states, reachableStates.length, `${tag}: state count mismatch`);
    const violSet = new Set(res.violations.map((v) => v.property));
    assert.equal(violSet.has('deadlock'), expectedDeadlock, `${tag}: deadlock mismatch`);
    assert.equal(violSet.has('canReach2'), expectedReach2Violation, `${tag}: reachable mismatch`);

    for (const v of res.violations) {
      const replayed = replay(makeGraphModel(), v.trace);
      assert.equal(replayed.status, 'violated', `${tag} [${v.property}]: replay status`);
      assert.ok(replayed.violated.includes(v.property), `${tag} [${v.property}]: replay violated`);
      assert.equal(replayed.states.length, v.trace.steps.length + 1, `${tag} [${v.property}]: states length`);
      assert.deepEqual(replayed.states[0], v.trace.init, `${tag} [${v.property}]: states[0]`);
      assert.deepEqual(replayed.states[replayed.states.length - 1], replayed.finalState, `${tag} [${v.property}]: states[last]`);
    }
  }
});

test('Exhaustive 3-state bounded all-edge-subsets (64 edge masks x 7 bound masks) agree with Floyd-Warshall oracle in check() and replay()', () => {
  const directedEdges: readonly [number, number][] = [
    [0, 1],
    [0, 2],
    [1, 0],
    [1, 2],
    [2, 0],
    [2, 1],
  ];

  for (let edgeMask = 0; edgeMask < 64; edgeMask += 1) {
    const adj: boolean[][] = [
      [false, false, false],
      [false, false, false],
      [false, false, false],
    ];
    for (let bit = 0; bit < directedEdges.length; bit += 1) {
      if ((edgeMask & (1 << bit)) !== 0) {
        const [u, v] = directedEdges[bit]!;
        adj[u]![v] = true;
      }
    }

    const reach: boolean[][] = [
      [true, adj[0]![1]!, adj[0]![2]!],
      [adj[1]![0]!, true, adj[1]![2]!],
      [adj[2]![0]!, adj[2]![1]!, true],
    ];
    for (let k = 0; k < 3; k += 1) {
      for (let i = 0; i < 3; i += 1) {
        for (let j = 0; j < 3; j += 1) {
          if (reach[i]![k] && reach[k]![j]) reach[i]![j] = true;
        }
      }
    }

    const reachableStates = [0, 1, 2].filter((v) => reach[0]![v]);

    for (let boundMask = 1; boundMask < 8; boundMask += 1) {
      const isTrunc = (u: number): boolean => (boundMask & (1 << u)) !== 0;
      const expectedTruncCount = reachableStates.filter((u) => isTrunc(u)).length;
      const expectedDeadlock = reachableStates.some((u) => !isTrunc(u) && ![0, 1, 2].some((v) => adj[u]![v]));
      const expectedReach2Violation = reachableStates.some(
        (u) => !reach[u]![2] && ![0, 1, 2].some((v) => reach[u]![v] && isTrunc(v)),
      );

      const makeBoundedGraphModel = (): Model<S> => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            move: {
              params: (w) => [
                ...[0, 1, 2].filter((v) => adj[w.s]![v]),
                ...(isTrunc(w.s) ? [3] : []),
              ],
              next: (_w, dst: number) => ({ s: sub.identity(dst) }),
            },
          },
          bound: (w) => w.s <= 2,
          invariants: { inBounds: { claim: 's in 0..2', holds: (w) => w.s >= 0 && w.s <= 2 } },
          reachable: { canReach2: { claim: 'can always reach 2', goal: (w) => w.s === 2 } },
          faults: {},
        });
      };

      const res = check(makeBoundedGraphModel());
      const tag = `edgeMask=${edgeMask},boundMask=${boundMask}`;
      assert.equal(res.states, reachableStates.length, `${tag}: state count mismatch`);
      assert.equal(res.truncatedByBound, expectedTruncCount, `${tag}: truncatedByBound mismatch`);
      const violSet = new Set(res.violations.map((v) => v.property));
      assert.equal(violSet.has('deadlock'), expectedDeadlock, `${tag}: deadlock mismatch`);
      assert.equal(violSet.has('canReach2'), expectedReach2Violation, `${tag}: reachable mismatch`);

      for (const v of res.violations) {
        const replayed = replay(makeBoundedGraphModel(), v.trace);
        assert.equal(replayed.status, 'violated', `${tag} [${v.property}]: replay status`);
        assert.ok(replayed.violated.includes(v.property), `${tag} [${v.property}]: replay violated`);
      }

      for (const u of reachableStates) {
        const steps =
          u === 0
            ? []
            : u === 1
              ? adj[0]![1]
                ? [{ kind: 'action' as const, action: 'move', param: 1 }]
                : [
                    { kind: 'action' as const, action: 'move', param: 2 },
                    { kind: 'action' as const, action: 'move', param: 1 },
                  ]
              : adj[0]![2]
                ? [{ kind: 'action' as const, action: 'move', param: 2 }]
                : [
                    { kind: 'action' as const, action: 'move', param: 1 },
                    { kind: 'action' as const, action: 'move', param: 2 },
                  ];
        const replayed = replay(makeBoundedGraphModel(), { init: { s: 0 }, steps });
        const nodeDeadlock = !isTrunc(u) && ![0, 1, 2].some((v) => adj[u]![v]);
        const nodeReachViolated = !reach[u]![2] && ![0, 1, 2].some((v) => reach[u]![v] && isTrunc(v));
        if (nodeDeadlock || nodeReachViolated) {
          assert.equal(replayed.status, 'violated', `${tag} state=${u}: expected violated`);
          assert.equal(replayed.violated.includes('deadlock'), nodeDeadlock, `${tag} state=${u}: deadlock replay mismatch`);
          assert.equal(replayed.violated.includes('canReach2'), nodeReachViolated, `${tag} state=${u}: reachable replay mismatch`);
        } else {
          assert.equal(replayed.status, 'ok', `${tag} state=${u}: expected ok, got ${JSON.stringify(replayed)}`);
        }
      }
    }
  }
});

test('Bounded reachable models preserve zero-goal detail only when node 0 stays violated and reject bound-only Gate 6 faults', () => {
  const makeTruncatedNoGoalWithTrap = (): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      actions: {
        climb: { when: (w) => w.s >= 0, next: (w) => ({ s: sub.inc(w.s) }) },
        enterTrap: { when: (w) => w.s === 0, next: () => ({ s: -1 }) },
        spinA: { when: (w) => w.s === -1, next: () => ({ s: -2 }) },
        spinB: { when: (w) => w.s === -2, next: () => ({ s: -1 }) },
      },
      bound: (w) => w.s <= 2,
      invariants: { ok: { claim: 's <= 2', holds: (w) => w.s <= 2 } },
      reachable: { goal: { claim: 'can reach 99', goal: (w) => w.s === 99 } },
      faults: {},
    });
  };

  const trapRes = check(makeTruncatedNoGoalWithTrap());
  assert.equal(trapRes.verdict, 'counterexample');
  const trapFailure = trapRes.failures.find((f) => f.kind === 'reachable' && f.property === 'goal');
  assert.ok(trapFailure !== undefined);
  assert.equal(trapFailure.message.includes('(no explored state satisfied goal())'), false);
  assert.equal(trapFailure.trace?.steps.length, 1);

  const okReplay = replay(makeTruncatedNoGoalWithTrap(), {
    init: { s: 0 },
    steps: [{ kind: 'action', action: 'climb' }],
  });
  assert.equal(okReplay.status, 'ok');

  const closedZeroGoalRes = check(
    model<S>({
      subjects: { sub: uses(oracleSub) },
      init: [{ s: 0 }, { s: 10 }],
      actions: {
        spin0: { when: (w) => w.s === 0, next: () => ({ s: 1 }) },
        spin1: { when: (w) => w.s === 1, next: () => ({ s: 0 }) },
        climb10: { when: (w) => w.s >= 10, next: (w) => ({ s: w.s + 1 }) },
      },
      bound: (w) => w.s <= 11,
      invariants: { ok: { claim: 's <= 11', holds: (w) => w.s <= 11 } },
      reachable: { goal: { claim: 'can reach 99', goal: (w) => w.s === 99 } },
      faults: {},
    }),
  );
  assert.equal(closedZeroGoalRes.verdict, 'counterexample');
  const zeroNodeFailure = closedZeroGoalRes.failures.find((f) => f.kind === 'reachable' && f.property === 'goal');
  assert.ok(zeroNodeFailure !== undefined);
  assert.equal(zeroNodeFailure.message.includes('(no explored state satisfied goal())'), true);
  assert.equal(zeroNodeFailure.trace?.steps.length, 0);

  const subGate6 = uses(oracleSub);
  const gate6Res = check(
    model<S>({
      subjects: { sub: subGate6 },
      init: [{ s: 0 }],
      actions: {
        finish: { when: (w) => w.s === 0, next: () => ({ s: -1 }) },
        climb: { when: (w) => w.s >= 0, next: (w) => ({ s: subGate6.inc(w.s) }) },
      },
      bound: (w) => w.s <= 3,
      invariants: { ok: { claim: 's >= -1 and s <= 3', holds: (w) => w.s >= -1 && w.s <= 3 } },
      reachable: { goal: { claim: 'can reach -1', goal: (w) => w.s === -1 } },
      terminal: (w) => w.s === -1,
      faults: {
        underflow: { swap: { 'sub.inc': () => -2 }, breaks: ['ok'] },
        boundOnly: { swap: { 'sub.inc': () => 10 }, breaks: ['goal'] },
      },
    }),
  );
  assert.equal(gate6Res.verdict, 'invalid_model');
  assert.ok(
    gate6Res.failures.some(
      (f) => f.kind === 'fault' && f.property === 'goal' && f.message.includes('did not break expected property "goal"'),
    ),
    `Expected Gate 6 to reject bound-only fault, got ${JSON.stringify(gate6Res.failures)}`,
  );
});

test('Unbounded fault terminates early once expected properties break and round-trips through fresh replay', () => {
  const makeUnboundedFaultModel = (maxStates: number, breaks: readonly string[]): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      maxStates,
      actions: {
        advance: {
          when: (w) => w.s !== 3,
          next: (w) => ({ s: sub.stepMod4(w.s) }),
        },
        wrap: {
          when: (w) => w.s === 3,
          next: (w) => ({ s: sub.stepMod4(w.s) }),
        },
      },
      invariants: {
        inRange: { claim: 's in 0..3', holds: (w) => w.s >= 0 && w.s <= 3 },
      },
      faults: {
        unbounded: {
          swap: { 'sub.stepMod4': (n: number) => n + 1 },
          breaks,
        },
      },
    });
  };

  const res = check(makeUnboundedFaultModel(20, ['inRange']));
  assert.equal(res.verdict, 'verified', `expected verified, got ${res.verdict}: ${JSON.stringify(res.failures)}`);
  assert.equal(res.states, 4);
  const report = res.faults['unbounded'];
  assert.ok(report !== undefined);
  assert.deepEqual(report.broken, ['inRange']);
  const violation = report.violations['inRange'];
  assert.ok(violation !== undefined);
  assert.equal(violation.kind, 'invariant');
  assert.equal(violation.trace.steps.length, 4);
  assert.equal(assertAllCounterexamplesRoundTrip('unbounded-fault', () => makeUnboundedFaultModel(20, ['inRange'])), 1);

  const exactLimitRes = check(makeUnboundedFaultModel(5, ['inRange', 'inRange']));
  assert.equal(exactLimitRes.verdict, 'verified', `expected verified at exact maxStates=5, got ${exactLimitRes.verdict}: ${JSON.stringify(exactLimitRes.failures)}`);
  assert.equal(exactLimitRes.faults['unbounded']?.violations['inRange']?.trace.steps.length, 4);

  const makeReachableLimitFaultModel = (): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      maxStates: 10,
      actions: {
        advance: {
          when: (w) => w.s !== 3,
          next: (w) => ({ s: sub.stepMod4(w.s) }),
        },
        wrap: {
          when: (w) => w.s === 3,
          next: (w) => ({ s: sub.stepMod4(w.s) }),
        },
      },
      invariants: {
        nonNeg: { claim: 's >= 0', holds: (w) => w.s >= 0 },
      },
      reachable: {
        backToZero: { claim: 'always can reach 0', goal: (w) => w.s === 0 },
      },
      faults: {
        neg: { swap: { 'sub.stepMod4': () => -1 }, breaks: ['nonNeg'] },
        diverge: { swap: { 'sub.stepMod4': (n: number) => n + 1 }, breaks: ['backToZero'] },
      },
    });
  };

  const reachLimitRes = check(makeReachableLimitFaultModel());
  assert.equal(reachLimitRes.verdict, 'invalid_model');
  const reachLimitFailure = reachLimitRes.failures.find((f) => f.kind === 'limit');
  assert.ok(reachLimitFailure !== undefined);
  assert.ok(reachLimitFailure.trace !== undefined);
  assert.equal(reachLimitFailure.trace.fault, 'diverge');
  assertLimitTraceRoundTrip('reachable-limit-fault', makeReachableLimitFaultModel, reachLimitFailure.trace);
  assert.ok(reachLimitRes.failures.some((f) => f.kind === 'fault' && f.property === 'backToZero'));
});

test('maxStates limit failures attach shortest BFS frontier traces on expansion, init, and fault overflows', () => {
  const makeExpansionOverflow = (): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      maxStates: 3,
      actions: {
        step: {
          next: (w) => ({ s: sub.inc(w.s) }),
        },
      },
      invariants: {
        nonNeg: { claim: 's >= 0', holds: (w) => w.s >= 0 },
      },
      faults: {},
    });
  };

  const expRes = check(makeExpansionOverflow());
  assert.equal(expRes.verdict, 'invalid_model');
  assert.equal(expRes.states, 3);
  const expLimit = expRes.failures.find((f) => f.kind === 'limit');
  assert.ok(expLimit !== undefined);
  assert.ok(expLimit.trace !== undefined);
  assert.deepEqual(expLimit.trace, {
    init: { s: 0 },
    steps: [
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'step' },
    ],
  });
  assertLimitTraceRoundTrip('expansion-overflow', makeExpansionOverflow, expLimit.trace);
  const expReplayed = replay(makeExpansionOverflow(), expLimit.trace);
  assert.equal(expReplayed.status, 'ok');
  assert.deepEqual(expReplayed.states, [{ s: 0 }, { s: 1 }, { s: 2 }, { s: 3 }]);

  const makeInitOverflow = (): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }, { s: 1 }, { s: 2 }],
      maxStates: 2,
      actions: {
        step: {
          when: (w) => w.s < 2,
          next: (w) => ({ s: sub.inc(w.s) }),
        },
      },
      invariants: {
        nonNeg: { claim: 's >= 0', holds: (w) => w.s >= 0 },
      },
      terminal: (w) => w.s === 2,
      faults: {},
    });
  };

  const initRes = check(makeInitOverflow());
  assert.equal(initRes.verdict, 'invalid_model');
  assert.equal(initRes.states, 2);
  const initLimit = initRes.failures.find((f) => f.kind === 'limit');
  assert.ok(initLimit !== undefined);
  assert.ok(initLimit.trace !== undefined);
  assert.deepEqual(initLimit.trace, {
    init: { s: 2 },
    steps: [],
  });
  assertLimitTraceRoundTrip('init-overflow', makeInitOverflow, initLimit.trace);
  const initReplayed = replay(makeInitOverflow(), initLimit.trace);
  assert.equal(initReplayed.status, 'ok');
  assert.deepEqual(initReplayed.states, [{ s: 2 }]);

  const makeFaultDivergeOverflow = (): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      maxStates: 4,
      actions: {
        step: {
          when: (w) => w.s !== 2,
          next: (w) => ({ s: sub.stepMod4(w.s) }),
        },
        wrap: {
          when: (w) => w.s === 2,
          next: () => ({ s: 0 }),
        },
      },
      invariants: {
        nonNeg: { claim: 's >= 0', holds: (w) => w.s >= 0 },
      },
      faults: {
        diverge: {
          swap: { 'sub.stepMod4': (n: number) => (n === 1 ? 3 : n + 1) },
          breaks: ['nonNeg'],
        },
      },
    });
  };

  const faultRes = check(makeFaultDivergeOverflow());
  assert.equal(faultRes.verdict, 'invalid_model');
  const faultLimit = faultRes.failures.find((f) => f.kind === 'limit');
  assert.ok(faultLimit !== undefined);
  assert.ok(faultLimit.trace !== undefined);
  assert.equal(faultLimit.trace.fault, 'diverge');
  assert.deepEqual(faultLimit.trace.init, { s: 0 });
  assert.equal(faultLimit.trace.steps.length, 4);
  assertLimitTraceRoundTrip('fault-overflow', makeFaultDivergeOverflow, faultLimit.trace);
  const faultReplayed = replay(makeFaultDivergeOverflow(), faultLimit.trace);
  assert.equal(faultReplayed.status, 'ok');
  assert.deepEqual(faultReplayed.states, [{ s: 0 }, { s: 1 }, { s: 3 }, { s: 4 }, { s: 5 }]);
});

test('Deep violating chain runs in linear time with lazy trace building and round-trips shortest counterexamples', () => {
  const makeDeepChain = (depth: number): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      maxStates: depth + 10,
      actions: {
        climb: {
          next: (w) => ({ s: sub.inc(w.s) }),
        },
      },
      bound: (w) => w.s <= depth,
      invariants: {
        stayZero: { claim: 's === 0', holds: (w) => w.s === 0 },
      },
      steps: {
        noIncrease: { claim: 'next.s <= prev.s', holds: (prev, _st, next) => next.s <= prev.s },
      },
      faults: {},
    });
  };

  const start = performance.now();
  const res = check(makeDeepChain(4000));
  const elapsedMs = performance.now() - start;

  assert.equal(res.verdict, 'counterexample');
  assert.equal(res.states, 4001);
  assert.equal(res.violations.length, 2);
  const invViol = res.violations.find((v) => v.property === 'stayZero');
  const stepViol = res.violations.find((v) => v.property === 'noIncrease');
  assert.ok(invViol !== undefined);
  assert.ok(stepViol !== undefined);
  assert.equal(invViol.trace.steps.length, 1);
  assert.equal(stepViol.trace.steps.length, 1);
  assert.ok(elapsedMs < 2000, `Expected linear-time deep chain exploration (<2000ms), took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(assertAllCounterexamplesRoundTrip('deep-chain', () => makeDeepChain(100)), 2);
});

test('Canonical key equivalence across -0, __proto__, empty objects, nested arrays, and DAGs agrees with naiveOracle and round-trips through fresh replay', () => {
  type ComplexState = {
    readonly n: number;
    readonly empty: Readonly<Record<string, number>>;
    readonly nested: readonly (readonly number[])[];
    readonly dag: { readonly left: { readonly v: number }; readonly right: { readonly v: number } };
    readonly [key: string]: JsonValue;
  };

  const buildState = (n: number, reverseKeys: boolean): ComplexState => {
    const shared = { v: n === 0 ? -0 : n };
    const protoVal = { p: n === 0 ? -0 : n };
    const base: Record<string, unknown> = reverseKeys
      ? {
          dag: { right: shared, left: shared },
          nested: n === 0 ? [[-0], []] : [[n], [n, 0]],
          empty: n === 0 ? {} : { flag: n },
          n: n === 0 ? -0 : n,
        }
      : {
          n,
          empty: n === 0 ? {} : { flag: n },
          nested: n === 0 ? [[0], []] : [[n], [n, 0]],
          dag: { left: shared, right: shared },
        };
    Object.defineProperty(base, '__proto__', {
      value: protoVal,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return base as ComplexState;
  };

  const makeComplexModel = (): Model<ComplexState> => {
    const sub = uses(oracleSub);
    let callParity = 0;
    return model<ComplexState>({
      subjects: { sub },
      init: [buildState(0, false)],
      actions: {
        step: {
          params: () => {
            callParity += 1;
            return callParity % 2 === 1
              ? [{ a: 1, b: -0 }, { b: 0, a: 1 }, { a: 2, b: 0 }]
              : [{ b: 0, a: 1 }, { a: 1, b: 0 }, { b: -0, a: 2 }];
          },
          when: (w, p) => w.n + (p as { readonly a: number }).a <= 2,
          next: (w, p) => {
            callParity += 1;
            const nextN = sub.inc(w.n, (p as { readonly a: number }).a);
            return buildState(nextN, callParity % 2 === 0);
          },
        },
      },
      invariants: {
        bounded: {
          claim: 'n <= 2 and __proto__.p === n and no -0',
          holds: (w) => {
            const protoProp = w['__proto__'] as { readonly p: number };
            return (
              w.n <= 2 &&
              !Object.is(w.n, -0) &&
              !Object.is(protoProp.p, -0) &&
              protoProp.p === w.n &&
              w.dag.left.v === w.n &&
              w.dag.right.v === w.n
            );
          },
        },
      },
      reachable: {
        reach2: { claim: 'can reach n === 2', goal: (w) => w.n === 2 },
      },
      terminal: (w) => w.n === 2,
      faults: {
        overshoot: { swap: { 'sub.inc': (n: number, d = 1) => n + d + 5 }, breaks: ['bounded', 'reach2'] },
      },
    });
  };

  const res = check(makeComplexModel());
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 3);

  const subOracle = uses(oracleSub);
  const oracleSpec: ModelSpec<S> = {
    subjects: { sub: subOracle },
    init: [{ s: 0 }],
    actions: {
      step: {
        params: () => [1, 2],
        when: (w, d) => w.s + (d as number) <= 2,
        next: (w, d) => ({ s: subOracle.inc(w.s, d as number) }),
      },
    },
    invariants: { bounded: { claim: 's <= 2', holds: (w) => w.s <= 2 } },
    reachable: { reach2: { claim: 'can reach 2', goal: (w) => w.s === 2 } },
    terminal: (w) => w.s === 2,
    faults: {},
  };
  const oracleRes = naiveOracle(oracleSpec);
  assert.equal(res.states, oracleRes.states);
  assert.equal(res.verdict, oracleRes.verdict);

  assert.equal(assertAllCounterexamplesRoundTrip('complex-shapes', makeComplexModel), 3);

  const rep = replay(makeComplexModel(), {
    init: buildState(0, true),
    steps: [{ kind: 'action', action: 'step', param: { b: -0, a: 2 } }],
  });
  assert.equal(rep.status, 'ok');
  assert.equal(rep.finalState.n, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(rep.finalState, '__proto__'), true);
});

test('check() invalid_model parity: replay() returns status "error" on invalid models rather than "ok" or "violated"', () => {
  type InvalidCase = {
    readonly name: string;
    readonly build: () => Model<S>;
    readonly traces: readonly Trace<S>[];
  };

  const invalidCases: readonly InvalidCase[] = [
    {
      name: 'terminal state with outgoing non-self-loop transition',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            step: {
              when: (w) => w.s < 2,
              next: (w) => ({ s: sub.inc(w.s) }),
            },
          },
          invariants: { le2: { claim: 's <= 2', holds: (w) => w.s <= 2 } },
          terminal: (w) => w.s === 1,
          faults: {},
        });
      },
      traces: [
        { init: { s: 0 }, steps: [{ kind: 'action', action: 'step' }] },
        {
          init: { s: 0 },
          steps: [
            { kind: 'action', action: 'step' },
            { kind: 'action', action: 'step' },
          ],
        },
      ],
    },
    {
      name: 'terminal state with outgoing transition discovered during reachable BFS',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            step: {
              when: (w) => w.s < 3,
              next: (w) => ({ s: sub.inc(w.s) }),
            },
          },
          invariants: { le3: { claim: 's <= 3', holds: (w) => w.s <= 3 } },
          reachable: { goal3: { claim: 'can reach 3', goal: (w) => w.s === 3 } },
          terminal: (w) => w.s === 1,
          faults: {},
        });
      },
      traces: [{ init: { s: 0 }, steps: [] }],
    },
    {
      name: 'post-step runtime throw after earlier invariant violation',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            step: {
              when: (w) => w.s < 2,
              next: (w) => {
                if (w.s === 1) throw new Error('post-step throw');
                return { s: sub.inc(w.s) };
              },
            },
          },
          invariants: { zeroOnly: { claim: 's === 0', holds: (w) => w.s === 0 } },
          faults: {},
        });
      },
      traces: [{ init: { s: 0 }, steps: [{ kind: 'action', action: 'step' }] }],
    },
    {
      name: 'maxStates limit exceeded with satisfied reachable goal at final state',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          maxStates: 1,
          actions: {
            step: {
              when: (w) => w.s < 2,
              next: (w) => ({ s: sub.inc(w.s) }),
            },
          },
          invariants: { le2: { claim: 's <= 2', holds: (w) => w.s <= 2 } },
          reachable: { atZero: { claim: 'can reach 0', goal: (w) => w.s === 0 } },
          faults: {},
        });
      },
      traces: [{ init: { s: 0 }, steps: [] }],
    },
  ];

  for (const tc of invalidCases) {
    const checkRes = check(tc.build());
    assert.equal(checkRes.verdict, 'invalid_model', `${tc.name}: expected check() invalid_model, got ${checkRes.verdict}`);
    for (const trace of tc.traces) {
      const replayRes = replay(tc.build(), trace);
      assert.equal(replayRes.status, 'error', `${tc.name}: expected replay() error, got ${JSON.stringify(replayRes)}`);
    }
  }
});

test('Oracle-only uses() models fail Gate 4 vacuity and fault swap validation across invariants, steps, reachable, bound, and terminal', () => {
  const cases: readonly { readonly name: string; readonly build: () => Model<S> }[] = [
    {
      name: 'invariants-only',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            inc: { when: (w) => w.s < 2, next: (w) => ({ s: w.s + 1 }) },
          },
          invariants: {
            inRange: { claim: 's <= 2', holds: (w) => w.s <= sub.identity(2) },
          },
          terminal: (w) => w.s === 2,
          faults: {
            mutateInv: { swap: { 'sub.identity': () => -1 }, breaks: ['inRange'] },
          },
        });
      },
    },
    {
      name: 'steps-only',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            inc: { when: (w) => w.s < 2, next: (w) => ({ s: w.s + 1 }) },
          },
          invariants: {
            inRange: { claim: 's <= 2', holds: (w) => w.s <= 2 },
          },
          steps: {
            stepByOne: {
              claim: 'delta <= 1',
              holds: (prev, _st, next) => next.s - prev.s <= sub.identity(1),
            },
          },
          terminal: (w) => w.s === 2,
          faults: {
            mutateStep: { swap: { 'sub.identity': () => 0 }, breaks: ['stepByOne'] },
          },
        });
      },
    },
    {
      name: 'reachable-only',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            inc: { when: (w) => w.s < 2, next: (w) => ({ s: w.s + 1 }) },
          },
          invariants: {
            inRange: { claim: 's <= 2', holds: (w) => w.s <= 2 },
          },
          reachable: {
            reach2: { claim: 'can reach 2', goal: (w) => w.s === sub.identity(2) },
          },
          terminal: (w) => w.s === 2,
          faults: {
            mutateGoal: { swap: { 'sub.identity': () => 99 }, breaks: ['reach2'] },
          },
        });
      },
    },
    {
      name: 'bound-only',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            inc: { when: (w) => w.s < 2, next: (w) => ({ s: w.s + 1 }) },
          },
          bound: (w) => w.s <= sub.identity(2),
          invariants: {
            inRange: { claim: 's <= 2', holds: (w) => w.s <= 2 },
          },
          terminal: (w) => w.s === 2,
          faults: {
            mutateBound: { swap: { 'sub.identity': () => 0 }, breaks: ['inRange'] },
          },
        });
      },
    },
    {
      name: 'terminal-only',
      build: () => {
        const sub = uses(oracleSub);
        return model<S>({
          subjects: { sub },
          init: [{ s: 0 }],
          actions: {
            inc: { when: (w) => w.s < 2, next: (w) => ({ s: w.s + 1 }) },
          },
          invariants: {
            inRange: { claim: 's <= 2', holds: (w) => w.s <= 2 },
          },
          terminal: (w) => w.s === sub.identity(2),
          faults: {
            mutateTerminal: { swap: { 'sub.identity': () => 99 }, breaks: ['deadlock'] },
          },
        });
      },
    },
  ];

  for (const tc of cases) {
    const res = check(tc.build());
    assert.equal(res.verdict, 'invalid_model', `${tc.name}: expected invalid_model, got ${res.verdict}`);
    assert.deepEqual(res.subjects['sub'], [], `${tc.name}: oracle-only calls must not populate baseline subjects`);
    assert.ok(
      res.failures.some((f) => f.kind === 'vacuity' && f.message.includes('0 invoked functions')),
      `${tc.name}: must fail Gate 4 vacuity`,
    );
    assert.ok(
      res.failures.some((f) => f.kind === 'fault' && f.message.includes('never called through uses()')),
      `${tc.name}: must reject fault targeting oracle-only function`,
    );
  }
});

test('Faults on shared uses() helpers mutate only transitions and preserve check() -> replay() parity', () => {
  const makeSharedModel = (): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      actions: {
        advance: {
          when: (w) => w.s < 2,
          next: (w) => ({ s: sub.identity(w.s + 1) }),
        },
      },
      bound: (w) => w.s <= sub.identity(20),
      invariants: {
        inRange: { claim: 's <= 2', holds: (w) => w.s <= sub.identity(2) },
      },
      steps: {
        maxDelta1: { claim: 'delta <= 1', holds: (prev, _st, next) => next.s - prev.s <= sub.identity(1) },
      },
      reachable: {
        canReach2: { claim: 'can reach 2', goal: (w) => w.s === sub.identity(2) },
      },
      terminal: (w) => w.s === sub.identity(2),
      faults: {
        overshoot: {
          swap: { 'sub.identity': (n: number) => n + 10 },
          breaks: ['inRange', 'maxDelta1', 'canReach2'],
        },
      },
    });
  };

  const res = check(makeSharedModel());
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.deepEqual(res.subjects['sub'], ['identity']);
  assert.deepEqual(res.faults['overshoot']?.broken, ['canReach2', 'inRange', 'maxDelta1']);
  assert.equal(assertAllCounterexamplesRoundTrip('shared-helper-fault', makeSharedModel), 4);

  const makeOracleOnlySwapAttempt = (): Model<S> => {
    const sub = uses(oracleSub);
    return model<S>({
      subjects: { sub },
      init: [{ s: 0 }],
      actions: {
        advance: {
          when: (w) => w.s < 2,
          next: (w) => {
            sub.identity(0);
            return { s: sub.inc(w.s) };
          },
        },
      },
      invariants: {
        inRange: { claim: 's <= 2', holds: (w) => w.s <= sub.identity(2) },
      },
      terminal: (w) => w.s === 2,
      faults: {
        onlyOracleWouldBreak: {
          swap: { 'sub.identity': () => -1 },
          breaks: ['inRange'],
        },
      },
    });
  };

  const attemptRes = check(makeOracleOnlySwapAttempt());
  assert.equal(attemptRes.verdict, 'invalid_model');
  assert.ok(
    attemptRes.failures.some((f) => f.kind === 'fault' && f.property === 'inRange'),
    `expected fault failure for inRange, got ${JSON.stringify(attemptRes.failures)}`,
  );
  assert.ok(
    attemptRes.failures.some((f) => f.kind === 'vacuity' && f.property === 'inRange'),
    `expected vacuity gate 6 failure for inRange, got ${JSON.stringify(attemptRes.failures)}`,
  );

  const repOk = replay(makeOracleOnlySwapAttempt(), {
    init: { s: 0 },
    steps: [{ kind: 'action', action: 'advance' }],
    fault: 'onlyOracleWouldBreak',
  });
  assert.equal(repOk.status, 'ok');
  assert.deepEqual(repOk.finalState, { s: 1 });
});

