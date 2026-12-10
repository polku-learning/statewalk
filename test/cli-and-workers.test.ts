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

function stripYamlComment(line: string): string {
  return line.replace(/\s+#.*$/, '').trimEnd();
}

function lineIndent(line: string): number {
  const match = /^(\s*)/.exec(line);
  return match?.[1]?.length ?? 0;
}

function findWorkflowPolicyViolations(content: string): readonly string[] {
  const rawLines = content.split(/\r?\n/);
  const lines: string[] = [];
  let blockScalarIndent: number | undefined;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    const indent = lineIndent(rawLine);
    if (blockScalarIndent !== undefined) {
      if (trimmed === '' || indent > blockScalarIndent) {
        lines.push('');
        continue;
      }
      blockScalarIndent = undefined;
    }
    if (trimmed === '' || trimmed.startsWith('#')) {
      lines.push('');
      continue;
    }
    const clean = stripYamlComment(rawLine);
    lines.push(clean);
    if (/:\s*[|>][-+]?\s*$/.test(clean)) {
      blockScalarIndent = indent;
    }
  }

  const violations: string[] = [];
  let hasTopLevelPermissions = false;
  let hasTopLevelContentsRead = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line === '') continue;

    const permMatch = /^(\s*)permissions:\s*(.*)$/.exec(line);
    if (permMatch !== null) {
      const permIndent = permMatch[1]?.length ?? 0;
      const inlineValue = (permMatch[2] ?? '').trim();
      const isTopLevel = permIndent === 0;
      if (isTopLevel) {
        hasTopLevelPermissions = true;
      }
      if (inlineValue !== '') {
        if (/\bwrite\b|\bwrite-all\b/.test(inlineValue)) {
          violations.push(`line ${i + 1}: permissions must not grant write scope (${inlineValue})`);
        }
        continue;
      }
      for (let j = i + 1; j < lines.length; j++) {
        const sub = lines[j];
        if (sub === undefined || sub === '') continue;
        if (lineIndent(sub) <= permIndent) break;
        const entry = sub.trim();
        if (isTopLevel && /^contents:\s*read$/.test(entry)) {
          hasTopLevelContentsRead = true;
        }
        if (/:\s*write$/.test(entry)) {
          violations.push(`line ${j + 1}: permissions must not grant write scope (${entry})`);
        }
      }
      continue;
    }

    const usesMatch = /^(\s*)(-\s+)?uses:\s*(.+)$/.exec(line);
    if (usesMatch === null) continue;

    const rawTarget = (usesMatch[3] ?? '').trim();
    const target = rawTarget.replace(/^['"]|['"]$/g, '');
    if (!/^[^@\s]+@[0-9a-f]{40}$/.test(target)) {
      violations.push(`line ${i + 1}: uses target must be pinned to a 40-char lowercase hex SHA (${target})`);
    }

    if (!target.startsWith('actions/checkout@')) continue;

    const hasLeadingDash = usesMatch[2] !== undefined;
    let stepStart = i;
    let dashIndent = usesMatch[1]?.length ?? 0;

    if (!hasLeadingDash) {
      const keyIndent = dashIndent;
      for (let k = i - 1; k >= 0; k--) {
        const prev = lines[k];
        if (prev === undefined || prev === '') continue;
        const prevIndent = lineIndent(prev);
        if (prevIndent < keyIndent && /^\s*-\s+/.test(prev)) {
          stepStart = k;
          dashIndent = prevIndent;
          break;
        }
        if (prevIndent < keyIndent) break;
      }
    }

    let stepEnd = lines.length;
    for (let k = stepStart + 1; k < lines.length; k++) {
      const next = lines[k];
      if (next === undefined || next === '') continue;
      if (lineIndent(next) <= dashIndent) {
        stepEnd = k;
        break;
      }
    }

    let hasPersistCredentialsFalse = false;
    for (let k = stepStart; k < stepEnd; k++) {
      const stepLine = lines[k];
      if (stepLine === undefined || stepLine === '') continue;
      const withMatch = /^(\s*)(?:-\s+)?with:\s*$/.exec(stepLine);
      if (withMatch === null) continue;
      const withIndent = (withMatch[1]?.length ?? 0) + (stepLine.trimStart().startsWith('- ') ? 2 : 0);
      for (let m = k + 1; m < stepEnd; m++) {
        const withLine = lines[m];
        if (withLine === undefined || withLine === '') continue;
        if (lineIndent(withLine) <= withIndent) break;
        if (/^persist-credentials:\s*false$/.test(withLine.trim())) {
          hasPersistCredentialsFalse = true;
        }
      }
    }

    if (!hasPersistCredentialsFalse) {
      violations.push(`line ${i + 1}: actions/checkout step must set with.persist-credentials: false`);
    }
  }

  if (!hasTopLevelPermissions) {
    violations.push('missing top-level permissions block');
  } else if (!hasTopLevelContentsRead) {
    violations.push('top-level permissions block must declare contents: read');
  }

  return violations;
}

test('Static workflow security policy: least-privilege permissions, SHA-pinned actions, and persist-credentials: false', () => {
  const workflowsDir = resolve(REPO_ROOT, '.github/workflows');
  const workflowFiles = readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.ok(workflowFiles.length > 0, 'expected at least one workflow file under .github/workflows');

  for (const file of workflowFiles) {
    const content = readFileSync(join(workflowsDir, file), 'utf8');
    const violations = findWorkflowPolicyViolations(content);
    assert.deepEqual(violations, [], `${file} violated workflow policy:\n${violations.join('\n')}`);
  }

  const missingPermissions = findWorkflowPolicyViolations(
    [
      'name: T',
      'jobs:',
      '  t:',
      '    steps:',
      '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
      '        with:',
      '          persist-credentials: false',
    ].join('\n'),
  );
  assert.ok(missingPermissions.length > 0);

  const writeScope = findWorkflowPolicyViolations(
    [
      'permissions:',
      '  contents: read',
      '  packages: write',
      'jobs:',
      '  t:',
      '    steps:',
      '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
      '        with:',
      '          persist-credentials: false',
    ].join('\n'),
  );
  assert.ok(writeScope.length > 0);

  const floatingTag = findWorkflowPolicyViolations(
    [
      'permissions:',
      '  contents: read',
      'jobs:',
      '  t:',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:',
      '          persist-credentials: false',
    ].join('\n'),
  );
  assert.ok(floatingTag.length > 0);

  const missingPersistFalse = findWorkflowPolicyViolations(
    [
      'permissions:',
      '  contents: read',
      'jobs:',
      '  t:',
      '    steps:',
      '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
    ].join('\n'),
  );
  assert.ok(missingPersistFalse.length > 0);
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
