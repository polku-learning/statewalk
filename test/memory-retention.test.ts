import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import * as oracleSub from './fixtures/oracle-subjects.ts';

const DIST_INDEX = resolve(import.meta.dirname, '..', 'dist', 'index.js');

type MemSample = {
  readonly verdict: string;
  readonly states: number;
  readonly edges: number;
  readonly liveDeltaBytes: number;
  readonly liveBytesPerState: number;
};

function measureLiveHeap(config: {
  readonly states: number;
  readonly withReachable: boolean;
  readonly withParams: boolean;
  readonly dupEdges: number;
  readonly payloadSize: number;
  readonly lateBreak?: boolean;
}): MemSample {
  const tmpDir = mkdtempSync(join(tmpdir(), 'statewalk-mem-test-'));
  try {
    const subjectPath = join(tmpDir, 'mem-subject.mjs');
    writeFileSync(
      subjectPath,
      [
        'export function step(id, delta, n) {',
        '  return (id + delta) % n;',
        '}',
        'export function makePayload(id, size) {',
        '  return `${id}:${"x".repeat(size)}`;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const script = [
      `import { check, model, uses } from ${JSON.stringify(DIST_INDEX)};`,
      `import * as memSub from ${JSON.stringify(subjectPath)};`,
      'const cfg = JSON.parse(process.argv[1]);',
      'const N = cfg.states;',
      'const deltas = cfg.withParams ? [1, 2] : [1];',
      'for (let i = 0; i < cfg.dupEdges; i += 1) deltas.push(1);',
      'let livePeak = 0;',
      'globalThis.gc();',
      'globalThis.gc();',
      'const baseHeap = process.memoryUsage().heapUsed;',
      'const sub = uses(memSub);',
      'const m = model({',
      '  subjects: { sub },',
      '  init: [{ id: 0, payload: memSub.makePayload(0, cfg.payloadSize) }],',
      '  maxStates: N + 10,',
      '  actions: {',
      '    advance: {',
      '      ...(cfg.withParams ? { params: () => deltas.map((d, idx) => ({ d, idx })) } : {}),',
      '      when: (w, p) => !(w.id === N - 1 && (p ? p.d === 2 : true)),',
      '      next: (w, p) => {',
      '        const nextId = sub.step(w.id, p ? p.d : 1, N);',
      '        return { id: nextId, payload: sub.makePayload(nextId, cfg.payloadSize) };',
      '      },',
      '    },',
      '    ...(cfg.withParams ? {} : {',
      '      wrap: {',
      '        when: (w) => w.id === N - 1,',
      '        next: (w) => {',
      '          const nextId = sub.step(w.id, 1, N);',
      '          return { id: nextId, payload: sub.makePayload(nextId, cfg.payloadSize) };',
      '        },',
      '      },',
      '    }),',
      '  },',
      '  invariants: {',
      '    inRange: {',
      '      claim: "id in [0, N)",',
      '      holds: (w) => {',
      '        if (w.id === N - 1 || w.id >= N) {',
      '          globalThis.gc();',
      '          globalThis.gc();',
      '          const live = process.memoryUsage().heapUsed;',
      '          if (live > livePeak) livePeak = live;',
      '        }',
      '        return w.id >= 0 && w.id < N;',
      '      },',
      '    },',
      '  },',
      '  ...(cfg.withReachable ? { reachable: { backToZero: { claim: "can reach 0", goal: (w) => w.id === 0 } } } : {}),',
      '  faults: {',
      '    outOfRange: {',
      '      swap: {',
      '        "sub.step": cfg.lateBreak',
      '          ? (id, delta, n) => (id === n - 2 ? n + 5 : (id + delta) % n)',
      '          : () => N + 5,',
      '      },',
      '      breaks: ["inRange"],',
      '    },',
      '    ...(cfg.withReachable ? { stuck: { swap: { "sub.step": (id) => (id === 0 ? 1 : id) }, breaks: ["backToZero"] } } : {}),',
      '  },',
      '});',
      'const res = check(m);',
      'const liveDeltaBytes = Math.max(0, livePeak - baseHeap);',
      'process.stdout.write(JSON.stringify({',
      '  verdict: res.verdict,',
      '  states: res.states,',
      '  edges: res.edges,',
      '  liveDeltaBytes,',
      '  liveBytesPerState: Math.round(liveDeltaBytes / N),',
      '}));',
    ].join('\n');

    const raw = execFileSync(execPath, ['--expose-gc', '--input-type=module', '-e', script, JSON.stringify(config)], {
      encoding: 'utf8',
    });
    return JSON.parse(raw) as MemSample;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Live heap per state stays bounded and flat under 24 duplicate multi-edges per pair', () => {
  const N = 6_000;
  const noReach = measureLiveHeap({ states: N, withReachable: false, withParams: false, dupEdges: 0, payloadSize: 384 });
  assert.equal(noReach.verdict, 'verified');
  assert.equal(noReach.states, N);
  assert.ok(
    noReach.liveBytesPerState < 900,
    `Expected bounded live heap per state (<900 B/state) without reachable, got ${noReach.liveBytesPerState} B/state (${noReach.liveDeltaBytes} B)`,
  );

  const reachFanout2 = measureLiveHeap({ states: N, withReachable: true, withParams: true, dupEdges: 0, payloadSize: 16 });
  const reachFanout26 = measureLiveHeap({ states: N, withReachable: true, withParams: true, dupEdges: 24, payloadSize: 16 });
  assert.equal(reachFanout2.verdict, 'verified');
  assert.equal(reachFanout26.verdict, 'verified');
  assert.equal(reachFanout2.states, N);
  assert.equal(reachFanout26.states, N);
  assert.ok(
    reachFanout2.liveBytesPerState < 640,
    `Expected bounded live heap per state (<640 B/state) with reachable fanout 2, got ${reachFanout2.liveBytesPerState} B/state`,
  );
  assert.ok(
    reachFanout26.liveBytesPerState < 640,
    `Expected bounded live heap per state (<640 B/state) with reachable fanout 26, got ${reachFanout26.liveBytesPerState} B/state`,
  );
  const dupEdgeOverhead = reachFanout26.liveBytesPerState - reachFanout2.liveBytesPerState;
  assert.ok(
    dupEdgeOverhead < 40,
    `Expected flat retained memory under 24 duplicate multi-edges (<40 B/state delta), got ${dupEdgeOverhead} B/state (fanout2=${reachFanout2.liveBytesPerState}, fanout26=${reachFanout26.liveBytesPerState})`,
  );
});

test('Late-breaking non-reachable fault on reachable model with 1.8 KB payloads does not retain dequeued states', () => {
  const N = 10_000;
  const early = measureLiveHeap({
    states: N,
    withReachable: true,
    withParams: false,
    dupEdges: 0,
    payloadSize: 1800,
    lateBreak: false,
  });
  const late = measureLiveHeap({
    states: N,
    withReachable: true,
    withParams: false,
    dupEdges: 0,
    payloadSize: 1800,
    lateBreak: true,
  });
  assert.equal(early.verdict, 'verified');
  assert.equal(late.verdict, 'verified');
  assert.equal(early.states, N);
  assert.equal(late.states, N);
  const lateOverhead = late.liveBytesPerState - early.liveBytesPerState;
  assert.ok(
    lateOverhead < 250,
    `Expected late-breaking non-reachable fault to avoid retaining state payloads (<250 B/state delta vs early), got ${lateOverhead} B/state (early=${early.liveBytesPerState}, late=${late.liveBytesPerState})`,
  );
  assert.ok(
    late.liveDeltaBytes < 32 * 1024 * 1024,
    `Expected live heap delta well below Workers memory limit (<32 MB for ${N} states), got ${(late.liveDeltaBytes / (1024 * 1024)).toFixed(2)} MB`,
  );
});

test('Multi-init reachable violations, duplicate multi-edges, and action-order mismatch hard-failure precedence remain exact', () => {
  type MultiState = { readonly branch: number; readonly step: number };

  const makeMultiInitModel = () => {
    const sub = uses(oracleSub);
    return model<MultiState>({
      subjects: { sub },
      init: [
        { branch: 0, step: 0 },
        { branch: 1, step: 0 },
      ],
      actions: {
        advance: {
          params: () => [0, 1, 2, 3],
          when: (w) => w.step < 2,
          next: (w) => ({ branch: w.branch, step: sub.inc(w.step) }),
        },
        resetZero: {
          when: (w) => w.branch === 0 && w.step === 2,
          next: () => ({ branch: 0, step: 0 }),
        },
      },
      terminal: (w) => w.branch === 1 && w.step === 2,
      invariants: {
        bounded: { claim: 'step <= 2', holds: (w) => w.step <= 2 },
      },
      reachable: {
        canHitZeroBranch: {
          claim: 'every state can reach branch 0 step 0',
          goal: (w) => w.branch === 0 && w.step === 0,
        },
      },
      faults: {
        overflow: {
          swap: { 'sub.inc': (n: number) => n + 5 },
          breaks: ['bounded'],
        },
      },
    });
  };

  const multiRes = check(makeMultiInitModel());
  assert.equal(multiRes.verdict, 'counterexample');
  const reachViol = multiRes.violations.find((v) => v.property === 'canHitZeroBranch');
  assert.ok(reachViol !== undefined);
  assert.deepEqual(reachViol.trace.init, { branch: 1, step: 0 });
  assert.equal(reachViol.trace.steps.length, 0);
  const replayedMulti = replay(makeMultiInitModel(), reachViol.trace);
  assert.equal(replayedMulti.status, 'violated');
  assert.ok(replayedMulti.violated.includes('canHitZeroBranch'));

  let sawActionA = false;
  const subOrder = uses(oracleSub);
  const orderMismatchModel = model<{ readonly s: number }>({
    subjects: { subOrder },
    init: [{ s: 0 }],
    actions: {
      a: {
        when: (w) => w.s === 0,
        next: (w) => {
          sawActionA = true;
          return { s: subOrder.inc(w.s) };
        },
      },
      b: {
        when: (w) => w.s === 0,
        next: (w) => ({ s: sawActionA ? subOrder.inc(w.s) + 1 : subOrder.inc(w.s) + 2 }),
      },
    },
    invariants: {
      nonNeg: {
        claim: 's >= 0',
        holds: (w) => {
          if (w.s === 0) sawActionA = false;
          return w.s >= 0;
        },
      },
    },
    faults: {},
  });
  const orderRes = check(orderMismatchModel);
  assert.equal(orderRes.verdict, 'invalid_model');
  assert.ok(orderRes.failures.some((f) => f.kind === 'determinism' && f.message.includes('action evaluation order')));

  let sawFirst = false;
  const subPrecedence = uses(oracleSub);
  const precedenceModel = model<{ readonly s: number }>({
    subjects: { subPrecedence },
    init: [{ s: 0 }],
    maxStates: 3,
    actions: {
      first: {
        when: (w) => w.s === 0,
        next: (w) => {
          sawFirst = true;
          return { s: subPrecedence.inc(w.s) };
        },
      },
      second: {
        when: (w) => w.s === 0,
        next: (w) => ({ s: sawFirst ? subPrecedence.inc(w.s) + 1 : subPrecedence.inc(w.s) + 10 }),
      },
      expandExtra: {
        when: (w) => w.s >= 10,
        next: (w) => ({ s: subPrecedence.inc(w.s) }),
      },
    },
    invariants: {
      nonNeg: {
        claim: 's >= 0',
        holds: (w) => {
          if (w.s === 0) sawFirst = false;
          return w.s >= 0;
        },
      },
    },
    faults: {},
  });
  const precRes = check(precedenceModel);
  assert.equal(precRes.verdict, 'invalid_model');
  assert.ok(precRes.failures.some((f) => f.kind === 'limit'));
  assert.ok(!precRes.failures.some((f) => f.kind === 'determinism' && f.message.includes('action evaluation order')));
});

test('stopWhenBroken guards reachable goal() during early-stopping faults while preserving fallback diagnostics', () => {
  const sub = uses(oracleSub);
  let faultActive = false;
  let goalCallsDuringFault = 0;

  const mEarlyStop = model<{ readonly n: number }>({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      advance: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: sub.inc(w.n) }),
      },
      reset: {
        when: (w) => w.n === 2,
        next: () => ({ n: 0 }),
      },
    },
    invariants: {
      safe: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    reachable: {
      canReset: {
        claim: 'can always reach n === 0',
        goal: (w) => {
          if (faultActive) {
            goalCallsDuringFault += 1;
            throw new Error('goal must not run during early-stopping non-reachable fault');
          }
          return w.n === 0;
        },
      },
    },
    faults: {
      breakSafeLater: {
        swap: {
          'sub.inc': (n: number) => {
            faultActive = true;
            return n === 0 ? 1 : 5;
          },
        },
        breaks: ['safe'],
      },
      breakReachable: {
        swap: {
          'sub.inc': (n: number) => {
            faultActive = false;
            return n === 0 ? 1 : 1;
          },
        },
        breaks: ['canReset'],
      },
    },
  });

  const earlyRes = check(mEarlyStop);
  assert.equal(earlyRes.verdict, 'verified', JSON.stringify(earlyRes.failures, null, 2));
  assert.equal(goalCallsDuringFault, 0);

  const subFallback = uses(oracleSub);
  const mFallbackDiag = model<{ readonly n: number }>({
    subjects: { sub: subFallback },
    init: [{ n: 0 }],
    actions: {
      advance: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: subFallback.inc(w.n) }),
      },
      reset: {
        when: (w) => w.n === 2,
        next: () => ({ n: 0 }),
      },
    },
    invariants: {
      safe: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    reachable: {
      canReset: {
        claim: 'can always reach n === 0',
        goal: (w) => w.n === 0,
      },
    },
    faults: {
      wrongTarget: {
        swap: {
          'sub.inc': (n: number) => (n === 0 ? 1 : 1),
        },
        breaks: ['safe'],
      },
    },
  });

  const fallbackRes = check(mFallbackDiag);
  assert.equal(fallbackRes.verdict, 'invalid_model');
  assert.ok(
    fallbackRes.failures.some(
      (f) => f.kind === 'fault' && f.message.includes('did not break expected property "safe" (actually broke: canReset, deadlock)'),
    ),
    JSON.stringify(fallbackRes.failures, null, 2),
  );
  assert.ok(fallbackRes.faults['wrongTarget']?.violations['canReset'] !== undefined);
});

