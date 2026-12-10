import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { env, execPath } from 'node:process';
import test from 'node:test';
import * as statewalk from '../dist/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist/cli.js');
const DIST_INDEX_URL = new URL('../dist/index.js', import.meta.url).href;

function runCmd(
  bin: string,
  args: readonly string[],
  cwd: string,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  try {
    const out = execFileSync(bin, [...args], {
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

function runCli(args: readonly string[], cwd: string): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  return runCmd(execPath, [CLI_PATH, ...args], cwd);
}

test('Static Workers-safety and hygiene checks on src/index.ts, src/cli.ts, and package.json', () => {
  assert.deepEqual(Object.keys(statewalk).sort(), ['check', 'isModel', 'model', 'replay', 'uses']);

  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
    readonly dependencies?: Record<string, string>;
  };
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.ok((statSync(CLI_PATH).mode & 0o111) !== 0, 'dist/cli.js must be executable');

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
      ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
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
        '    jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    assert.equal(runCli(['--bogus'], dir).status, 2);
    assert.equal(runCli(['check', 'does-not-exist.model.ts'], dir).status, 2);
    assert.equal(runCli(['check'], dir).status, 1);

    const written = runCli(['check', '--write'], dir);
    assert.equal(written.status, 0, written.stderr);
    const initialLockText = readFileSync(lockFile, 'utf8');
    assert.equal(initialLockText.endsWith('\n'), true);
    const lockObj = JSON.parse(initialLockText) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lockObj), ['subjects', 'actions', 'invariants', 'faults']);
    assert.deepEqual(lockObj['subjects'], { counter: ['inc'] });
    assert.deepEqual(lockObj['actions'], ['step']);
    assert.deepEqual(lockObj['invariants'], { bounded: 'n never exceeds 2' });
    assert.deepEqual(lockObj['faults'], { jump: ['bounded'] });
    assert.equal('environment' in lockObj, false);
    assert.equal('steps' in lockObj, false);
    assert.equal('reachable' in lockObj, false);
    assert.equal('hasBound' in lockObj, false);
    assert.equal('hasTerminal' in lockObj, false);
    assert.equal('maxStates' in lockObj, false);
    assert.equal(initialLockText, JSON.stringify(lockObj, null, 2) + '\n');

    assert.equal(runCli(['check'], dir).status, 0);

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
        '  environment: {},',
        '  invariants: {',
        '    bounded: { claim: "n never exceeds 2", holds: (w) => w.n <= 2 },',
        '  },',
        '  steps: {},',
        '  reachable: {},',
        '  bound: (w) => w.n <= 10,',
        '  terminal: (w) => w.n >= 2,',
        '  maxStates: 50,',
        '  faults: {',
        '    jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const knobCheck = runCli(['check'], dir);
    assert.equal(knobCheck.status, 0, knobCheck.stderr);
    assert.equal(readFileSync(lockFile, 'utf8'), initialLockText);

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
        '    bounded: { claim: "n stays at most 2", holds: (w) => w.n <= 2 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const driftRes = runCli(['check'], dir);
    assert.equal(driftRes.status, 1);
    assert.match(driftRes.stderr, /counter\.model\.lock\.json/);
    assert.match(driftRes.stderr, /^- {5}"bounded": "n never exceeds 2"$/m);
    assert.match(driftRes.stderr, /^\+ {5}"bounded": "n stays at most 2"$/m);
    assert.match(driftRes.stderr, /--write/);

    writeFileSync(lockFile, 'not valid json\n', 'utf8');
    const malformedDriftRes = runCli(['check'], dir);
    assert.equal(malformedDriftRes.status, 1);
    assert.match(malformedDriftRes.stderr, /^- not valid json$/m);
    assert.match(malformedDriftRes.stderr, /^\+ \{$/m);

    runCli(['check', '--write'], dir);

    const richModelFile = join(dir, 'rich.model.ts');
    const richLockFile = join(dir, 'rich.model.lock.json');
    writeFileSync(
      richModelFile,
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
        '  environment: {',
        '    reset: {',
        '      when: (w) => w.n === 1,',
        '      next: () => ({ n: 0 }),',
        '    },',
        '  },',
        '  invariants: {',
        '    bounded: { claim: "n never exceeds 2", holds: (w) => w.n <= 2 },',
        '  },',
        '  steps: {',
        '    smallJump: { claim: "n increases by at most 1", holds: (prev, _step, next) => next.n - prev.n <= 1 },',
        '  },',
        '  reachable: {',
        '    done: { claim: "n reaches 2", goal: (w) => w.n === 2 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded", "smallJump", "done"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const richWrite = runCli(['check', richModelFile, '--write'], dir);
    assert.equal(richWrite.status, 0, richWrite.stderr);
    const richLockObj = JSON.parse(readFileSync(richLockFile, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(richLockObj), [
      'subjects',
      'actions',
      'environment',
      'invariants',
      'steps',
      'reachable',
      'faults',
    ]);
    assert.deepEqual(richLockObj['environment'], ['reset']);
    assert.deepEqual(richLockObj['steps'], { smallJump: 'n increases by at most 1' });
    assert.deepEqual(richLockObj['reachable'], { done: 'n reaches 2' });
    rmSync(richModelFile);
    rmSync(richLockFile);

    const orphanLock = join(dir, 'deleted.model.lock.json');
    writeFileSync(orphanLock, '{}\n', 'utf8');
    assert.equal(runCli(['check'], dir).status, 1);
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
        '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["ok"] } },',
        '});',
        'export const m2 = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 1, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { ok: { claim: "n <= 1", holds: (w) => w.n <= 1 } },',
        '  terminal: (w) => w.n === 1,',
        '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["ok"] } },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.equal(runCli(['check', multiModelFile], dir).status, 2);
    rmSync(multiModelFile);

    const brokenFile = join(dir, 'broken.model.ts');
    const brokenLock = join(dir, 'broken.model.lock.json');
    const brokenProd = join(dir, 'broken-prod.ts');
    writeFileSync(brokenProd, ['export function inc(n: number): number {', '  return n + 5;', '}', ''].join('\n'), 'utf8');
    writeFileSync(
      brokenFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./broken-prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 2, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { bounded: { claim: "n never exceeds 2", holds: (w) => w.n <= 2 } },',
        '  terminal: (w) => w.n >= 2,',
        '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] } },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const failedWrite = runCli(['check', brokenFile, '--write'], dir);
    assert.equal(failedWrite.status, 1);
    assert.throws(() => readFileSync(brokenLock, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Real npm pack .tgz end-to-end smoke test: install, import "statewalk", run packed CLI check on multi-export TS model', () => {
  const baseTmp = env['TMPDIR'] ?? resolve(REPO_ROOT, '..');
  const rootTmp = mkdtempSync(join(baseTmp, 'statewalk-pack-'));
  try {
    const packDir = join(rootTmp, 'pack');
    const consumerDir = join(rootTmp, 'consumer');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(consumerDir, { recursive: true });

    const packRes = runCmd('npm', ['pack', '--pack-destination', packDir], REPO_ROOT);
    assert.equal(packRes.status, 0, packRes.stderr);
    const tgzName = readdirSync(packDir).find((f) => f.endsWith('.tgz'));
    assert.ok(tgzName !== undefined, 'npm pack did not emit a .tgz archive');
    const tgzPath = join(packDir, tgzName);

    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'statewalk-consumer', private: true, type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    const installRes = runCmd('npm', ['install', '--no-audit', '--no-fund', tgzPath], consumerDir);
    assert.equal(installRes.status, 0, installRes.stderr);

    const prodFile = join(consumerDir, 'prod.ts');
    const modelFile = join(consumerDir, 'multi-export.model.ts');
    writeFileSync(
      prodFile,
      ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
      'utf8',
    );

    const modelSource = (extraLine: string, claim = 'n never exceeds LIMIT'): string =>
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod";',
        'export const LIMIT = 2;',
        'export const duckFakeModel = { spec: { subjects: {}, init: [], actions: {}, invariants: {}, faults: {} } };',
        'const prod = uses(prodMod);',
        'export const counterModel = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < LIMIT,',
        '      next: (w) => ({ n: prod.inc(w.n) }),',
        '    },',
        '  },',
        extraLine,
        '  invariants: {',
        `    bounded: { claim: ${JSON.stringify(claim)}, holds: (w) => w.n <= LIMIT },`,
        '  },',
        '  terminal: (w) => w.n === LIMIT,',
        '  faults: {',
        '    jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n');

    writeFileSync(modelFile, modelSource(''), 'utf8');

    const importSmoke = runCmd(
      execPath,
      ['--input-type=module', '-e', 'import { check, isModel, model, replay, uses } from "statewalk"; if (![check, isModel, model, replay, uses].every((f) => typeof f === "function")) process.exit(1);'],
      consumerDir,
    );
    assert.equal(importSmoke.status, 0, importSmoke.stderr);

    const binPath = join(consumerDir, 'node_modules', '.bin', 'statewalk');
    const writeRes = runCmd(binPath, ['check', '--write'], consumerDir);
    assert.equal(writeRes.status, 0, writeRes.stderr);

    const checkRes = runCmd(binPath, ['check'], consumerDir);
    assert.equal(checkRes.status, 0, checkRes.stderr);

    const subPkgDir = join(consumerDir, 'packages', 'sub');
    mkdirSync(subPkgDir, { recursive: true });
    writeFileSync(
      join(subPkgDir, 'package.json'),
      JSON.stringify({ name: 'sub-pkg', private: true, type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    const subInstall = runCmd('npm', ['install', '--no-audit', '--no-fund', tgzPath], subPkgDir);
    assert.equal(subInstall.status, 0, subInstall.stderr);
    writeFileSync(join(subPkgDir, 'prod.ts'), ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'), 'utf8');
    writeFileSync(join(subPkgDir, 'sub.model.ts'), modelSource(''), 'utf8');
    const monorepoWrite = runCmd(binPath, ['check', '--write'], consumerDir);
    assert.equal(monorepoWrite.status, 0, monorepoWrite.stderr);
    const monorepoCheck = runCmd(binPath, ['check'], consumerDir);
    assert.equal(monorepoCheck.status, 0, monorepoCheck.stderr);

    writeFileSync(modelFile, modelSource('  bound: (w) => w.n <= 10,\n  maxStates: 50,'), 'utf8');
    const knobCheckRes = runCmd(binPath, ['check'], consumerDir);
    assert.equal(knobCheckRes.status, 0, knobCheckRes.stderr);

    writeFileSync(modelFile, modelSource('  bound: (w) => w.n <= 10,\n  maxStates: 50,', 'n stays within LIMIT'), 'utf8');
    const staleLockRes = runCmd(binPath, ['check'], consumerDir);
    assert.equal(staleLockRes.status, 1);
    assert.match(staleLockRes.stderr, /^- {5}"bounded": "n never exceeds LIMIT"$/m);
    assert.match(staleLockRes.stderr, /^\+ {5}"bounded": "n stays within LIMIT"$/m);
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
