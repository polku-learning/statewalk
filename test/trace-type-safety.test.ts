import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const TSC_PATH = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');

interface PackJsonEntry {
  readonly filename: string;
}

function runCmd(
  bin: string,
  args: readonly string[],
  cwd: string,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync(bin, [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { readonly status?: number; readonly stdout?: string; readonly stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    };
  }
}

function runStrictTsc(files: readonly string[], cwd: string): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  return runCmd(
    execPath,
    [
      TSC_PATH,
      '--noEmit',
      '--target',
      'ES2024',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--exactOptionalPropertyTypes',
      '--erasableSyntaxOnly',
      '--skipLibCheck',
      ...files,
    ],
    cwd,
  );
}

function mathModuleSource(): string {
  return [
    'export function add(a: number, b: number): number {',
    '  return a + b;',
    '}',
    'export function reset(): number {',
    '  return 0;',
    '}',
    '',
  ].join('\n');
}

function sharedModelSource(importSpecifier: string): string {
  return [
    `import { check, model, replay, uses } from '${importSpecifier}';`,
    `import type { Model, Trace } from '${importSpecifier}';`,
    "import * as mathMod from './math.js';",
    '',
    'export interface TransferInput {',
    '  readonly delta: number;',
    '  readonly tag: string;',
    '}',
    '',
    'const mathProd = uses(mathMod);',
    '',
    'export const accountModel = model({',
    '  subjects: { math: mathProd },',
    '  init: [{ balance: 0 }],',
    '  actions: {',
    '    deposit: {',
    '      params: () => [5, 10],',
    '      when: (w) => w.balance < 20,',
    '      next: (w, amount) => ({ balance: mathProd.add(w.balance, amount) }),',
    '    },',
    '    reset: {',
    '      when: (w) => w.balance > 0,',
    '      next: () => ({ balance: mathProd.reset() }),',
    '    },',
    '  },',
    '  invariants: {',
    '    nonNegative: { claim: "balance >= 0", holds: (w) => w.balance >= 0 },',
    '  },',
    '  faults: {',
    '    badDeposit: {',
    '      swap: { "math.add": (a: number, b: number): number => a - b },',
    '      breaks: ["nonNegative"],',
    '    },',
    '  },',
    '});',
    '',
    'export const brokenAccountModel = model({',
    '  subjects: { math: mathProd },',
    '  init: [{ balance: 0 }],',
    '  actions: {',
    '    deposit: {',
    '      params: () => [5, 10],',
    '      when: (w) => w.balance < 10,',
    '      next: (w, amount) => ({ balance: mathProd.add(w.balance, amount) }),',
    '    },',
    '  },',
    '  invariants: {',
    '    underTen: { claim: "balance < 10", holds: (w) => w.balance < 10 },',
    '  },',
    '  faults: {},',
    '});',
    '',
    'export const envAndInterfaceModel = model({',
    '  subjects: { math: mathProd },',
    '  init: [{ balance: 0 }],',
    '  actions: {',
    '    transfer: {',
    '      params: (): readonly TransferInput[] => [',
    '        { delta: 1, tag: "a" },',
    '        { delta: 2, tag: "b" },',
    '      ],',
    '      when: (w) => w.balance < 5,',
    '      next: (w, input) => ({ balance: mathProd.add(w.balance, input.delta) }),',
    '    },',
    '  },',
    '  environment: {',
    '    tick: {',
    '      when: (w) => w.balance > 0,',
    '      next: () => ({ balance: mathProd.reset() }),',
    '    },',
    '  },',
    '  invariants: {',
    '    nonNegative: { claim: "balance >= 0", holds: (w) => w.balance >= 0 },',
    '  },',
    '  faults: {},',
    '});',
    '',
    'export const explicitWorldModel = model<{ readonly balance: number }>({',
    '  subjects: { math: mathProd },',
    '  init: [{ balance: 0 }],',
    '  actions: {',
    '    step: {',
    '      when: (w) => w.balance < 2,',
    '      next: (w) => ({ balance: mathProd.add(w.balance, 1) }),',
    '    },',
    '  },',
    '  invariants: {',
    '    nonNegative: { claim: "balance >= 0", holds: (w) => w.balance >= 0 },',
    '  },',
    '  faults: {',
    '    badAdd: {',
    '      swap: { "math.add": (a: number, b: number): number => a - b },',
    '      breaks: ["nonNegative"],',
    '    },',
    '  },',
    '});',
    '',
    'export { check, replay };',
    'export type { Model, Trace };',
    '',
  ].join('\n');
}