test('Reversed pass single-evaluates all callbacks while base and fault passes keep doubleCheck', () => {
  const sub = uses(oracleSub);
  const counts = {
    params: 0,
    when: 0,
    next: 0,
    bound: 0,
    terminal: 0,
    inv: 0,
    step: 0,
    goal: 0,
  };

  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    bound: (w) => {
      counts.bound += 1;
      return w.n <= 2;
    },
    actions: {
      advance: {
        params: () => {
          counts.params += 1;
          return [1, 2];
        },
        when: (w, p) => {
          counts.when += 1;
          return w.n + p <= 2;
        },
        next: (w, p) => {
          counts.next += 1;
          return { n: sub.inc(w.n) + p - 1 };
        },
      },
    },
    terminal: (w) => {
      counts.terminal += 1;
      return w.n === 2;
    },
    invariants: {
      bounded: {
        claim: 'n <= 2',
        holds: (w) => {
          counts.inv += 1;
          return w.n <= 2;
        },
      },
    },
    steps: {
      mono: {
        claim: 'n increases',
        holds: (prev, _step, next) => {
          counts.step += 1;
          return next.n > prev.n;
        },
      },
    },
    reachable: {
      reach2: {
        claim: 'can reach 2',
        goal: (w) => {
          counts.goal += 1;
          return w.n === 2;
        },
      },
    },
    faults: {},
  });

  const res = check(m);
  assert.equal(res.verdict, 'invalid_model');
  assert.equal(res.states, 3);
  assert.equal(res.edges, 3);
  assert.equal(counts.params, 3 * 3);
  assert.equal(counts.when, 6 * 3);
  assert.equal(counts.next, 3 * 3);
  assert.equal(counts.bound, 4 * 3);
  assert.equal(counts.terminal, 3 * 3);
  assert.equal(counts.inv, 3 * 3);
  assert.equal(counts.step, 3 * 3);
  assert.equal(counts.goal, 3 * 3);

  const subFlaky = uses(oracleSub);
  let flip = false;
  const mFlakyFault = model({
    subjects: { sub: subFlaky },
    init: [{ n: 0 }],
    actions: {
      advance: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: subFlaky.inc(w.n) }),
      },
      reset: {
        when: (w) => w.n === 2,
        next: () => ({ n: 0 }),
      },
    },
    invariants: {
      safe: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    faults: {
      flaky: {
        swap: {
          'sub.inc': (n: number) => {
            flip = !flip;
            return flip ? n + 5 : n + 6;
          },
        },
        breaks: ['safe'],
      },
    },
  });

  const flakyRes = check(mFlakyFault);
  assert.equal(flakyRes.verdict, 'invalid_model');
  assert.ok(
    flakyRes.failures.some((f) => f.kind === 'determinism' && f.message.includes('Fault "flaky"')),
    JSON.stringify(flakyRes.failures, null, 2),
  );
});

