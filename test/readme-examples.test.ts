import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const TSC_PATH = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');

interface FencedBlock {
  readonly lang: string;
  readonly filename: string | undefined;
  readonly content: string;
}

interface PackJsonEntry {
  readonly filename: string;
  readonly files: readonly { readonly path: string }[];
}

interface DocumentedSignature {
  readonly raw: string;
  readonly name: string;
  readonly typeArgCount: number;
  readonly firstArgCount: number;
  readonly secondArgCount: number | undefined;
}

interface OverloadShape {
  readonly requiredTypeParams: number;
  readonly totalTypeParams: number;
  readonly requiredParams: number;
  readonly totalParams: number;
  readonly returnedFnParams: { readonly required: number; readonly total: number } | undefined;
}

function countCommaArgs(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(',').length;
}

function parsePublicApiSignatures(markdown: string): readonly DocumentedSignature[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const startIdx = lines.findIndex((line) => line.trim() === '## Public API');
  assert.ok(startIdx >= 0, 'Packed README.md must contain a "## Public API" section');

  const signatures: DocumentedSignature[] = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith('## ')) break;
    if (!line.startsWith('- ')) continue;

    const dashIdx = line.indexOf(' — ');
    assert.ok(dashIdx > 0, `Public API bullet must use " — " separator: ${line}`);
    const prefix = line.slice(2, dashIdx);
    const codeMatches = [...prefix.matchAll(/`([^`]+)`/g)];
    assert.ok(codeMatches.length > 0, `Public API bullet must list at least one backticked signature: ${line}`);

    for (const match of codeMatches) {
      const raw = match[1]!.trim();
      const sigMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:<([^>]*)>)?\(([^)]*)\)(?:\(([^)]*)\))?$/.exec(raw);
      assert.ok(sigMatch !== null, `Unrecognized Public API signature format: ${raw}`);
      signatures.push({
        raw,
        name: sigMatch[1]!,
        typeArgCount: sigMatch[2] !== undefined ? countCommaArgs(sigMatch[2]) : 0,
        firstArgCount: countCommaArgs(sigMatch[3]!),
        secondArgCount: sigMatch[4] !== undefined ? countCommaArgs(sigMatch[4]) : undefined,
      });
    }
  }

  assert.ok(signatures.length > 0, 'Packed README.md "## Public API" section must document exported functions');
  return signatures;
}

function countParamArity(params: readonly ts.ParameterDeclaration[]): { readonly required: number; readonly total: number } {
  let required = 0;
  for (const param of params) {
    if (param.questionToken === undefined && param.initializer === undefined && param.dotDotDotToken === undefined) {
      required += 1;
    }
  }
  return { required, total: params.length };
}

function parseDtsExportedFunctionOverloads(dtsContent: string): ReadonlyMap<string, readonly OverloadShape[]> {
  const sourceFile = ts.createSourceFile('index.d.ts', dtsContent, ts.ScriptTarget.Latest, true);
  const byName = new Map<string, OverloadShape[]>();

  for (const stmt of sourceFile.statements) {
    if (!ts.isFunctionDeclaration(stmt) || stmt.name === undefined) continue;
    const isExported = stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (!isExported) continue;

    const typeParams = stmt.typeParameters ?? [];
    let requiredTypeParams = 0;
    for (const tp of typeParams) {
      if (tp.default === undefined) requiredTypeParams += 1;
    }

    const paramArity = countParamArity(stmt.parameters);
    const returnedFnParams =
      stmt.type !== undefined && ts.isFunctionTypeNode(stmt.type)
        ? countParamArity(stmt.type.parameters)
        : undefined;

    const shape: OverloadShape = {
      requiredTypeParams,
      totalTypeParams: typeParams.length,
      requiredParams: paramArity.required,
      totalParams: paramArity.total,
      returnedFnParams,
    };

    const name = stmt.name.text;
    const existing = byName.get(name);
    if (existing !== undefined) {
      existing.push(shape);
    } else {
      byName.set(name, [shape]);
    }
  }

  return byName;
}

function signatureMatchesOverload(sig: DocumentedSignature, overload: OverloadShape): boolean {
  if (sig.typeArgCount > 0) {
    if (sig.typeArgCount < overload.requiredTypeParams || sig.typeArgCount > overload.totalTypeParams) {
      return false;
    }
  }
  if (sig.firstArgCount < overload.requiredParams || sig.firstArgCount > overload.totalParams) {
    return false;
  }
  if (sig.secondArgCount === undefined) {
    return overload.returnedFnParams === undefined;
  }
  if (overload.returnedFnParams === undefined) {
    return false;
  }
  return (
    sig.secondArgCount >= overload.returnedFnParams.required &&
    sig.secondArgCount <= overload.returnedFnParams.total
  );
}

function runStrictTsc(files: readonly string[], cwd: string): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  return runCmd(
    execPath,
    [
      TSC_PATH,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--exactOptionalPropertyTypes',
      '--erasableSyntaxOnly',
      '--allowImportingTsExtensions',
      '--skipLibCheck',
      'false',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--target',
      'ES2024',
      ...files,
    ],
    cwd,
  );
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

function parseFencedBlocks(markdown: string): readonly FencedBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: FencedBlock[] = [];
  let openFenceLen = 0;
  let openLang = '';
  let openFilename: string | undefined;
  let body: string[] = [];

  for (const line of lines) {
    if (openFenceLen === 0) {
      const openMatch = /^(`{3,})\s*([^\s`]+)?(?:\s+([^\s`]+))?.*$/.exec(line);
      if (openMatch !== null) {
        openFenceLen = openMatch[1]?.length ?? 3;
        openLang = openMatch[2] ?? '';
        openFilename = openMatch[3];
        body = [];
      }
      continue;
    }

    const closeMatch = /^(`{3,})\s*$/.exec(line);
    if (closeMatch !== null && (closeMatch[1]?.length ?? 0) >= openFenceLen) {
      blocks.push({
        lang: openLang,
        filename: openFilename,
        content: body.join('\n') + '\n',
      });
      openFenceLen = 0;
      openLang = '';
      openFilename = undefined;
      body = [];
      continue;
    }

    body.push(line);
  }

  assert.equal(openFenceLen, 0, 'Unclosed fenced code block in README.md');
  return blocks;
}

function assertSafeRelativeFilename(filename: string): void {
  assert.ok(filename.length > 0, 'Fenced block filename must be non-empty');
  assert.equal(isAbsolute(filename), false, `Fenced block filename must be relative: ${filename}`);
  const normalized = normalize(filename);
  assert.equal(
    normalized === '..' || normalized.startsWith('../') || normalized.startsWith('..\\'),
    false,
    `Fenced block filename must not traverse parent directories: ${filename}`,
  );
}

test('Fenced TypeScript and lockfile examples in packed README.md typecheck, execute, and match CLI output', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'statewalk-readme-examples-'));
  const packDir = join(workDir, 'pack');
  const consumerDir = join(workDir, 'consumer');
  mkdirSync(packDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  try {
    const packRes = runCmd('npm', ['pack', '--json', '--pack-destination', packDir], REPO_ROOT);
    assert.equal(packRes.status, 0, packRes.stderr);

    const packed = JSON.parse(packRes.stdout) as readonly PackJsonEntry[];
    const packEntry = packed[0];
    assert.ok(packEntry !== undefined, 'npm pack --json returned an empty array');
    const tgzPath = join(packDir, packEntry.filename);

    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'statewalk-readme-consumer', private: true, type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    const installRes = runCmd('npm', ['install', '--no-audit', '--no-fund', tgzPath], consumerDir);
    assert.equal(installRes.status, 0, installRes.stderr);

    const packedReadmePath = join(consumerDir, 'node_modules', 'statewalk', 'README.md');
    const readmeContent = readFileSync(packedReadmePath, 'utf8');
    const packedDtsPath = join(consumerDir, 'node_modules', 'statewalk', 'dist', 'index.d.ts');
    const dtsContent = readFileSync(packedDtsPath, 'utf8');

    const documentedSigs = parsePublicApiSignatures(readmeContent);
    const dtsOverloads = parseDtsExportedFunctionOverloads(dtsContent);
    const documentedNames = [...new Set(documentedSigs.map((sig) => sig.name))].sort();
    const exportedNames = [...dtsOverloads.keys()].sort();
    assert.deepEqual(
      documentedNames,
      exportedNames,
      'Packed README.md "## Public API" function names must match exported functions in dist/index.d.ts',
    );
    for (const sig of documentedSigs) {
      const overloads = dtsOverloads.get(sig.name);
      assert.ok(overloads !== undefined, `Documented Public API function "${sig.name}" missing from dist/index.d.ts`);
      assert.ok(
        overloads.some((overload) => signatureMatchesOverload(sig, overload)),
        `Documented Public API signature "${sig.raw}" does not match any overload in packed dist/index.d.ts`,
      );
    }

    const blocks = parseFencedBlocks(readmeContent);

    const tsBlocks = blocks.filter((block) => block.lang === 'ts' || block.lang === 'typescript');
    const jsonBlocks = blocks.filter((block) => block.lang === 'json');

    assert.ok(tsBlocks.length > 0, 'Packed README.md must contain at least one executable TypeScript block');
    assert.ok(jsonBlocks.length > 0, 'Packed README.md must contain at least one JSON lockfile block');

    const writtenTsPaths: string[] = [];
    const seenFiles = new Set<string>();

    for (const block of tsBlocks) {
      assert.ok(
        block.filename !== undefined && block.filename.endsWith('.ts'),
        `Every fenced TypeScript block in README.md must specify a .ts filename (got: ${String(block.filename)})`,
      );
      assertSafeRelativeFilename(block.filename);
      assert.equal(seenFiles.has(block.filename), false, `Duplicate README.md fenced filename: ${block.filename}`);
      seenFiles.add(block.filename);

      const destPath = join(consumerDir, block.filename);
      mkdirSync(dirname(destPath), { recursive: true });
      writeFileSync(destPath, block.content, 'utf8');
      writtenTsPaths.push(destPath);
    }

    const modelFiles = tsBlocks
      .map((block) => block.filename!)
      .filter((filename) => filename.endsWith('.model.ts'));
    assert.ok(modelFiles.length > 0, 'Packed README.md must contain at least one *.model.ts block');

    const lockBlocks = new Map<string, string>();
    for (const block of jsonBlocks) {
      assert.ok(
        block.filename !== undefined && block.filename.endsWith('.model.lock.json'),
        `Every fenced JSON block in README.md must specify a *.model.lock.json filename (got: ${String(block.filename)})`,
      );
      assertSafeRelativeFilename(block.filename);
      assert.equal(lockBlocks.has(block.filename), false, `Duplicate README.md lockfile block: ${block.filename}`);
      lockBlocks.set(block.filename, block.content);
    }

    const tscRes = runStrictTsc(writtenTsPaths, consumerDir);
    assert.equal(tscRes.status, 0, `${tscRes.stdout}\n${tscRes.stderr}`);

    const runnerBlocks = tsBlocks.filter(
      (block) =>
        !block.filename!.endsWith('.model.ts') &&
        block.content.includes('check(') &&
        block.content.includes('replay('),
    );
    assert.ok(
      runnerBlocks.length > 0,
      'Packed README.md must contain a runnable check() and replay() TypeScript script',
    );

    for (const runner of runnerBlocks) {
      const runRes = runCmd(execPath, [join(consumerDir, runner.filename!)], consumerDir);
      assert.equal(runRes.status, 0, `${runRes.stdout}\n${runRes.stderr}`);
      const parsed = JSON.parse(runRes.stdout.trim()) as {
        readonly verdict?: unknown;
        readonly replay?: unknown;
      };
      assert.equal(parsed.verdict, 'verified');
      assert.equal(parsed.replay, 'ok');
    }

    const binPath = join(consumerDir, 'node_modules', '.bin', 'statewalk');
    for (const modelFile of modelFiles) {
      const lockFile = modelFile.replace(/\.model\.ts$/, '.model.lock.json');
      const expectedLock = lockBlocks.get(lockFile);
      assert.ok(
        expectedLock !== undefined,
        `Packed README.md must include a fenced json block for ${lockFile}`,
      );

      const writeRes = runCmd(binPath, ['check', '--write', modelFile], consumerDir);
      assert.equal(writeRes.status, 0, `${writeRes.stdout}\n${writeRes.stderr}`);

      const generatedLock = readFileSync(join(consumerDir, lockFile), 'utf8');
      assert.equal(generatedLock, expectedLock, `Generated ${lockFile} drifted from README.md`);

      const checkRes = runCmd(binPath, ['check', modelFile], consumerDir);
      assert.equal(checkRes.status, 0, `${checkRes.stdout}\n${checkRes.stderr}`);
    }

    const prodPath = join(consumerDir, 'typing-prod.ts');
    writeFileSync(
      prodPath,
      [
        'export function add(count: number, delta: number): number {',
        '  return count + delta;',
        '}',
        'export function reset(): number {',
        '  return 0;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const positiveTypingPath = join(consumerDir, 'typing-positive.ts');
    writeFileSync(
      positiveTypingPath,
      [
        "import { check, model, replay, uses } from 'statewalk';",
        "import * as prodMod from './typing-prod.ts';",
        '',
        'type World = {',
        '  readonly count: number;',
        "  readonly status: 'open' | 'closed';",
        '  readonly items: readonly number[];',
        '  readonly note?: string;',
        '};',
        '',
        'const prod = uses(prodMod);',
        '',
        'const inferredModel = model({',
        '  subjects: { prod },',
        '  init: [{ count: 0 }],',
        '  actions: {',
        '    inc: {',
        '      params: () => [1, 2] as const,',
        '      when: (w, delta) => w.count + delta <= 2,',
        '      next: (w, delta) => ({ count: prod.add(w.count, delta) }),',
        '    },',
        '  },',
        '  environment: {',
        '    drop: {',
        '      when: (w) => w.count > 0,',
        '      next: () => ({ count: prod.reset() }),',
        '    },',
        '  },',
        '  invariants: {',
        "    bounded: { claim: 'count <= 2', holds: (w) => w.count <= 2 },",
        '  },',
        '  steps: {',
        '    knownStep: {',
        "      claim: 'only inc or drop',",
        "      holds: (_prev, step, next) => (step.kind === 'action' ? step.action === 'inc' : step.action === 'drop') && next.count >= 0,",
        '    },',
        '  },',
        '  reachable: {',
        "    canReset: { claim: 'can reach 0', goal: (w) => w.count === 0 },",
        '  },',
        '  faults: {',
        '    overshoot: {',
        "      swap: { 'prod.add': (count: number, delta: number) => count + delta + 5 },",
        "      breaks: ['bounded'],",
        '    },',
        '    noReset: {',
        "      swap: { 'prod.reset': () => 2 },",
        "      breaks: ['canReset'],",
        '    },',
        '    negStep: {',
        "      swap: { 'prod.add': () => -1 },",
        "      breaks: ['knownStep'],",
        '    },',
        '  },',
        '});',
        '',
        'const makeWorldModel = model<World>();',
        'const curriedModelA = makeWorldModel({',
        '  subjects: { prod },',
        "  init: [{ count: 0, status: 'open', items: [] }],",
        '  actions: {',
        '    inc: {',
        '      params: () => [1, 2] as const,',
        "      when: (w, delta) => w.status === 'open' && w.count + delta <= 2,",
        '      next: (w, delta) => ({',
        '        count: prod.add(w.count, delta),',
        "        status: w.count + delta === 2 ? 'closed' : 'open',",
        '        items: [...w.items, delta],',
        "        note: 'updated',",
        '      }),',
        '    },',
        '  },',
        '  environment: {',
        '    reopen: {',
        '      params: () => [0, 1] as const,',
        "      when: (w, floor) => w.status === 'closed' && floor <= 1,",
        '      next: (_w, floor) => ({',
        '        count: prod.reset() + floor,',
        "        status: 'open',",
        '        items: floor === 0 ? [] : [floor],',
        '      }),',
        '    },',
        '  },',
        '  invariants: {',
        "    bounded: { claim: 'count <= 2', holds: (w) => w.count <= 2 },",
        '  },',
        '  steps: {',
        '    knownStep: {',
        "      claim: 'only inc or reopen',",
        "      holds: (_prev, step, next) => (step.kind === 'action' ? step.action === 'inc' : step.action === 'reopen') && next.count >= 0,",
        '    },',
        '  },',
        '  reachable: {',
        "    canZero: { claim: 'can reach count 0', goal: (w) => w.count === 0 },",
        '  },',
        '  faults: {',
        '    overshoot: {',
        "      swap: { 'prod.add': (count: number, delta: number) => count + delta + 5 },",
        "      breaks: ['bounded'],",
        '    },',
        '    negReset: {',
        "      swap: { 'prod.reset': () => -1 },",
        "      breaks: ['knownStep'],",
        '    },',
        '    stuckNonZero: {',
        "      swap: { 'prod.reset': () => 1 },",
        "      breaks: ['canZero'],",
        '    },',
        '  },',
        '});',
        '',
        'const curriedModelB = makeWorldModel({',
        '  subjects: { prod },',
        "  init: [{ count: 0, status: 'open', items: [] }],",
        '  actions: {',
        '    inc: {',
        "      when: (w) => w.status === 'open',",
        "      next: (w) => ({ count: prod.add(w.count, 1), status: 'closed', items: [1], note: 'done' }),",
        '    },',
        '  },',
        '  invariants: {',
        "    bounded: { claim: 'count <= 1', holds: (w) => w.count <= 1 },",
        '  },',
        "  terminal: (w) => w.status === 'closed',",
        '  faults: {',
        '    overshoot: {',
        "      swap: { 'prod.add': (count: number) => count + 5 },",
        "      breaks: ['bounded'],",
        '    },',
        '  },',
        '});',
        '',
        'const rInferred = check(inferredModel);',
        "if (rInferred.verdict !== 'verified') throw new Error(JSON.stringify(rInferred.failures));",
        'const rCurriedA = check(curriedModelA);',
        "if (rCurriedA.verdict !== 'verified') throw new Error(JSON.stringify(rCurriedA.failures));",
        'const rCurriedB = check(curriedModelB);',
        "if (rCurriedB.verdict !== 'verified') throw new Error(JSON.stringify(rCurriedB.failures));",
        "const repCurriedB = replay(curriedModelB, { init: { count: 0, status: 'open', items: [] }, steps: [{ action: 'inc', kind: 'action' }] });",
        "if (repCurriedB.status !== 'ok') throw new Error(JSON.stringify(repCurriedB));",
        "if (!Object.isFrozen(curriedModelA) || !Object.isFrozen(curriedModelB) || curriedModelA === curriedModelB) throw new Error('expected distinct frozen models');",
        '',
      ].join('\n'),
      'utf8',
    );

    const posTscRes = runStrictTsc([prodPath, positiveTypingPath], consumerDir);
    assert.equal(posTscRes.status, 0, `${posTscRes.stdout}\n${posTscRes.stderr}`);

    const posRunRes = runCmd(execPath, [positiveTypingPath], consumerDir);
    assert.equal(posRunRes.status, 0, `${posRunRes.stdout}\n${posRunRes.stderr}`);

    const negativeCases: readonly { readonly name: string; readonly code: string; readonly expectedPattern: RegExp }[] = [
      {
        name: 'single-generic-model',
        expectedPattern: /TS2554/,
        code: [
          "import { model, uses } from 'statewalk';",
          "import * as prodMod from './typing-prod.ts';",
          'type World = { readonly count: number };',
          'const prod = uses(prodMod);',
          'export const m = model<World>({',
          '  subjects: { prod },',
          '  init: [{ count: 0 }],',
          '  actions: { inc: { next: (w) => ({ count: prod.add(w.count, 1) }) } },',
          '  environment: { reset: { next: (w) => ({ count: w.count > 0 ? prod.reset() : 0 }) } },',
          "  invariants: { ok: { claim: 'ok', holds: (w) => w.count >= 0 } },",
          "  faults: { bad: { swap: { 'prod.add': () => -1 }, breaks: ['ok'] } },",
          '});',
          '',
        ].join('\n'),
      },
      {
        name: 'inferred-unqualified-swap',
        expectedPattern: /TS2353/,
        code: [
          "import { model, uses } from 'statewalk';",
          "import * as prodMod from './typing-prod.ts';",
          'const prod = uses(prodMod);',
          'export const m = model({',
          '  subjects: { prod },',
          '  init: [{ count: 0 }],',
          '  actions: { inc: { next: (w) => ({ count: prod.add(w.count, 1) }) } },',
          "  invariants: { ok: { claim: 'ok', holds: (w) => w.count >= 0 } },",
          "  faults: { bad: { swap: { add: () => -1 }, breaks: ['ok'] } },",
          '});',
          '',
        ].join('\n'),
      },
      {
        name: 'inferred-unknown-break',
        expectedPattern: /TS2322/,
        code: [
          "import { model, uses } from 'statewalk';",
          "import * as prodMod from './typing-prod.ts';",
          'const prod = uses(prodMod);',
          'export const m = model({',
          '  subjects: { prod },',
          '  init: [{ count: 0 }],',
          '  actions: { inc: { next: (w) => ({ count: prod.add(w.count, 1) }) } },',
          "  invariants: { ok: { claim: 'ok', holds: (w) => w.count >= 0 } },",
          "  faults: { bad: { swap: { 'prod.add': () => -1 }, breaks: ['nonexistent'] } },",
          '});',
          '',
        ].join('\n'),
      },
      {
        name: 'curried-unqualified-swap',
        expectedPattern: /TS2353/,
        code: [
          "import { model, uses } from 'statewalk';",
          "import * as prodMod from './typing-prod.ts';",
          'type World = { readonly count: number; readonly note?: string };',
          'const prod = uses(prodMod);',
          'export const m = model<World>()({',
          '  subjects: { prod },',
          '  init: [{ count: 0 }],',
          '  actions: { inc: { next: (w) => ({ count: prod.add(w.count, 1) }) } },',
          "  invariants: { ok: { claim: 'ok', holds: (w) => w.count >= 0 } },",
          "  faults: { bad: { swap: { add: () => -1 }, breaks: ['ok'] } },",
          '});',
          '',
        ].join('\n'),
      },
      {
        name: 'curried-unknown-break',
        expectedPattern: /TS2322/,
        code: [
          "import { model, uses } from 'statewalk';",
          "import * as prodMod from './typing-prod.ts';",
          'type World = { readonly count: number; readonly note?: string };',
          'const prod = uses(prodMod);',
          'export const m = model<World>()({',
          '  subjects: { prod },',
          '  init: [{ count: 0 }],',
          '  actions: { inc: { next: (w) => ({ count: prod.add(w.count, 1) }) } },',
          "  invariants: { ok: { claim: 'ok', holds: (w) => w.count >= 0 } },",
          "  faults: { bad: { swap: { 'prod.add': () => -1 }, breaks: ['nonexistent'] } },",
          '});',
          '',
        ].join('\n'),
      },
      {
        name: 'curried-non-json-world',
        expectedPattern: /TS2322/,
        code: [
          "import { model, uses } from 'statewalk';",
          "import * as prodMod from './typing-prod.ts';",
          'type BadWorld = { readonly at: Date };',
          'const prod = uses(prodMod);',
          'export const m = model<BadWorld>()({',
          '  subjects: { prod },',
          '  init: [{ at: new Date(0) }],',
          '  actions: { inc: { next: (w) => w } },',
          "  invariants: { ok: { claim: 'ok', holds: () => true } },",
          '  faults: {},',
          '});',
          '',
        ].join('\n'),
      },
    ];

    for (const neg of negativeCases) {
      const negPath = join(consumerDir, `neg-${neg.name}.ts`);
      writeFileSync(negPath, neg.code, 'utf8');
      const negRes = runStrictTsc([prodPath, negPath], consumerDir);
      assert.notEqual(
        negRes.status,
        0,
        `Expected strict tsc --noEmit to reject ${neg.name}, but it succeeded`,
      );
      assert.match(
        `${negRes.stdout}\n${negRes.stderr}`,
        neg.expectedPattern,
        `Expected ${neg.name} error to match ${neg.expectedPattern}`,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
