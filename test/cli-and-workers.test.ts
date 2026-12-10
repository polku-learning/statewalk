import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import * as statewalk from '../dist/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist/cli.js');
const TSC_PATH = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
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
    readonly repository?: { readonly type?: string; readonly url?: string };
  };
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.repository, {
    type: 'git',
    url: 'git+https://github.com/polku-learning/statewalk.git',
  });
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
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-cli-'));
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
    const lockObj = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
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

    assert.equal(runCli(['check'], dir).status, 0);

    writeFileSync(lockFile, '{}\n', 'utf8');
    assert.equal(runCli(['check'], dir).status, 1);

    runCli(['check', '--write'], dir);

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

test('Real npm pack .tgz end-to-end smoke test: clean build, allowlist, repository metadata, strict tsc consumer, and packed CLI', () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'statewalk-pack-'));
  try {
    const buildDir = join(rootTmp, 'build-check');
    const packDir = join(rootTmp, 'pack');
    const consumerDir = join(rootTmp, 'consumer');
    mkdirSync(join(buildDir, 'dist'), { recursive: true });
    mkdirSync(packDir, { recursive: true });
    mkdirSync(consumerDir, { recursive: true });

    cpSync(resolve(REPO_ROOT, 'package.json'), join(buildDir, 'package.json'));
    cpSync(resolve(REPO_ROOT, 'tsconfig.json'), join(buildDir, 'tsconfig.json'));
    cpSync(resolve(REPO_ROOT, 'src'), join(buildDir, 'src'), { recursive: true });
    symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(buildDir, 'node_modules'), 'dir');
    const staleFile = join(buildDir, 'dist', 'stale-artifact.js');
    writeFileSync(staleFile, 'export const stale = true;\n', 'utf8');

    const cleanBuildRes = runCmd('npm', ['run', 'build'], buildDir);
    assert.equal(cleanBuildRes.status, 0, cleanBuildRes.stderr);
    assert.equal(existsSync(staleFile), false, 'npm run build must remove stale files in dist');
    assert.ok((statSync(join(buildDir, 'dist', 'cli.js')).mode & 0o111) !== 0, 'built dist/cli.js must be executable');

    const packRes = runCmd('npm', ['pack', '--json', '--pack-destination', packDir], REPO_ROOT);
    assert.equal(packRes.status, 0, packRes.stderr);
    const packed = JSON.parse(packRes.stdout) as readonly {
      readonly filename: string;
      readonly files: readonly { readonly path: string }[];
    }[];
    const packEntry = packed[0];
    assert.ok(packEntry !== undefined, 'npm pack --json returned an empty array');
    assert.deepEqual(
      packEntry.files.map((f) => f.path).sort(),
      ['LICENSE', 'README.md', 'dist/cli.js', 'dist/index.d.ts', 'dist/index.js', 'package.json'],
    );
    const tgzPath = join(packDir, packEntry.filename);

    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'statewalk-consumer', private: true, type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    const installRes = runCmd('npm', ['install', '--no-audit', '--no-fund', tgzPath], consumerDir);
    assert.equal(installRes.status, 0, installRes.stderr);

    const installedPkg = JSON.parse(
      readFileSync(join(consumerDir, 'node_modules', 'statewalk', 'package.json'), 'utf8'),
    ) as {
      readonly repository?: { readonly type?: string; readonly url?: string };
    };
    assert.equal(installedPkg.repository?.url, 'git+https://github.com/polku-learning/statewalk.git');

    const typecheckFile = join(consumerDir, 'typecheck-consumer.ts');
    writeFileSync(
      typecheckFile,
      [
        'import { check, model, replay, uses } from "statewalk";',
        'const prod = uses({ inc: (n: number): number => n + 1 });',
        'const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < 2,',
        '      next: (w) => ({ n: prod.inc(w.n) }),',
        '    },',
        '  },',
        '  invariants: {',
        '    bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        'const result = check(m);',
        'const replayed = replay(m, { init: { n: 0 }, steps: [{ action: "step", kind: "action" }] });',
        'export const summary = { verdict: result.verdict, replayStatus: replayed.status };',
        '',
      ].join('\n'),
      'utf8',
    );
    const tscRes = runCmd(
      execPath,
      [
        TSC_PATH,
        '--noEmit',
        '--strict',
        '--noUncheckedIndexedAccess',
        '--exactOptionalPropertyTypes',
        '--skipLibCheck',
        'false',
        '--module',
        'NodeNext',
        '--moduleResolution',
        'NodeNext',
        '--target',
        'ES2024',
        typecheckFile,
      ],
      consumerDir,
    );
    assert.equal(tscRes.status, 0, `${tscRes.stdout}\n${tscRes.stderr}`);

    const prodFile = join(consumerDir, 'prod.ts');
    const modelFile = join(consumerDir, 'multi-export.model.ts');
    writeFileSync(
      prodFile,
      ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
      'utf8',
    );

    const modelSource = (extraLine: string): string =>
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
        '    bounded: { claim: "n never exceeds LIMIT", holds: (w) => w.n <= LIMIT },',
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

    writeFileSync(modelFile, modelSource('  bound: (w) => w.n <= LIMIT,'), 'utf8');
    const staleLockRes = runCmd(binPath, ['check'], consumerDir);
    assert.equal(staleLockRes.status, 1);
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
