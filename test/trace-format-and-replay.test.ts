import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import * as counterProd from './fixtures/counter-prod.ts';
import { buildConfigSecretCache, buildQueueOnceAck } from './fixtures/reference-models.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist/cli.js');
const DIST_INDEX_URL = new URL('../dist/index.js', import.meta.url).href;

function runCli(args: readonly string[], cwd: string): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  try {
    const out = execFileSync(execPath, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout: out, stderr: '' };
  } catch (err) {
    const e = err as { readonly status?: number; readonly stdout?: string; readonly stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    };
  }
}

test('replay() returns full state history on ok/violated traces and failedStep with prefix states on errors', () => {
  const prod = uses(counterProd);
  const m = model<{ readonly n: number; readonly tag: string }>({
    subjects: { counter: prod },
    init: [{ n: 0, tag: 'init' }],
    actions: {
      step: {
        when: (w) => w.n < 3,
        next: (w) => ({ n: prod.inc(w.n), tag: `s${prod.inc(w.n)}` }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.n === 3,
    faults: {
      explode: {
        swap: {
          'counter.inc': (n: number) => {
            if (n === 1) throw new Error('boom at n=1');
            return n + 1;
          },
        },
        breaks: ['bounded'],
      },
    },
  });

  const okRes = replay(m, {
    init: { n: 0, tag: 'init' },
    steps: [
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'step' },
    ],
  });
  assert.equal(okRes.status, 'ok');
  assert.deepEqual(okRes.states, [
    { n: 0, tag: 'init' },
    { n: 1, tag: 's1' },
    { n: 2, tag: 's2' },
  ]);
  assert.deepEqual(okRes.finalState, okRes.states[okRes.states.length - 1]);

  const violRes = replay(m, {
    init: { n: 0, tag: 'init' },
    steps: [
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'step' },
    ],
  });
  assert.equal(violRes.status, 'violated');
  assert.equal(violRes.states.length, 4);
  assert.deepEqual(violRes.states[3], { n: 3, tag: 's3' });
  assert.ok(violRes.violated.includes('bounded'));

  const stepErr = replay(m, {
    init: { n: 0, tag: 'init' },
    fault: 'explode',
    steps: [
      { kind: 'action', action: 'step' },
      { kind: 'action', action: 'step' },
    ],
  });
  assert.equal(stepErr.status, 'error');
  assert.equal(stepErr.failedStep, 1);
  assert.match(stepErr.error, /boom at n=1/);
  assert.deepEqual(stepErr.states, [
    { n: 0, tag: 'init' },
    { n: 1, tag: 's1' },
  ]);
  assert.deepEqual(stepErr.finalState, { n: 1, tag: 's1' });

  const initErr = replay(m, {
    init: { n: 99, tag: 'bad' },
    steps: [],
  });
  assert.equal(initErr.status, 'error');
  assert.equal(initErr.failedStep, undefined);
  assert.deepEqual(initErr.states, []);

  const mPostErr = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: { ok: { claim: 'ok', holds: () => true } },
    terminal: (w) => {
      if (w.n === 1) throw new Error('terminal boom');
      return false;
    },
    faults: {},
  });
  const postErr = replay(mPostErr, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step' }],
  });
  assert.equal(postErr.status, 'error');
  assert.equal(postErr.failedStep, undefined);
  assert.match(postErr.error, /terminal boom/);
  assert.deepEqual(postErr.states, [{ n: 0 }, { n: 1 }]);
});

test('recordViolation omits redundant leading kind prefix for invariants and deadlocks', () => {
  const queueRes = check(buildQueueOnceAck());
  assert.equal(queueRes.verdict, 'verified');
  const queueViol = queueRes.faults['ackBeforeSend']?.violations['noSilentJobLoss'];
  assert.ok(queueViol !== undefined);
  const queueReplay = replay(buildQueueOnceAck(), queueViol.trace);
  assert.equal(queueReplay.status, 'violated');
  assert.equal(queueReplay.states.length, queueViol.trace.steps.length + 1);

  const cacheRes = check(buildConfigSecretCache());
  assert.equal(cacheRes.verdict, 'verified');
  const cacheViol = cacheRes.faults['LatchOnError']?.violations['noPermanentFailureLatch'];
  assert.ok(cacheViol !== undefined);
  const cacheReplay = replay(buildConfigSecretCache(), cacheViol.trace);
  assert.equal(cacheReplay.status, 'violated');
  assert.equal(cacheReplay.states.length, cacheViol.trace.steps.length + 1);

  const prod = uses(counterProd);
  const mBroken = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: {
      noSilentJobLoss: { claim: 'n stays below 2', holds: (w) => w.n < 2 },
    },
    faults: {},
  });
  const brokenRes = check(mBroken);
  assert.equal(brokenRes.verdict, 'counterexample');
  const invFailure = brokenRes.failures.find((f) => f.kind === 'invariant');
  assert.ok(invFailure !== undefined);
  assert.equal(invFailure.message, '"noSilentJobLoss" violated: n stays below 2');
  const deadFailure = brokenRes.failures.find((f) => f.kind === 'deadlock');
  assert.ok(deadFailure !== undefined);
  assert.equal(deadFailure.message, 'No non-terminal deadlock state');
});

