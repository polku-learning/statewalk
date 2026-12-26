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
      '        if (w.id === N - 1) {',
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
      '    outOfRange: { swap: { "sub.step": () => N + 5 }, breaks: ["inRange"] },',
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

function measureStructuredHeap(config: {
  readonly states: number;
  readonly mode: 'check' | 'replay';
  readonly fieldCount: number;
  readonly fieldLen: number;
  readonly unicode: boolean;
}): {
  readonly outcome: string;
  readonly jsonChars: number;
  readonly liveDeltaBytes: number;
  readonly liveBytesPerState: number;
} {
  const tmpDir = mkdtempSync(join(tmpdir(), 'statewalk-struct-mem-'));
  try {
    const subjectPath = join(tmpDir, 'struct-subject.mjs');
    writeFileSync(
      subjectPath,
      [
        'export function step(id, n) {',
        '  return (id + 1) % n;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const script = [
      `import { check, model, replay, uses } from ${JSON.stringify(DIST_INDEX)};`,
      `import * as structSub from ${JSON.stringify(subjectPath)};`,
      'const cfg = JSON.parse(process.argv[1]);',
      'const N = cfg.states;',
      'const prefix = cfg.unicode ? "\\u20ac" : "a";',
      'const fields = [];',
      'for (let i = 0; i < cfg.fieldCount; i += 1) {',
      '  const pad = "v".repeat(Math.max(0, cfg.fieldLen - 2));',
      '  fields.push([prefix + "0" + pad, prefix + "1" + pad]);',
      '}',
      'const nestedMeta = [',
      '  { region: prefix + "eu-west-1", tier: "pro", tags: ["alpha", "beta", prefix + "gamma"] },',
      '  { region: prefix + "us-east-1", tier: "enterprise", tags: ["delta", "epsilon", prefix + "zeta"] },',
      '];',
      'function makeState(id) {',
      '  const parity = id & 1;',
      '  const obj = { id, meta: nestedMeta[parity] };',
      '  for (let i = 0; i < cfg.fieldCount; i += 1) {',
      '    obj["f" + String(i).padStart(2, "0")] = fields[i][parity];',
      '  }',
      '  return obj;',
      '}',
      'const jsonChars = JSON.stringify(makeState(N - 1)).length;',
      'let livePeak = 0;',
      'globalThis.gc();',
      'globalThis.gc();',
      'const baseHeap = process.memoryUsage().heapUsed;',
      'const sub = uses(structSub);',
      'const m = model({',
      '  subjects: { sub },',
      '  init: [makeState(0)],',
      '  maxStates: N + 10,',
      '  actions: {',
      '    advance: {',
      '      when: (w) => w.id < N - 1,',
      '      next: (w) => makeState(sub.step(w.id, N)),',
      '    },',
      '    wrap: {',
      '      when: (w) => w.id === N - 1,',
      '      next: (w) => makeState(sub.step(w.id, N)),',
      '    },',
      '  },',
      '  invariants: {',
      '    inRange: {',
      '      claim: "id in [0, N)",',
      '      holds: (w) => {',
      '        if (w.id === N - 1) {',
      '          globalThis.gc();',
      '          globalThis.gc();',
      '          const live = process.memoryUsage().heapUsed;',
      '          if (live > livePeak) livePeak = live;',
      '        }',
      '        return w.id >= 0 && w.id < N;',
      '      },',
      '    },',
      '  },',
      '  ...(cfg.mode === "replay" ? { reachable: { unreachableGoal: { claim: "unreachable", goal: (w) => {',
      '    if (w.id === N - 1) {',
      '      globalThis.gc();',
      '      globalThis.gc();',
      '      const live = process.memoryUsage().heapUsed;',
      '      if (live > livePeak) livePeak = live;',
      '    }',
      '    return w.id === -1;',
      '  } } } } : {}),',
      '  faults: {',
      '    outOfRange: { swap: { "sub.step": () => N + 5 }, breaks: ["inRange"] },',
      '  },',
      '});',
      'const outcome = cfg.mode === "check" ? check(m).verdict : replay(m, { init: makeState(0), steps: [] }).status;',
      'const liveDeltaBytes = Math.max(0, livePeak - baseHeap);',
      'process.stdout.write(JSON.stringify({',
      '  outcome,',
      '  jsonChars,',
      '  liveDeltaBytes,',
      '  liveBytesPerState: Math.round(liveDeltaBytes / N),',
      '}));',
    ].join('\n');

    const raw = execFileSync(execPath, ['--expose-gc', '--input-type=module', '-e', script, JSON.stringify(config)], {
      encoding: 'utf8',
    });
    return JSON.parse(raw) as {
      readonly outcome: string;
      readonly jsonChars: number;
      readonly liveDeltaBytes: number;
      readonly liveBytesPerState: number;
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Structured 1-2 KB state key retention stays compact and UTF-16 invariant across check() and replay()', () => {
  const N = 8_000;
  const check1kAscii = measureStructuredHeap({ states: N, mode: 'check', fieldCount: 16, fieldLen: 52, unicode: false });
  const check1kUnicode = measureStructuredHeap({ states: N, mode: 'check', fieldCount: 16, fieldLen: 52, unicode: true });
  const check2kAscii = measureStructuredHeap({ states: N, mode: 'check', fieldCount: 32, fieldLen: 52, unicode: false });
  const replay2kAscii = measureStructuredHeap({ states: N, mode: 'replay', fieldCount: 32, fieldLen: 52, unicode: false });
  const replay1kUnicode = measureStructuredHeap({ states: N, mode: 'replay', fieldCount: 16, fieldLen: 52, unicode: true });

  assert.equal(check1kAscii.outcome, 'verified');
  assert.equal(check1kUnicode.outcome, 'verified');
  assert.equal(check2kAscii.outcome, 'verified');
  assert.equal(replay2kAscii.outcome, 'violated');
  assert.equal(replay1kUnicode.outcome, 'violated');

  assert.ok(check1kAscii.jsonChars >= 1000, `Expected >=1000-char 1KB state, got ${check1kAscii.jsonChars}`);
  assert.ok(check2kAscii.jsonChars >= 1900, `Expected >=1900-char 2KB state, got ${check2kAscii.jsonChars}`);

  assert.ok(
    check2kAscii.liveBytesPerState < 600,
    `Expected compact check() retention (<600 B/state) for 2KB structured states, got ${check2kAscii.liveBytesPerState} B/state`,
  );
  assert.ok(
    replay2kAscii.liveBytesPerState < 600,
    `Expected compact replay() retention (<600 B/state) for 2KB structured states, got ${replay2kAscii.liveBytesPerState} B/state`,
  );
  assert.ok(
    check1kUnicode.liveBytesPerState < 600,
    `Expected UTF-16 invariant check() retention (<600 B/state) for U+20AC 1KB states, got ${check1kUnicode.liveBytesPerState} B/state`,
  );
  assert.ok(
    replay1kUnicode.liveBytesPerState < 600,
    `Expected UTF-16 invariant replay() retention (<600 B/state) for U+20AC 1KB states, got ${replay1kUnicode.liveBytesPerState} B/state`,
  );
  assert.ok(
    Math.abs(check1kUnicode.liveBytesPerState - check1kAscii.liveBytesPerState) < 250,
    `Expected no V8 UTF-16 doubling on U+20AC states (ascii=${check1kAscii.liveBytesPerState} B/state, unicode=${check1kUnicode.liveBytesPerState} B/state)`,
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