test('Weak non-reachable fault on reachable model falls back to eager reachability pass with exact diagnostics', () => {
  const sub = uses(oracleSub);
  let inFault = false;
  let faultNextCalls = 0;

  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      advance: {
        when: (w) => w.n < 4,
        next: (w) => {
          const n = sub.inc(w.n);
          if (inFault) faultNextCalls += 1;
          return { n };
        },
      },
      reset: {
        when: (w) => w.n === 4,
        next: () => {
          if (inFault) faultNextCalls += 1;
          return { n: 0 };
        },
      },
    },
    invariants: {
      safe: { claim: 'n <= 4', holds: (w) => w.n <= 4 },
    },
    reachable: {
      canReset: { claim: 'can always reach 0', goal: (w) => w.n === 0 },
    },
    faults: {
      weakTarget: {
        swap: {
          'sub.inc': (n: number) => {
            inFault = true;
            return n < 2 ? n + 1 : n;
          },
        },
        breaks: ['safe'],
      },
    },
  });

  const res = check(m);
  assert.equal(res.verdict, 'invalid_model');
  assert.ok(
    res.failures.some(
      (f) => f.kind === 'fault' && f.message.includes('did not break expected property "safe" (actually broke: canReset, deadlock)'),
    ),
    JSON.stringify(res.failures, null, 2),
  );
  const canResetViol = res.faults['weakTarget']?.violations['canReset'];
  assert.ok(canResetViol !== undefined);
  assert.equal(faultNextCalls, 12);
  const replayed = replay(m, canResetViol.trace);
  assert.equal(replayed.status, 'violated');
  assert.ok(replayed.violated.includes('canReset'));
});