test('CLI renders multi-field diffs, added/removed/unchanged keys, non-object states, deduplicated headers, fault headers, purity errors, and runs replay once per trace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-trace-cli-'));
  try {
    writeFileSync(
      join(dir, 'prod.ts'),
      [
        'export function inc(n: number): number {',
        '  return n + 1;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const multiFieldModel = join(dir, 'broken-queue.model.ts');
    writeFileSync(
      multiFieldModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'type W = { readonly queued: number; readonly sent: number; readonly acked: number; readonly extra?: string };',
        'export default model<W>({',
        '  subjects: { q: prod },',
        '  init: [{ queued: 1, sent: 0, acked: 0 }],',
        '  actions: {',
        '    tag: {',
        '      when: (w) => w.queued === 1 && w.extra === undefined && w.acked === 0,',
        '      next: (w) => ({ ...w, extra: "tagged" }),',
        '    },',
        '    noop: {',
        '      when: (w) => w.extra === "tagged" && w.sent === 0,',
        '      next: (w) => w,',
        '    },',
        '    dropTagAndAck: {',
        '      when: (w) => w.extra === "tagged" && w.acked === 0,',
        '      next: (w) => ({ queued: w.queued, sent: w.sent, acked: prod.inc(w.acked) }),',
        '    },',
        '  },',
        '  invariants: {',
        '    noSilentJobLoss: { claim: "acked never exceeds sent", holds: (w) => w.acked <= w.sent },',
        '  },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const multiRes = runCli(['check', multiFieldModel], dir);
    assert.equal(multiRes.status, 1);
    assert.ok(multiRes.stderr.includes('- [invariant] "noSilentJobLoss" violated: acked never exceeds sent'), multiRes.stderr);
    assert.ok(multiRes.stderr.includes('- [deadlock] No non-terminal deadlock state'), multiRes.stderr);
    assert.equal(multiRes.stderr.includes('[invariant] invariant '), false, multiRes.stderr);
    assert.equal(multiRes.stderr.includes('[deadlock] deadlock '), false, multiRes.stderr);
    assert.ok(multiRes.stderr.includes('  init: {"queued":1,"sent":0,"acked":0}'), multiRes.stderr);
    assert.ok(multiRes.stderr.includes('  1. [action] tag -> +extra: "tagged"'), multiRes.stderr);
    assert.ok(multiRes.stderr.includes('  2. [action] dropTagAndAck -> acked: 0 -> 1, -extra') || multiRes.stderr.includes('  2. [action] dropTagAndAck -> -extra, acked: 0 -> 1'), multiRes.stderr);
    assert.equal(multiRes.stderr.includes('-> {"queued":1'), false, multiRes.stderr);
    assert.ok(multiRes.stderr.includes('  trace JSON: '), multiRes.stderr);

    const mutateModel = join(dir, 'mutate.model.ts');
    writeFileSync(
      mutateModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model<{ readonly items: number[] }>({',
        '  subjects: { s: prod },',
        '  init: [{ items: [] }],',
        '  actions: {',
        '    push: {',
        '      when: (w) => w.items.length < 2,',
        '      next: (w) => {',
        '        w.items.push(prod.inc(0));',
        '        return w;',
        '      },',
        '    },',
        '  },',
        '  invariants: { ok: { claim: "length <= 2", holds: (w) => w.items.length <= 2 } },',
        '  terminal: (w) => w.items.length === 2,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const mutateRes = runCli(['check', mutateModel], dir);
    assert.equal(mutateRes.status, 1);
    assert.match(mutateRes.stderr, /  1\. \[action\] push -> ERROR: .+/);

    const faultErrorModel = join(dir, 'fault-error.model.ts');
    writeFileSync(
      faultErrorModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0, keep: true }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < 2,',
        '      next: (w) => ({ n: prod.inc(w.n), keep: !w.keep }),',
        '    },',
        '  },',
        '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    crashOnSecond: {',
        '      swap: {',
        '        "counter.inc": (n: number) => {',
        '          if (n === 1) throw new Error("fault crash at step 2");',
        '          return n + 1;',
        '        },',
        '      },',
        '      breaks: ["bounded"],',
        '    },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const faultRes = runCli(['check', faultErrorModel], dir);
    assert.equal(faultRes.status, 1);
    assert.ok(faultRes.stderr.includes('  fault: crashOnSecond\n  init: {"n":0,"keep":true}'), faultRes.stderr);
    assert.ok(faultRes.stderr.includes('  1. [action] step -> n: 0 -> 1, keep: true -> false'), faultRes.stderr);
    assert.ok(faultRes.stderr.includes('  2. [action] step -> ERROR: fault crash at step 2'), faultRes.stderr);

    const scalarModel = join(dir, 'scalar.model.ts');
    writeFileSync(
      scalarModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model<number>({',
        '  subjects: { counter: prod },',
        '  init: [0],',
        '  actions: {',
        '    inc: { when: (w) => w < 2, next: (w) => prod.inc(w) },',
        '    stay: { when: (w) => w === 2, next: (w) => w },',
        '  },',
        '  invariants: { lt2: { claim: "w < 2", holds: (w) => w < 2 } },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const scalarRes = runCli(['check', scalarModel], dir);
    assert.equal(scalarRes.status, 1);
    assert.ok(scalarRes.stderr.includes('  init: 0'), scalarRes.stderr);
    assert.ok(scalarRes.stderr.includes('  1. [action] inc -> 1'), scalarRes.stderr);
    assert.ok(scalarRes.stderr.includes('  2. [action] inc -> 2'), scalarRes.stderr);

    const stepInvNoopModel = join(dir, 'noop-step.model.ts');
    writeFileSync(
      stepInvNoopModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    inc: { when: (w) => w.n < 1, next: (w) => ({ n: prod.inc(w.n) }) },',
        '    noop: { when: (w) => w.n === 1, next: (w) => w },',
        '  },',
        '  invariants: { ok: { claim: "n <= 1", holds: (w) => w.n <= 1 } },',
        '  steps: { noNoop: { claim: "noop forbidden", holds: (_p, s) => s.action !== "noop" } },',
        '  terminal: (w) => w.n === 1,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const noopRes = runCli(['check', stepInvNoopModel], dir);
    assert.equal(noopRes.status, 1);
    assert.ok(noopRes.stderr.includes('  2. [action] noop -> (no state change)'), noopRes.stderr);

    const countFile = join(dir, 'call-count.txt');
    writeFileSync(
      join(dir, 'counted-prod.ts'),
      [
        'import { writeFileSync } from "node:fs";',
        'let calls = 0;',
        'export function inc(n: number): number {',
        '  calls += 1;',
        `  writeFileSync(${JSON.stringify(countFile)}, String(calls), "utf8");`,
        '  return n + 1;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const linearModel = join(dir, 'linear.model.ts');
    writeFileSync(
      linearModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./counted-prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: { when: (w) => w.n < 6, next: (w) => ({ n: prod.inc(w.n) }) },',
        '  },',
        '  invariants: { lt6: { claim: "n < 6", holds: (w) => w.n < 6 } },',
        '  terminal: (w) => w.n === 6,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const linearRes = runCli(['check', linearModel], dir);
    assert.equal(linearRes.status, 1);
    const totalCalls = Number(readFileSync(countFile, 'utf8'));
    assert.equal(totalCalls, 30, `Expected 24 check calls + 6 single-pass replay calls = 30, got ${totalCalls}`);

    const postErrorModel = join(dir, 'post-error.model.ts');
    writeFileSync(
      postErrorModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 1, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { ok: { claim: "ok", holds: () => true } },',
        '  terminal: (w) => {',
        '    if (w.n === 1) throw new Error("post-step terminal error");',
        '    return false;',
        '  },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const postErrRes = runCli(['check', postErrorModel], dir);
    assert.equal(postErrRes.status, 1);
    assert.ok(postErrRes.stderr.includes('  1. [action] step -> n: 0 -> 1'), postErrRes.stderr);
    assert.ok(postErrRes.stderr.includes('  error: post-step terminal error'), postErrRes.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI formatStateDiff recurses through nested plain objects with safe dot/bracket paths and handles edge cases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-nested-diff-cli-'));
  try {
    writeFileSync(
      join(dir, 'prod.ts'),
      [
        'export function inc(n: number): number {',
        '  return n + 1;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const nestedJobModel = join(dir, 'nested-job.model.ts');
    writeFileSync(
      nestedJobModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'type W = {',
        '  readonly job: {',
        '    readonly id: string;',
        '    readonly status: string;',
        '    readonly retries: number;',
        '    readonly tag?: string;',
        '    readonly owner?: string;',
        '    readonly tags: readonly string[];',
        '    readonly deep: { readonly a: { readonly b: number } };',
        '  };',
        '  readonly meta: { readonly env: string; readonly region: string };',
        '};',
        'export default model<W>({',
        '  subjects: { q: prod },',
        '  init: [{',
        '    job: { id: "j1", status: "pending", retries: 0, tag: "old", tags: ["a"], deep: { a: { b: 0 } } },',
        '    meta: { env: "prod", region: "us" },',
        '  }],',
        '  actions: {',
        '    retry: {',
        '      when: (w) => w.job.retries === 0,',
        '      next: (w) => ({',
        '        job: { ...w.job, retries: prod.inc(w.job.retries) },',
        '        meta: { region: w.meta.region, env: w.meta.env },',
        '      }),',
        '    },',
        '    reassign: {',
        '      when: (w) => w.job.retries === 1 && w.job.deep.a.b === 0,',
        '      next: (w) => ({',
        '        job: {',
        '          id: w.job.id,',
        '          status: w.job.status,',
        '          retries: w.job.retries,',
        '          tags: [...w.job.tags, "b"],',
        '          deep: { a: { b: prod.inc(w.job.deep.a.b) } },',
        '          owner: "w1",',
        '        },',
        '        meta: w.meta,',
        '      }),',
        '    },',
        '  },',
        '  invariants: {',
        '    bZero: { claim: "deep.a.b stays 0", holds: (w) => w.job.deep.a.b === 0 },',
        '  },',
        '  terminal: (w) => w.job.deep.a.b === 1,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const nestedRes = runCli(['check', nestedJobModel], dir);
    assert.equal(nestedRes.status, 1);
    assert.ok(nestedRes.stderr.includes('  1. [action] retry -> job.retries: 0 -> 1\n'), nestedRes.stderr);
    assert.equal(nestedRes.stderr.includes('-> job: {'), false, nestedRes.stderr);
    assert.ok(
      nestedRes.stderr.includes(
        '  2. [action] reassign -> -job.tag, job.tags: ["a"] -> ["a","b"], job.deep.a.b: 0 -> 1, +job.owner: "w1"\n',
      ),
      nestedRes.stderr,
    );

    const specialKeysModel = join(dir, 'special-keys.model.ts');
    writeFileSync(
      specialKeysModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'type W = {',
        '  readonly "a.b": number;',
        '  readonly "": number;',
        '  readonly a: {',
        '    readonly b: number;',
        '    readonly "b.c": number;',
        '    readonly "b\\"c": number;',
        '    readonly "b[0]": number;',
        '    readonly "b c": number;',
        '    readonly "": number;',
        '  };',
        '};',
        'export default model<W>({',
        '  subjects: { q: prod },',
        '  init: [{',
        '    "a.b": 0,',
        '    "": 0,',
        '    a: { b: 0, "b.c": 0, "b\\"c": 0, "b[0]": 0, "b c": 0, "": 0 },',
        '  }],',
        '  actions: {',
        '    bump: {',
        '      when: (w) => w["a.b"] === 0,',
        '      next: (w) => ({',
        '        "a.b": prod.inc(w["a.b"]),',
        '        "": prod.inc(w[""]),',
        '        a: {',
        '          b: prod.inc(w.a.b),',
        '          "b.c": prod.inc(w.a["b.c"]),',
        '          "b\\"c": prod.inc(w.a["b\\"c"]),',
        '          "b[0]": prod.inc(w.a["b[0]"]),',
        '          "b c": prod.inc(w.a["b c"]),',
        '          "": prod.inc(w.a[""]),',
        '        },',
        '      }),',
        '    },',
        '  },',
        '  invariants: {',
        '    stayZero: { claim: "a.b stays 0", holds: (w) => w.a.b === 0 },',
        '  },',
        '  terminal: (w) => w.a.b === 1,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const specialRes = runCli(['check', specialKeysModel], dir);
    assert.equal(specialRes.status, 1);
    assert.ok(
      specialRes.stderr.includes(
        '  1. [action] bump -> "a.b": 0 -> 1, "": 0 -> 1, a.b: 0 -> 1, a["b.c"]: 0 -> 1, a["b\\"c"]: 0 -> 1, a["b[0]"]: 0 -> 1, a["b c"]: 0 -> 1, a[""]: 0 -> 1\n',
      ),
      specialRes.stderr,
    );

    const shapeTransitionsModel = join(dir, 'shape-transitions.model.ts');
    writeFileSync(
      shapeTransitionsModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'type Box = Record<string, unknown> | null | readonly number[] | string;',
        'type W = { readonly box: Box; readonly phase: number };',
        'export default model<W>({',
        '  subjects: { q: prod },',
        '  init: [{ box: {}, phase: 0 }],',
        '  actions: {',
        '    fillBox: { when: (w) => w.phase === 0, next: (w) => ({ box: { x: 1 }, phase: prod.inc(w.phase) }) },',
        '    emptyBox: { when: (w) => w.phase === 1, next: (w) => ({ box: {}, phase: prod.inc(w.phase) }) },',
        '    toNull: { when: (w) => w.phase === 2, next: (w) => ({ box: null, phase: prod.inc(w.phase) }) },',
        '    toArr: { when: (w) => w.phase === 3, next: (w) => ({ box: [1, 2], phase: prod.inc(w.phase) }) },',
        '    toScalar: { when: (w) => w.phase === 4, next: (w) => ({ box: "done", phase: prod.inc(w.phase) }) },',
        '    toObj: { when: (w) => w.phase === 5, next: (w) => ({ box: { ok: true }, phase: prod.inc(w.phase) }) },',
        '  },',
        '  invariants: {',
        '    lt6: { claim: "phase < 6", holds: (w) => w.phase < 6 },',
        '  },',
        '  terminal: (w) => w.phase === 6,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const shapeRes = runCli(['check', shapeTransitionsModel], dir);
    assert.equal(shapeRes.status, 1);
    assert.ok(shapeRes.stderr.includes('  1. [action] fillBox -> +box.x: 1, phase: 0 -> 1\n'), shapeRes.stderr);
    assert.ok(shapeRes.stderr.includes('  2. [action] emptyBox -> -box.x, phase: 1 -> 2\n'), shapeRes.stderr);
    assert.ok(shapeRes.stderr.includes('  3. [action] toNull -> box: {} -> null, phase: 2 -> 3\n'), shapeRes.stderr);
    assert.ok(shapeRes.stderr.includes('  4. [action] toArr -> box: null -> [1,2], phase: 3 -> 4\n'), shapeRes.stderr);
    assert.ok(shapeRes.stderr.includes('  5. [action] toScalar -> box: [1,2] -> "done", phase: 4 -> 5\n'), shapeRes.stderr);
    assert.ok(shapeRes.stderr.includes('  6. [action] toObj -> box: "done" -> {"ok":true}, phase: 5 -> 6\n'), shapeRes.stderr);

    const rootEmptyModel = join(dir, 'root-empty.model.ts');
    writeFileSync(
      rootEmptyModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'type W = { readonly a?: number };',
        'export default model<W>({',
        '  subjects: { q: prod },',
        '  init: [{}],',
        '  actions: {',
        '    addA: { when: (w) => w.a === undefined, next: () => ({ a: prod.inc(0) }) },',
        '    dropA: { when: (w) => w.a === 1, next: () => ({}) },',
        '  },',
        '  invariants: { ok: { claim: "ok", holds: () => true } },',
        '  steps: { noDrop: { claim: "dropA forbidden", holds: (_p, s) => s.action !== "dropA" } },',
        '  terminal: (w) => w.a === 1,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const rootEmptyRes = runCli(['check', rootEmptyModel], dir);
    assert.equal(rootEmptyRes.status, 1);
    assert.ok(rootEmptyRes.stderr.includes('  1. [action] addA -> +a: 1\n'), rootEmptyRes.stderr);
    assert.ok(rootEmptyRes.stderr.includes('  2. [action] dropA -> -a\n'), rootEmptyRes.stderr);

    const reorderNoopModel = join(dir, 'reorder-noop.model.ts');
    writeFileSync(
      reorderNoopModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'type W = { readonly job: { readonly a: number; readonly b: number } };',
        'export default model<W>({',
        '  subjects: { q: prod },',
        '  init: [{ job: { a: 0, b: 1 } }],',
        '  actions: {',
        '    bump: { when: (w) => w.job.a === 0, next: (w) => ({ job: { a: prod.inc(w.job.a), b: w.job.b } }) },',
        '    reorder: { when: (w) => w.job.a === 1, next: (w) => ({ job: { b: w.job.b, a: w.job.a } }) },',
        '  },',
        '  invariants: { ok: { claim: "ok", holds: () => true } },',
        '  steps: { noReorder: { claim: "reorder forbidden", holds: (_p, s) => s.action !== "reorder" } },',
        '  terminal: (w) => w.job.a === 1,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const reorderRes = runCli(['check', reorderNoopModel], dir);
    assert.equal(reorderRes.status, 1);
    assert.ok(reorderRes.stderr.includes('  1. [action] bump -> job.a: 0 -> 1\n'), reorderRes.stderr);
    assert.ok(reorderRes.stderr.includes('  2. [action] reorder -> (no state change)\n'), reorderRes.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replay() evaluates final-state transitions once when checking reachable and supports multiple goals on the same state', () => {
  const prod = uses(counterProd);
  const nextCallsByState = new Map<number, number>();
  const m = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 3,
        next: (w) => {
          nextCallsByState.set(w.n, (nextCallsByState.get(w.n) ?? 0) + 1);
          return { n: prod.inc(w.n) };
        },
      },
    },
    invariants: {
      bounded: { claim: 'n <= 3', holds: (w) => w.n <= 3 },
    },
    reachable: {
      reachThree: { claim: 'can reach n === 3', goal: (w) => w.n === 3 },
      reachAtLeastThree: { claim: 'can reach n >= 3', goal: (w) => w.n >= 3 },
    },
    terminal: (w) => w.n === 3,
    faults: {},
  });

  const okRes = replay(m, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step' }],
  });
  assert.equal(okRes.status, 'ok');
  assert.equal(nextCallsByState.get(0), 1);
  assert.equal(nextCallsByState.get(1), 1);
  assert.equal(nextCallsByState.get(2), 1);

  const mUnreachable = model<{ readonly n: number }>({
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
    reachable: {
      reachOne: { claim: 'can reach 1', goal: (w) => w.n === 1 },
      reachNever: { claim: 'can reach 5', goal: (w) => w.n === 5 },
    },
    terminal: (w) => w.n === 2,
    faults: {},
  });

  const violRes = replay(mUnreachable, {
    init: { n: 0 },
    steps: [{ kind: 'action', action: 'step' }],
  });
  assert.equal(violRes.status, 'violated');
  assert.deepEqual(violRes.violated, ['reachNever']);
});

test('replay() validates params via O(1) canonical key lookup with key-order normalization and rejects unknown params', () => {
  const prod = uses(counterProd);
  type Param = { readonly a: number; readonly b: string };
  const paramsList: Param[] = [];
  for (let i = 0; i < 400; i += 1) {
    paramsList.push({ a: i, b: `k${i}` });
  }
  paramsList.push({ a: 399, b: 'k399' });

  const m = model({
    subjects: { counter: prod },
    init: [{ last: 0 }],
    actions: {
      pick: {
        params: () => paramsList,
        when: (w) => w.last === 0,
        next: (_w, p) => ({ last: prod.inc(p.a) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'last >= 0', holds: (w) => w.last >= 0 },
    },
    terminal: (w) => w.last > 0,
    faults: {},
  });

  const okRes = replay(m, {
    init: { last: 0 },
    steps: [{ kind: 'action', action: 'pick', param: { b: 'k399', a: 399 } }],
  });
  assert.equal(okRes.status, 'ok');
  assert.deepEqual(okRes.finalState, { last: 400 });

  const errRes = replay(m, {
    init: { last: 0 },
    steps: [{ kind: 'action', action: 'pick', param: { a: 999, b: 'missing' } }],
  });
  assert.equal(errRes.status, 'error');
  assert.equal(errRes.failedStep, 0);
  assert.match(errRes.error, /param not in params\(\)/);
});

test('explore() deduplicates parallel inEdges during reverse-BFS for passing and failing reachable properties', () => {
  const prod = uses(counterProd);
  const parallelParams = Array.from({ length: 16 }, (_v, i) => i);

  const mPass = model<{ readonly n: number }>({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      advance: {
        params: () => parallelParams,
        when: (w) => w.n < 3,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 3', holds: (w) => w.n <= 3 },
    },
    reachable: {
      done: { claim: 'always reaches n === 3', goal: (w) => w.n === 3 },
    },
    terminal: (w) => w.n === 3,
    faults: {
      stuckAtOne: {
        swap: {
          'counter.inc': (n: number) => (n >= 1 ? 1 : n + 1),
        },
        breaks: ['done'],
      },
      overflow: {
        swap: {
          'counter.inc': (n: number) => n + 4,
        },
        breaks: ['bounded'],
      },
    },
  });

  const passRes = check(mPass);
  assert.equal(passRes.verdict, 'verified');
  assert.equal(passRes.states, 4);
  assert.equal(passRes.edges, 48);
  const faultViol = passRes.faults['stuckAtOne']?.violations['done'];
  assert.ok(faultViol !== undefined);
  assert.equal(faultViol.trace.steps.length, 0);
  const faultReplay = replay(mPass, faultViol.trace);
  assert.equal(faultReplay.status, 'violated');
  assert.ok(faultReplay.violated.includes('done'));

  const mFail = model<{ readonly n: number; readonly dead: boolean }>({
    subjects: { counter: prod },
    init: [{ n: 0, dead: false }],
    actions: {
      advance: {
        params: () => parallelParams,
        when: (w) => !w.dead && w.n < 2,
        next: (w) => ({ n: prod.inc(w.n), dead: false }),
      },
      sidetrack: {
        params: () => parallelParams,
        when: (w) => !w.dead && w.n === 1,
        next: (w) => ({ n: w.n, dead: true }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    reachable: {
      done: { claim: 'always reaches n === 2', goal: (w) => w.n === 2 },
    },
    terminal: (w) => w.n === 2 || w.dead,
    faults: {},
  });

  const failRes = check(mFail);
  assert.equal(failRes.verdict, 'counterexample');
  const reachViol = failRes.violations.find((v) => v.property === 'done');
  assert.ok(reachViol !== undefined);
  assert.equal(reachViol.trace.steps.length, 2);
  const failReplay = replay(mFail, reachViol.trace);
  assert.equal(failReplay.status, 'violated');
  assert.ok(failReplay.violated.includes('done'));
});

test('CLI formatTrace skips reachability BFS while preserving post-step terminal errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-cli-reach-skip-'));
  try {
    const countFile = join(dir, 'reach-call-count.txt');
    writeFileSync(
      join(dir, 'counted-prod.ts'),
      [
        'import { writeFileSync } from "node:fs";',
        'let calls = 0;',
        'export function inc(n: number): number {',
        '  calls += 1;',
        `  writeFileSync(${JSON.stringify(countFile)}, String(calls), "utf8");`,
        '  return n + 1;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const reachModel = join(dir, 'reach-fail.model.ts');
    writeFileSync(
      reachModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./counted-prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: { when: (w) => w.n < 8, next: (w) => ({ n: prod.inc(w.n) }) },',
        '  },',
        '  invariants: {',
        '    lt2: { claim: "n < 2", holds: (w) => w.n < 2 },',
        '  },',
        '  reachable: {',
        '    reachEnd: { claim: "reaches 8", goal: (w) => w.n === 8 },',
        '  },',
        '  terminal: (w) => w.n === 8,',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const reachRes = runCli(['check', reachModel], dir);
    assert.equal(reachRes.status, 1);
    assert.ok(reachRes.stderr.includes('  1. [action] step -> n: 0 -> 1'), reachRes.stderr);
    assert.ok(reachRes.stderr.includes('  2. [action] step -> n: 1 -> 2'), reachRes.stderr);
    const totalCalls = Number(readFileSync(countFile, 'utf8'));
    assert.equal(totalCalls, 35, `Expected 32 check calls + 2 step replay calls + 1 final-state eval = 35, got ${totalCalls}`);

    const postErrReachModel = join(dir, 'post-err-reach.model.ts');
    writeFileSync(
      postErrReachModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./counted-prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 2, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { ok: { claim: "ok", holds: () => true } },',
        '  reachable: { reachTwo: { claim: "reaches 2", goal: (w) => w.n === 2 } },',
        '  terminal: (w) => {',
        '    if (w.n === 1) throw new Error("post-step terminal error with reachable");',
        '    return w.n === 2;',
        '  },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const postErrRes = runCli(['check', postErrReachModel], dir);
    assert.equal(postErrRes.status, 1);
    assert.ok(postErrRes.stderr.includes('  1. [action] step -> n: 0 -> 1'), postErrRes.stderr);
    assert.ok(postErrRes.stderr.includes('  error: post-step terminal error with reachable'), postErrRes.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check() and replay() reject undefined, non-function, and conflicting fault swaps upfront', () => {
  const prod = uses(counterProd);
  const mUndefined = model<{ readonly n: number }>({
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
      undefSwap: {
        swap: {
          'counter.inc': undefined,
        },
        breaks: ['bounded'],
      },
    },
  });

  const undefCheck = check(mUndefined);
  assert.equal(undefCheck.verdict, 'invalid_model');
  assert.ok(
    undefCheck.failures.some((f) => f.kind === 'fault' && f.message.includes('must be a function')),
    JSON.stringify(undefCheck.failures),
  );
  assert.equal(undefCheck.failures.some((f) => f.kind === 'soundness'), false);

  const undefReplay = replay(mUndefined, {
    init: { n: 0 },
    fault: 'undefSwap',
    steps: [{ kind: 'action', action: 'step' }],
  });
  assert.equal(undefReplay.status, 'error');
  assert.equal(undefReplay.failedStep, undefined);
  assert.deepEqual(undefReplay.states, []);
  assert.match(undefReplay.error, /must be a function/);

  const mNonFn = model<{ readonly n: number }>({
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
      badSwap: {
        swap: {
          'counter.inc': 42 as unknown as (n: number) => number,
        },
        breaks: ['bounded'],
      },
    },
  });

  const nonFnCheck = check(mNonFn);
  assert.equal(nonFnCheck.verdict, 'invalid_model');
  assert.ok(
    nonFnCheck.failures.some((f) => f.kind === 'fault' && f.message.includes('must be a function')),
    JSON.stringify(nonFnCheck.failures),
  );
  assert.equal(nonFnCheck.failures.some((f) => f.kind === 'soundness'), false);

  const nonFnReplay = replay(mNonFn, {
    init: { n: 0 },
    fault: 'badSwap',
    steps: [{ kind: 'action', action: 'step' }],
  });
  assert.equal(nonFnReplay.status, 'error');
  assert.equal(nonFnReplay.failedStep, undefined);
  assert.deepEqual(nonFnReplay.states, []);
  assert.match(nonFnReplay.error, /must be a function/);

  const mConflict = model<{ readonly n: number }>({
    subjects: { primary: prod, alias: prod },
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
      clash: {
        swap: {
          'primary.inc': (n: number) => n + 5,
          'alias.inc': (n: number) => n + 10,
        },
        breaks: ['bounded'],
      },
    },
  });

  const conflictCheck = check(mConflict);
  assert.equal(conflictCheck.verdict, 'invalid_model');
  assert.ok(
    conflictCheck.failures.some((f) => f.kind === 'fault' && f.message.includes('conflicting swap overrides')),
    JSON.stringify(conflictCheck.failures),
  );

  const conflictReplay = replay(mConflict, {
    init: { n: 0 },
    fault: 'clash',
    steps: [{ kind: 'action', action: 'step' }],
  });
  assert.equal(conflictReplay.status, 'error');
  assert.equal(conflictReplay.failedStep, undefined);
  assert.deepEqual(conflictReplay.states, []);
  assert.match(conflictReplay.error, /conflicting swap overrides/);
});

test('check() tracks fault swap invocations, flags uncalled swaps on early exit, skips on hard fault failure, and deduplicates breaks', () => {
  const prod = uses(counterProd);
  const mEarlyExit = model<{ readonly n: number; readonly stage: number }>({
    subjects: { counter: prod },
    init: [{ n: 0, stage: 0 }],
    actions: {
      first: {
        when: (w) => w.stage === 0,
        next: (w) => ({ n: prod.inc(w.n), stage: 1 }),
      },
      second: {
        when: (w) => w.stage === 1,
        next: (w) => ({ n: prod.add(w.n, 1), stage: 2 }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.stage === 2,
    faults: {
      earlyStop: {
        swap: {
          'counter.inc': () => 99,
          'counter.add': (a: number, b: number) => a + b + 50,
        },
        breaks: ['bounded'],
      },
    },
  });

  const earlyRes = check(mEarlyExit);
  assert.equal(earlyRes.verdict, 'invalid_model');
  assert.ok(
    earlyRes.failures.some(
      (f) => f.kind === 'fault' && f.message.includes('counter.add') && f.message.includes('never invoked during fault exploration'),
    ),
    JSON.stringify(earlyRes.failures),
  );

  const mHardFail = model<{ readonly n: number; readonly stage: number }>({
    subjects: { counter: prod },
    init: [{ n: 0, stage: 0 }],
    actions: {
      first: {
        when: (w) => w.stage === 0,
        next: (w) => ({ n: prod.inc(w.n), stage: 1 }),
      },
      second: {
        when: (w) => w.stage === 1,
        next: (w) => ({ n: prod.add(w.n, 1), stage: 2 }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.stage === 2,
    faults: {
      crashFirst: {
        swap: {
          'counter.inc': () => {
            throw new Error('hard fault crash');
          },
          'counter.add': (a: number, b: number) => a + b + 50,
        },
        breaks: ['bounded'],
      },
    },
  });

  const hardRes = check(mHardFail);
  assert.equal(hardRes.verdict, 'invalid_model');
  assert.ok(hardRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('hard fault crash')));
  assert.equal(
    hardRes.failures.some((f) => f.kind === 'fault' && f.message.includes('never invoked during fault exploration')),
    false,
    JSON.stringify(hardRes.failures),
  );

  const mDupBreaks = model<{ readonly n: number }>({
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
        breaks: ['bounded', 'bounded'],
      },
    },
  });

  const dupRes = check(mDupBreaks);
  assert.equal(dupRes.verdict, 'verified');
  assert.deepEqual(dupRes.faults['overflow']?.broken, ['bounded']);

  const mDupMiss = model<{ readonly n: number }>({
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
      noBreak: {
        swap: { 'counter.inc': (n: number) => n + 1 },
        breaks: ['bounded', 'bounded'],
      },
    },
  });

  const dupMissRes = check(mDupMiss);
  assert.equal(dupMissRes.verdict, 'invalid_model');
  const didNotBreakFailures = dupMissRes.failures.filter(
    (f) => f.kind === 'fault' && f.property === 'bounded' && f.message.includes('did not break'),
  );
  assert.equal(didNotBreakFailures.length, 1);
});

test('check() and replay() resolve dotted subject names including longest-prefix overlap', () => {
  const prodA = uses(counterProd);
  const prodAB = uses(counterProd);
  const mDotted = model<{ readonly a: number; readonly ab: number }>({
    subjects: {
      a: prodA,
      'a.b': prodAB,
    },
    init: [{ a: 0, ab: 0 }],
    actions: {
      stepA: {
        when: (w) => w.a < 1,
        next: (w) => ({ ...w, a: prodA.inc(w.a) }),
      },
      stepAB: {
        when: (w) => w.ab < 1,
        next: (w) => ({ ...w, ab: prodAB.inc(w.ab) }),
      },
    },
    invariants: {
      aBounded: { claim: 'a <= 1', holds: (w) => w.a <= 1 },
      abBounded: { claim: 'ab <= 1', holds: (w) => w.ab <= 1 },
    },
    terminal: (w) => w.a === 1 && w.ab === 1,
    faults: {
      breakA: {
        swap: { 'a.inc': (n: number) => n + 5 },
        breaks: ['aBounded'],
      },
      breakAB: {
        swap: { 'a.b.inc': (n: number) => n + 5 },
        breaks: ['abBounded'],
      },
    },
  });

  const dottedRes = check(mDotted);
  assert.equal(dottedRes.verdict, 'verified', JSON.stringify(dottedRes.failures));
  assert.deepEqual(dottedRes.faults['breakAB']?.broken, ['abBounded']);

  const abViol = dottedRes.faults['breakAB']?.violations['abBounded'];
  assert.ok(abViol !== undefined);
  const abReplay = replay(mDotted, abViol.trace);
  assert.equal(abReplay.status, 'violated');
  assert.deepEqual(abReplay.violated, ['abBounded']);
  assert.deepEqual(abReplay.finalState, { a: 0, ab: 5 });

  const mUnknownDotted = model<{ readonly n: number }>({
    subjects: { 'svc.counter': prodA },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prodA.inc(w.n) }),
      },
    },
    invariants: {
      bounded: { claim: 'n <= 1', holds: (w) => w.n <= 1 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      badTarget: {
        swap: { 'other.counter.inc': (n: number) => n + 5 } as Record<string, (n: number) => number>,
        breaks: ['bounded'],
      },
      trailingDot: {
        swap: { 'svc.counter.': (n: number) => n + 5 } as Record<string, (n: number) => number>,
        breaks: ['bounded'],
      },
    },
  });

  const unknownRes = check(mUnknownDotted);
  assert.equal(unknownRes.verdict, 'invalid_model');
  assert.ok(
    unknownRes.failures.some((f) => f.kind === 'fault' && f.message.includes('references unknown subject "other"')),
    JSON.stringify(unknownRes.failures),
  );
  assert.ok(
    unknownRes.failures.some((f) => f.kind === 'fault' && f.message.includes('must be qualified as "<subject>.<fn>"')),
    JSON.stringify(unknownRes.failures),
  );
});

