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
  readonly basePeakDelta: number;
  readonly faultPeakDelta: number;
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
      'let basePeak = 0;',
      'let faultPeak = 0;',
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
      '            if (live > faultPeak) faultPeak = live;',
      '          } else {',
      '            if (live > basePeak) basePeak = live;',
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
      '  basePeakDelta: Math.max(0, basePeak - baseHeap),',
      '  faultPeakDelta: Math.max(0, faultPeak - baseHeap),',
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

test('issue 81 early stop keeps goal calls at zero and measures retained memory', () => {
  const sample = measure({ states: 2000 });
  assert.equal(sample.verdict, 'verified');
  assert.equal(sample.goalCallsDuringFault, 0);
  assert.ok(sample.states > 0);
  assert.ok(sample.basePeakDelta >= 0);
  assert.ok(sample.faultPeakDelta >= 0);
  assert.ok(sample.faultPeakDelta >= sample.basePeakDelta);
});