const INVALID_CASES: readonly { readonly name: string; readonly code: string }[] = [
  {
    name: 'unknown-action',
    code: [
      "import { accountModel, replay } from './shared.js';",
      "replay(accountModel, { init: { balance: 0 }, steps: [{ kind: 'action', action: 'withdraw', param: 5 }] });",
      '',
    ].join('\n'),
  },
  {
    name: 'undeclared-environment',
    code: [
      "import { accountModel, replay } from './shared.js';",
      "replay(accountModel, { init: { balance: 0 }, steps: [{ kind: 'environment', action: 'tick' }] });",
      '',
    ].join('\n'),
  },
  {
    name: 'unknown-environment-name',
    code: [
      "import { envAndInterfaceModel, replay } from './shared.js';",
      "replay(envAndInterfaceModel, { init: { balance: 0 }, steps: [{ kind: 'environment', action: 'drift' }] });",
      '',
    ].join('\n'),
  },
  {
    name: 'wrong-param-type',
    code: [
      "import { accountModel, replay } from './shared.js';",
      "replay(accountModel, { init: { balance: 0 }, steps: [{ kind: 'action', action: 'deposit', param: '5' }] });",
      '',
    ].join('\n'),
  },
  {
    name: 'missing-required-param',
    code: [
      "import { accountModel, replay } from './shared.js';",
      "replay(accountModel, { init: { balance: 0 }, steps: [{ kind: 'action', action: 'deposit' }] });",
      '',
    ].join('\n'),
  },
  {
    name: 'unexpected-param-on-parameterless-action',
    code: [
      "import { accountModel, replay } from './shared.js';",
      "replay(accountModel, { init: { balance: 0 }, steps: [{ kind: 'action', action: 'reset', param: 1 }] });",
      '',
    ].join('\n'),
  },
  {
    name: 'unknown-fault',
    code: [
      "import { accountModel, replay } from './shared.js';",
      "replay(accountModel, { init: { balance: 0 }, steps: [], fault: 'nonexistentFault' });",
      '',
    ].join('\n'),
  },
  {
    name: 'fault-on-empty-faults-model',
    code: [
      "import { envAndInterfaceModel, replay } from './shared.js';",
      "replay(envAndInterfaceModel, { init: { balance: 0 }, steps: [], fault: 'anyFault' });",
      '',
    ].join('\n'),
  },
];

function validConsumerSource(): string {
  return [
    "import { accountModel, brokenAccountModel, check, envAndInterfaceModel, explicitWorldModel, replay } from './shared.js';",
    "import type { Model, Trace } from './shared.js';",
    '',
    'function must(cond: boolean, msg: string): void {',
    '  if (!cond) throw new Error(msg);',
    '}',
    '',
    'const r1 = replay(accountModel, {',
    '  init: { balance: 0 },',
    '  steps: [',
    "    { kind: 'action', action: 'deposit', param: 5 },",
    "    { kind: 'action', action: 'reset' },",
    '  ],',
    '});',
    "must(r1.status === 'ok', 'r1 must be ok');",
    '',
    'const r2 = replay(accountModel, {',
    '  init: { balance: 0 },',
    "  fault: 'badDeposit',",
    "  steps: [{ kind: 'action', action: 'deposit', param: 5 }],",
    '});',
    "must(r2.status === 'violated', 'r2 must be violated');",
    '',
    'const r3 = replay(envAndInterfaceModel, {',
    '  init: { balance: 0 },',
    '  steps: [',
    "    { kind: 'action', action: 'transfer', param: { delta: 1, tag: 'a' } },",
    "    { kind: 'environment', action: 'tick' },",
    '  ],',
    '});',
    "must(r3.status === 'ok', 'r3 must be ok');",
    '',
    'const checkRes = check(accountModel);',
    "must(checkRes.verdict === 'verified', 'accountModel must verify');",
    "const faultViol = checkRes.faults['badDeposit']?.violations['nonNegative'];",
    'if (faultViol === undefined) throw new Error("missing faultViol");',
    'const faultReplay = replay(accountModel, faultViol.trace);',
    "must(faultReplay.status === 'violated', 'faultReplay must be violated');",
    '',
    'const brokenRes = check(brokenAccountModel);',
    "must(brokenRes.verdict === 'counterexample', 'brokenAccountModel must counterexample');",
    'if (brokenRes.verdict !== "counterexample") throw new Error("expected counterexample");',
    'const firstViol = brokenRes.violations[0];',
    'if (firstViol === undefined) throw new Error("missing firstViol");',
    "must(replay(brokenAccountModel, firstViol.trace).status === 'violated', 'firstViol replay must be violated');",
    '',
    'const wideAccount: Model<{ readonly balance: number }> = accountModel;',
    'const wideInterface: Model<{ readonly balance: number }> = envAndInterfaceModel;',
    'const wideTrace: Trace<{ readonly balance: number }> = faultViol.trace;',
    "must(replay(wideAccount, wideTrace).status === 'violated', 'wideAccount replay must be violated');",
    "must(replay(wideInterface, { init: { balance: 0 }, steps: [{ kind: 'action', action: 'transfer', param: { delta: 1, tag: 'a' } }] }).status === 'ok', 'wideInterface replay must be ok');",
    '',
    'const explicitReplay = replay(explicitWorldModel, {',
    '  init: { balance: 0 },',
    "  fault: 'badAdd',",
    "  steps: [{ kind: 'action', action: 'step' }],",
    '});',
    "must(explicitReplay.status === 'violated', 'explicitReplay must be violated');",
    '',
  ].join('\n');
}