test('Reachability fallback rejects cross-pass non-deterministic fault or invariant disagreement instead of accepting second-pass violations', () => {
  const sub1 = uses(oracleSub);
  let swapCalls = 0;
  const statefulSwapModel = model({
    subjects: { sub: sub1 },
    init: [{ n: 0 }],
    actions: {
      advance: {
        when: (w) => w.n < 4,
        next: (w) => ({ n: sub1.inc(w.n) }),
      },
      reset: {
        when: (w) => w.n === 4,
        next: () => ({ n: 0 }),
      },
    },
    invariants: {
      safe: { claim: 'n <= 4', holds: (w) => w.n <= 4 },
    },
    reachable: {
      canReset: { claim: 'can always reach 0', goal: (w) => w.n === 0 },
    },
    faults: {
      stalled: {
        swap: { 'sub.inc': (n: number) => (n < 2 ? n + 1 : n) },
        breaks: ['canReset'],
      },
      weakTarget: {
        swap: {
          'sub.inc': (n: number) => {
            swapCalls += 1;
            return swapCalls > 6 ? 99 : n < 2 ? n + 1 : n;
          },
        },
        breaks: ['safe'],
      },
    },
  });

  const swapRes = check(statefulSwapModel);
  assert.equal(swapRes.verdict, 'invalid_model');
  assert.ok(
    swapRes.failures.some((f) => f.kind === 'determinism' && f.message.includes('Fault "weakTarget"')),
    JSON.stringify(swapRes.failures, null, 2),
  );
  assert.equal(swapRes.faults['weakTarget']?.broken.includes('safe'), false);
  assert.equal(swapRes.faults['weakTarget']?.violations['safe'], undefined);

  const sub2 = uses(oracleSub);
  let inWeakFault = false;
  let weakInvCalls = 0;
  const statefulInvModel = model({
    subjects: { sub: sub2 },
    init: [{ n: 0 }],
    actions: {
      advance: {
        when: (w) => w.n < 4,
        next: (w) => ({ n: sub2.inc(w.n) }),
      },
      reset: {
        when: (w) => w.n === 4,
        next: () => ({ n: 0 }),
      },
    },
    invariants: {
      safe: {
        claim: 'n <= 4',
        holds: (w) => {
          if (inWeakFault) {
            weakInvCalls += 1;
            if (weakInvCalls > 4) return false;
          }
          return w.n <= 4;
        },
      },
    },
    reachable: {
      canReset: { claim: 'can always reach 0', goal: (w) => w.n === 0 },
    },
    faults: {
      stalled: {
        swap: {
          'sub.inc': (n: number) => {
            inWeakFault = false;
            return n < 2 ? n + 1 : n;
          },
        },
        breaks: ['canReset'],
      },
      weakTarget: {
        swap: {
          'sub.inc': (n: number) => {
            inWeakFault = true;
            return n < 2 ? n + 1 : n;
          },
        },
        breaks: ['safe'],
      },
    },
  });

  const invRes = check(statefulInvModel);
  assert.equal(invRes.verdict, 'invalid_model');
  assert.ok(
    invRes.failures.some((f) => f.kind === 'determinism' && f.message.includes('Fault "weakTarget"')),
    JSON.stringify(invRes.failures, null, 2),
  );
  assert.equal(invRes.faults['weakTarget']?.broken.includes('safe'), false);
  assert.equal(invRes.faults['weakTarget']?.violations['safe'], undefined);
});
