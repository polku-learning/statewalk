import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { env, execPath } from 'node:process';
import test from 'node:test';
import * as statewalk from '../dist/index.js';
import * as counterProd from './fixtures/counter-prod.ts';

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

test('Runtime globalThis immutability: check() and replay() never patch Date, Math.random, performance.now, or crypto even with frozen globalThis.Date', () => {
  const origDate = globalThis.Date;
  const origDateNow = Date.now;
  const origMathRandom = Math.random;
  const origPerfNow = performance.now;
  const origRandomUUID = crypto.randomUUID;
  const origGetRandomValues = crypto.getRandomValues;

  let sawAllIdentical = 0;
  const assertGlobalsUnchanged = (): void => {
    assert.equal(globalThis.Date, origDate, 'globalThis.Date was mutated');
    assert.equal(Date.now, origDateNow, 'Date.now was mutated');
    assert.equal(Math.random, origMathRandom, 'Math.random was mutated');
    assert.equal(performance.now, origPerfNow, 'performance.now was mutated');
    assert.equal(crypto.randomUUID, origRandomUUID, 'crypto.randomUUID was mutated');
    assert.equal(crypto.getRandomValues, origGetRandomValues, 'crypto.getRandomValues was mutated');
    sawAllIdentical += 1;
  };

  const prod = statewalk.uses(counterProd);
  const m = statewalk.model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => {
          assertGlobalsUnchanged();
          return w.n < 2;
        },
        next: (w) => {
          assertGlobalsUnchanged();
          return { n: prod.inc(w.n) };
        },
      },
    },
    invariants: {
      bounded: {
        claim: 'n <= 2',
        holds: (w) => {
          assertGlobalsUnchanged();
          return w.n <= 2;
        },
      },
    },
    terminal: (w) => {
      assertGlobalsUnchanged();
      return w.n === 2;
    },
    faults: {
      jump: { swap: { 'counter.inc': (n: number) => n + 5 }, breaks: ['bounded'] },
    },
  });

  const checked = statewalk.check(m);
  assert.equal(checked.verdict, 'holds', JSON.stringify(checked.failures, null, 2));
  assert.ok(sawAllIdentical > 0);

  const countBeforeReplay = sawAllIdentical;
  const faultViol = checked.faults['jump']?.violations['bounded'];
  assert.ok(faultViol !== undefined);
  const replayed = statewalk.replay(m, faultViol.trace);
  assert.equal(replayed.status, 'violated');
  assert.ok(sawAllIdentical > countBeforeReplay);

  const frozenScript = [
    `import assert from 'node:assert/strict';`,
    `import { check, model, replay, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
    `import * as counterProd from ${JSON.stringify(new URL('./fixtures/counter-prod.ts', import.meta.url).href)};`,
    `const origDate = globalThis.Date;`,
    `const origDateNow = Date.now;`,
    `const origMathRandom = Math.random;`,
    `const origPerfNow = performance.now;`,
    `const origRandomUUID = crypto.randomUUID;`,
    `const origGetRandomValues = crypto.getRandomValues;`,
    `Object.defineProperty(globalThis, 'Date', { value: origDate, writable: false, configurable: false });`,
    `const assertUnchanged = () => {`,
    `  assert.equal(globalThis.Date, origDate);`,
    `  assert.equal(Date.now, origDateNow);`,
    `  assert.equal(Math.random, origMathRandom);`,
    `  assert.equal(performance.now, origPerfNow);`,
    `  assert.equal(crypto.randomUUID, origRandomUUID);`,
    `  assert.equal(crypto.getRandomValues, origGetRandomValues);`,
    `};`,
    `const prod = uses(counterProd);`,
    `const m = model({`,
    `  subjects: { counter: prod },`,
    `  init: [{ n: 0 }],`,
    `  actions: { step: { when: (w) => { assertUnchanged(); return w.n < 2; }, next: (w) => { assertUnchanged(); return { n: prod.inc(w.n) }; } } },`,
    `  invariants: { bounded: { claim: 'n <= 2', holds: (w) => { assertUnchanged(); return w.n <= 2; } } },`,
    `  terminal: (w) => { assertUnchanged(); return w.n === 2; },`,
    `  faults: { jump: { swap: { 'counter.inc': (n) => n + 5 }, breaks: ['bounded'] } },`,
    `});`,
    `const res = check(m);`,
    `assert.equal(res.verdict, 'holds');`,
    `const rep = replay(m, res.faults.jump.violations.bounded.trace);`,
    `assert.equal(rep.status, 'violated');`,
  ].join('\n');

  const frozenRun = runCmd(execPath, ['--input-type=module', '-e', frozenScript], REPO_ROOT);
  assert.equal(frozenRun.status, 0, frozenRun.stderr);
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
    assert.match(written.stdout, /PASS counter\.model\.ts \(holds; wrote counter\.model\.lock\.json\)/);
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

    const checked = runCli(['check'], dir);
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /PASS counter\.model\.ts \(holds\)/);

    const boundedFile = join(dir, 'bounded.model.ts');
    const boundedLock = join(dir, 'bounded.model.lock.json');
    writeFileSync(
      boundedFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      next: (w) => ({ n: prod.inc(w.n) }),',
        '    },',
        '  },',
        '  bound: (w) => w.n <= 2,',
        '  invariants: {',
        '    nonNeg: { claim: "n >= 0", holds: (w) => w.n >= 0 },',
        '  },',
        '  faults: {',
        '    neg: { swap: { "counter.inc": () => -1 }, breaks: ["nonNeg"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const boundedWrite = runCli(['check', boundedFile, '--write'], dir);
    assert.equal(boundedWrite.status, 0, boundedWrite.stderr);
    assert.match(boundedWrite.stdout, /PASS bounded\.model\.ts \(holds_within_bound, 1 states truncated by bound; wrote bounded\.model\.lock\.json\)/);
    const boundedCheck = runCli(['check', boundedFile], dir);
    assert.equal(boundedCheck.status, 0, boundedCheck.stderr);
    assert.match(boundedCheck.stdout, /PASS bounded\.model\.ts \(holds_within_bound, 1 states truncated by bound\)/);
    rmSync(boundedFile);
    rmSync(boundedLock);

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
