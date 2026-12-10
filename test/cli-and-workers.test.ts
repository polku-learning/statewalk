import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { env, execPath } from 'node:process';
import test from 'node:test';
import * as statewalk from '../dist/index.js';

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

test('Static Workers-safety and hygiene checks on src/index.ts and dist/index.js', () => {
  assert.deepEqual(Object.keys(statewalk).sort(), ['check', 'model', 'replay', 'uses']);

  const srcIndex = readFileSync(resolve(REPO_ROOT, 'src/index.ts'), 'utf8');
  const distIndex = readFileSync(resolve(REPO_ROOT, 'dist/index.js'), 'utf8');
  const srcCli = readFileSync(resolve(REPO_ROOT, 'src/cli.ts'), 'utf8');

  assert.equal(/from\s+['"]node:/.test(srcIndex), false);
  assert.equal(/import\s*\(\s*['"]node:/.test(srcIndex), false);
  assert.equal(/from\s+['"]node:/.test(distIndex), false);

  for (const [name, content] of [
    ['src/index.ts', srcIndex],
    ['src/cli.ts', srcCli],
  ] as const) {
    assert.equal(/\bas\s+any\b/.test(content), false, `${name} contains "as any"`);
    assert.equal(/\/\//.test(content), false, `${name} contains "//" comment`);
    assert.equal(/\/\*/.test(content), false, `${name} contains "/*" comment`);
  }
});

test('CLI statewalk check & --write end-to-end with auto-discovery, lock validation, and counterexample output', () => {
  const baseTmp = env['TMPDIR'] ?? resolve(REPO_ROOT, '..');
  const dir = mkdtempSync(join(baseTmp, 'statewalk-cli-'));
  try {
    const modelFile = join(dir, 'counter.model.ts');
    const lockFile = join(dir, 'counter.model.lock.json');

    writeFileSync(
      modelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'const prod = uses({',
        '  inc(n: number): number {',
        '    return n + 1;',
        '  },',
        '});',
        'export default model({',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < 2,',
        '      next: (w) => ({ n: prod.inc(w.n) }),',
        '    },',
        '  },',
        '  invariants: {',
        '    bounded: { claim: "n never exceeds 2", holds: (w) => w.n <= 2 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    jump: { swap: { inc: (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const missingLock = runCli(['check'], dir);
    assert.notEqual(missingLock.status, 0);
    assert.match(missingLock.stderr, /missing lockfile/i);

    const written = runCli(['check', '--write'], dir);
    assert.equal(written.status, 0, written.stderr);
    const lockText = readFileSync(lockFile, 'utf8');
    const lockObj = JSON.parse(lockText) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lockObj), ['actions', 'environment', 'invariants', 'steps', 'reachable', 'faults']);
    assert.deepEqual(lockObj['actions'], ['step']);
    assert.deepEqual(lockObj['faults'], { jump: ['bounded'] });
    assert.equal('states' in lockObj, false);
    assert.equal('edges' in lockObj, false);

    const verified = runCli(['check'], dir);
    assert.equal(verified.status, 0, verified.stderr);

    writeFileSync(lockFile, '{}\n', 'utf8');
    const stale = runCli(['check'], dir);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /out of date/i);

    const brokenFile = join(dir, 'broken.model.ts');
    const brokenLock = join(dir, 'broken.model.lock.json');
    writeFileSync(
      brokenFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'const prod = uses({',
        '  inc(n: number): number {',
        '    return n + 5;',
        '  },',
        '});',
        'export default model({',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < 2,',
        '      next: (w) => ({ n: prod.inc(w.n) }),',
        '    },',
        '  },',
        '  invariants: {',
        '    bounded: { claim: "n never exceeds 2", holds: (w) => w.n <= 2 },',
        '  },',
        '  terminal: (w) => w.n >= 2,',
        '  faults: {',
        '    jump: { swap: { inc: (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const failedWrite = runCli(['check', brokenFile, '--write'], dir);
    assert.notEqual(failedWrite.status, 0);
    assert.match(failedWrite.stderr, /trace JSON:/);
    assert.throws(() => readFileSync(brokenLock, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