test('Strict tsc rejects all six invalid trace shapes and accepts valid traces, check-to-replay round-trips, and wide Model<W> assignability against packed .tgz', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'statewalk-trace-types-'));
  const packDir = join(workDir, 'pack');
  const consumerDir = join(workDir, 'consumer');
  mkdirSync(packDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  try {
    const packRes = runCmd('npm', ['pack', '--json', '--pack-destination', packDir], REPO_ROOT);
    assert.equal(packRes.status, 0, packRes.stderr);

    const packed = JSON.parse(packRes.stdout) as readonly PackJsonEntry[];
    const packEntry = packed[0];
    assert.ok(packEntry !== undefined);
    const tgzPath = join(packDir, packEntry.filename);

    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'statewalk-trace-types-consumer', private: true, type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    const installRes = runCmd('npm', ['install', '--no-audit', '--no-fund', tgzPath], consumerDir);
    assert.equal(installRes.status, 0, installRes.stderr);

    const mathPath = join(consumerDir, 'math.ts');
    writeFileSync(mathPath, mathModuleSource(), 'utf8');

    const sharedPath = join(consumerDir, 'shared.ts');
    writeFileSync(sharedPath, sharedModelSource('statewalk'), 'utf8');

    const validPath = join(consumerDir, 'valid.ts');
    writeFileSync(validPath, validConsumerSource(), 'utf8');

    const validTypecheck = runStrictTsc([mathPath, sharedPath, validPath], consumerDir);
    assert.equal(validTypecheck.status, 0, `${validTypecheck.stdout}\n${validTypecheck.stderr}`);

    const validEmit = runCmd(
      execPath,
      [
        TSC_PATH,
        '--target',
        'ES2024',
        '--module',
        'NodeNext',
        '--moduleResolution',
        'NodeNext',
        '--strict',
        '--noUncheckedIndexedAccess',
        '--exactOptionalPropertyTypes',
        '--erasableSyntaxOnly',
        '--skipLibCheck',
        mathPath,
        sharedPath,
        validPath,
      ],
      consumerDir,
    );
    assert.equal(validEmit.status, 0, `${validEmit.stdout}\n${validEmit.stderr}`);

    const runValid = runCmd(execPath, [join(consumerDir, 'valid.js')], consumerDir);
    assert.equal(runValid.status, 0, `${runValid.stdout}\n${runValid.stderr}`);

    for (const invalidCase of INVALID_CASES) {
      const invalidPath = join(consumerDir, `invalid-${invalidCase.name}.ts`);
      writeFileSync(invalidPath, invalidCase.code, 'utf8');
      const res = runStrictTsc([mathPath, sharedPath, invalidPath], consumerDir);
      assert.notEqual(
        res.status,
        0,
        `Expected strict tsc --noEmit to reject invalid trace case "${invalidCase.name}", but it exited 0`,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
