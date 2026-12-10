import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

test('Static Workers-safety, packaging, and hygiene checks on src/index.ts, src/cli.ts, and package.json', () => {
  assert.deepEqual(Object.keys(statewalk).sort(), ['check', 'model', 'replay', 'uses']);

  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
    readonly dependencies?: Record<string, string>;
    readonly engines?: { readonly node?: string };
    readonly sideEffects?: boolean;
    readonly scripts?: { readonly prepublishOnly?: string; readonly test?: string };
  };
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.equal(pkg.engines?.node, '>=22.18.0');
  assert.equal(pkg.sideEffects, false);
  assert.equal(pkg.scripts?.prepublishOnly, 'npm run build && npm test');
  assert.ok((statSync(CLI_PATH).mode & 0o111) !== 0, 'dist/cli.js must be executable');

  const srcIndex = readFileSync(resolve(REPO_ROOT, 'src/index.ts'), 'utf8');
  const distIndex = readFileSync(resolve(REPO_ROOT, 'dist/index.js'), 'utf8');
  const srcCli = readFileSync(resolve(REPO_ROOT, 'src/cli.ts'), 'utf8');

  assert.equal(/from\s+['"]node:/.test(srcIndex), false);
  assert.equal(/import\s*\(\s*['"]node:/.test(srcIndex), false);
  assert.equal(/from\s+['"]node:/.test(distIndex), false);

  const lineCommentRe = /(^|[^:])\/\//m;
  assert.equal(lineCommentRe.test('const url = "https://example.com/a";'), false);
  assert.equal(lineCommentRe.test('const x = 1; // comment'), true);

  for (const [name, content] of [
    ['src/index.ts', srcIndex],
    ['src/cli.ts', srcCli],
  ] as const) {
    assert.equal(/\bas\s+any\b/.test(content), false, `${name} contains "as any"`);
    assert.equal(lineCommentRe.test(content), false, `${name} contains "//" comment`);
    assert.equal(/\/\*/.test(content), false, `${name} contains "/*" comment`);
  }
});

test('CLI statewalk check & --write end-to-end with extensionless TS imports, lock summary, orphan lockfiles, multi-model rejection, and exit codes', () => {
  const baseTmp = env['TMPDIR'] ?? resolve(REPO_ROOT, '..');
  const dir = mkdtempSync(join(baseTmp, 'statewalk-cli-'));
  try {
    const prodFile = join(dir, 'prod.ts');
    const modelFile = join(dir, 'counter.model.ts');
    const lockFile = join(dir, 'counter.model.lock.json');

    writeFileSync(
      prodFile,
      [
        'export function inc(n: number): number {',
        '  return n + 1;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      modelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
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

    const badUsage = runCli(['--bogus'], dir);
    assert.equal(badUsage.status, 2);

    const missingFile = runCli(['check', 'does-not-exist.model.ts'], dir);
    assert.equal(missingFile.status, 2);

    const missingLock = runCli(['check'], dir);
    assert.equal(missingLock.status, 1);
    assert.match(missingLock.stderr, /missing lockfile/i);

    const written = runCli(['check', '--write'], dir);
    assert.equal(written.status, 0, written.stderr);
    const lockText = readFileSync(lockFile, 'utf8');
    const lockObj = JSON.parse(lockText) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lockObj), [
      'subjects',
      'actions',
      'environment',
      'invariants',
      'steps',
      'reachable',
      'faults',
      'hasBound',
      'hasTerminal',
      'maxStates',
    ]);
    assert.deepEqual(lockObj['subjects'], { counter: ['inc'] });
    assert.deepEqual(lockObj['actions'], ['step']);
    assert.deepEqual(lockObj['faults'], { jump: ['bounded'] });
    assert.equal(lockObj['hasBound'], false);
    assert.equal(lockObj['hasTerminal'], true);
    assert.equal(lockObj['maxStates'], 100_000);
    assert.equal('states' in lockObj, false);
    assert.equal('edges' in lockObj, false);

    const verified = runCli(['check'], dir);
    assert.equal(verified.status, 0, verified.stderr);

    writeFileSync(lockFile, '{}\n', 'utf8');
    const stale = runCli(['check'], dir);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /out of date/i);

    runCli(['check', '--write'], dir);

    const orphanLock = join(dir, 'deleted.model.lock.json');
    writeFileSync(orphanLock, '{}\n', 'utf8');
    const orphanRes = runCli(['check'], dir);
    assert.equal(orphanRes.status, 1);
    assert.match(orphanRes.stderr, /orphan lockfile/i);
    rmSync(orphanLock);

    const multiModelFile = join(dir, 'multi.model.ts');
    writeFileSync(
      multiModelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export const m1 = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 1, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { ok: { claim: "n <= 1", holds: (w) => w.n <= 1 } },',
        '  terminal: (w) => w.n === 1,',
        '  faults: { jump: { swap: { inc: (n: number) => n + 5 }, breaks: ["ok"] } },',
        '});',
        'export const m2 = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 1, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { ok: { claim: "n <= 1", holds: (w) => w.n <= 1 } },',
        '  terminal: (w) => w.n === 1,',
        '  faults: { jump: { swap: { inc: (n: number) => n + 5 }, breaks: ["ok"] } },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const multiRes = runCli(['check', multiModelFile], dir);
    assert.equal(multiRes.status, 2);
    assert.match(multiRes.stderr, /exports 2 models/i);
    rmSync(multiModelFile);

    const brokenFile = join(dir, 'broken.model.ts');
    const brokenLock = join(dir, 'broken.model.lock.json');
    const brokenProd = join(dir, 'broken-prod.ts');
    writeFileSync(
      brokenProd,
      [
        'export function inc(n: number): number {',
        '  return n + 5;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      brokenFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./broken-prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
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
    assert.equal(failedWrite.status, 1);
    assert.match(failedWrite.stderr, /trace JSON:/);
    assert.throws(() => readFileSync(brokenLock, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
