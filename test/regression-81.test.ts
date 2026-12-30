import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';

const DIST_INDEX = resolve(import.meta.dirname, '..', 'dist', 'index.js');
const ORACLE_SUBJECTS = resolve(import.meta.dirname, 'fixtures', 'oracle-subjects.ts');

type MemSample = {
  readonly verdict: string;
  readonly states: number;
  readonly goalCallsDuringFault: number;
  readonly baseHeap: number;
  readonly baseSamples: readonly number[];
  readonly faultSamples: readonly number[];
};

function measure(config: { readonly states: number }): MemSample {
  const tmpDir = mkdtempSync(join(tmpdir(), 'statewalk-regression-81-'));
  try {
    const subjectPath = join(tmpDir, 'subject.ts');
    writeFileSync(subjectPath, 'export function inc(n: number): number { return n + 1; }\n', 'utf8');

    const script = [
      `import { check, model, uses } from ${JSON.stringify(DIST_INDEX)};`,
      `import * as oracleSub from ${JSON.stringify(ORACLE_SUBJECTS)};`,
      'const sub = uses(oracleSub);',
      'let faultActive = false;',
      'let goalCallsDuringFault = 0;',
      'const baseSamples = [];',
      'const faultSamples = [];',
      'globalThis.gc();',
      'globalThis.gc();',
      'const baseHeap = process.memoryUsage().heapUsed;',
      'const N = ' + config.states + ';',
      'const m = model({',
      '  subjects: { sub },',
      '  init: [{ n: 0, payload: "x".repeat(256) }],',
      '  maxStates: N + 10,',
      '  actions: {',
      '    advance: {',
      '      when: (w) => w.n < N - 1,',
      '      next: (w) => ({ n: sub.inc(w.n), payload: "p" + w.n + "x".repeat(64) }),',
      '    },',
      '    reset: {',
      '      when: (w) => w.n > 0,',
      '      next: () => ({ n: sub.inc(-1), payload: "r" + "x".repeat(64) }),',
      '    },',
      '  },',
      '  invariants: {',
      '    safe: {',
      '      claim: "n <= N - 2",',
      '      holds: (w) => {',
      '        if (w.n === Math.floor(N / 2)) {',
      '          globalThis.gc();',
      '          globalThis.gc();',
      '          const live = process.memoryUsage().heapUsed;',
      '          if (faultActive) {',
      '            faultSamples.push(live);',
      '          } else {',
      '            baseSamples.push(live);',
      '          }',
      '        }',
      '        if (faultActive) return w.n <= N - 2;',
      '        return true;',
      '      },',
      '    },',
      '  },',
      '  reachable: {',
      '    goal: { claim: "can reach 0", goal: (w) => { if (faultActive) goalCallsDuringFault += 1; return w.n === 0; } },',
      '  },',
      '  faults: {',
      '    breakSafeLater: { swap: { "sub.inc": (n) => { faultActive = true; return n === 0 ? 1 : (n >= N - 2 ? n + 5 : n + 1); } }, breaks: ["safe"] },',
      '    breakGoal: { swap: { "sub.inc": () => { faultActive = false; return 1; } }, breaks: ["goal"] },',
      '  },',
      '});',
      'const result = check(m);',
      'process.stdout.write(JSON.stringify({',
      '  verdict: result.verdict,',
      '  states: result.states,',
      '  goalCallsDuringFault,',
      '  baseHeap,',
      '  baseSamples,',
      '  faultSamples,',
      '}));',
    ].join('\n');

    const raw = execFileSync(execPath, ['--expose-gc', '--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    return JSON.parse(raw) as MemSample;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('issue 81 early stop keeps goal calls at zero and measures retained memory', (t) => {
  const states = 2000;
  const sample = measure({ states });
  assert.equal(sample.verdict, 'verified');
  assert.equal(sample.goalCallsDuringFault, 0);
  assert.equal(sample.states, states + 1);
  assert.ok(Number.isFinite(sample.baseHeap) && sample.baseHeap > 0);
  for (const [phase, samples] of Object.entries({ base: sample.baseSamples, fault: sample.faultSamples })) {
    assert.ok(samples.length > 0, phase + ' heap samples missing');
    assert.ok(samples.every((heap) => Number.isFinite(heap) && heap > 0), phase + ' heap samples invalid');
    t.diagnostic(phase + ' observed heap peak delta: ' + (Math.max(...samples) - sample.baseHeap) + ' bytes (' + samples.length + ' samples)');
  }
});
