import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import * as oracleSub from './fixtures/oracle-subjects.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist', 'cli.js');
const DIST_INDEX_URL = new URL('../dist/index.js', import.meta.url).href;

function makeModel(goalFn: (s: number) => boolean, faults: Record<string, { swap: Record<string, (n: number) => number>; breaks: string[] }>) {
  const sub = uses(oracleSub);
  return model<{ readonly s: number }>({
    subjects: { sub },
    init: [{ s: 0 }],
    actions: {
      step: {
        next: (w) => ({ s: sub.inc(w.s) }),
      },
    },
    bound: (w) => w.s <= 3,
    invariants: {
      nonNeg: { claim: 's >= 0', holds: (w) => w.s >= 0 },
    },
    reachable: {
      goal: { claim: 'can reach goal', goal: (w) => goalFn(w.s) },
    },
    faults,
  });
}

const modelA = makeModel(
  (s) => s >= 0,
  {
    overflow: {
      swap: { 'sub.inc': () => -1 },
      breaks: ['nonNeg', 'goal'],
    },
  },
);

const modelB = makeModel(
  (s) => s === 0,
  {
    overflow: {
      swap: { 'sub.inc': () => -1 },
      breaks: ['nonNeg'],
    },
    stuck: {
      swap: { 'sub.inc': () => 1 },
      breaks: ['goal'],
    },
  },
);

test('issue 82 model A has no unknown reachables under bound truncation', () => {
  const result = check(modelA);
  assert.equal(result.verdict, 'verified_within_bound');
  assert.ok(result.truncatedByBound > 0);
  assert.deepEqual(result.unknownReachables, []);
});

test('issue 82 model B exposes unknown reachable under bound truncation', () => {
  const result = check(modelB);
  assert.equal(result.verdict, 'verified_within_bound');
  assert.ok(result.truncatedByBound > 0);
  assert.deepEqual(result.unknownReachables, ['goal']);
});

test('issue 82 replay distinguishes A and B unknown reachables', () => {
  const trace = { init: { s: 0 }, steps: [{ action: 'step', kind: 'action' }, { action: 'step', kind: 'action' }] } as const;
  const replayA = replay(modelA, trace);
  const replayB = replay(modelB, trace);
  assert.equal(replayA.status, 'ok');
  assert.equal(replayB.status, 'ok');
  assert.deepEqual(replayA.unknownReachables, []);
  assert.deepEqual(replayB.unknownReachables, ['goal']);
});

test('issue 82 CLI lock output distinguishes A and B unknown reachables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-regression-82-'));
  try {
    const prodFile = join(dir, 'prod.ts');
    writeFileSync(prodFile, ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'), 'utf8');

    const modelSourceA = [
      `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
      'import * as prodMod from "./prod";',
      'const prod = uses(prodMod);',
      'export default model({',
      '  subjects: { counter: prod },',
      '  init: [{ s: 0 }],',
      '  actions: { step: { next: (w) => ({ s: prod.inc(w.s) }) } },',
      '  bound: (w) => w.s <= 3,',
      '  invariants: { nonNeg: { claim: "s >= 0", holds: (w) => w.s >= 0 } },',
      '  reachable: { goal: { claim: "can reach goal", goal: (w) => w.s >= 0 } },',
      '  faults: { overflow: { swap: { "counter.inc": () => -1 }, breaks: ["nonNeg", "goal"] } },',
      '});',
      '',
    ].join('\n');

    const modelSourceB = [
      `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
      'import * as prodMod from "./prod";',
      'const prod = uses(prodMod);',
      'export default model({',
      '  subjects: { counter: prod },',
      '  init: [{ s: 0 }],',
      '  actions: { step: { next: (w) => ({ s: prod.inc(w.s) }) } },',
      '  bound: (w) => w.s <= 3,',
      '  invariants: { nonNeg: { claim: "s >= 0", holds: (w) => w.s >= 0 } },',
      '  reachable: { goal: { claim: "can reach goal", goal: (w) => w.s === 0 } },',
      '  faults: {',
      '    overflow: { swap: { "counter.inc": () => -1 }, breaks: ["nonNeg"] },',
      '    stuck: { swap: { "counter.inc": () => 1 }, breaks: ["goal"] },',
      '  },',
      '});',
      '',
    ].join('\n');

    writeFileSync(join(dir, 'a.model.ts'), modelSourceA, 'utf8');
    writeFileSync(join(dir, 'b.model.ts'), modelSourceB, 'utf8');

    const writeResult = execFileSync(execPath, [CLI_PATH, 'check', '--write'], { cwd: dir, encoding: 'utf8' });
    assert.equal(typeof writeResult, 'string');

    const lockA = JSON.parse(readFileSync(join(dir, 'a.model.lock.json'), 'utf8')) as { readonly unknownReachables?: readonly string[] };
    const lockB = JSON.parse(readFileSync(join(dir, 'b.model.lock.json'), 'utf8')) as { readonly unknownReachables?: readonly string[] };
    assert.deepEqual(lockA.unknownReachables ?? [], []);
    assert.deepEqual(lockB.unknownReachables ?? [], ['goal']);

    const checkResult = execFileSync(execPath, [CLI_PATH, 'check'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(typeof checkResult, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
