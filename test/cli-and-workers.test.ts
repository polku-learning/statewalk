import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import ts from 'typescript';
import * as statewalk from '../dist/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist/cli.js');
const DIST_INDEX_URL = new URL('../dist/index.js', import.meta.url).href;
const SOURCE_EXTENSIONS = new Set(['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs']);
const SUPPRESSION_DIRECTIVE = /@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable/;
const NODE_BUILTINS = new Set(builtinModules.map((mod) => (mod.startsWith('node:') ? mod.slice(5) : mod)));

function collectSourceFiles(rootDir: string): string[] {
  const results: string[] = [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results;
}

function isAnyTypeNode(typeNode: ts.TypeNode): boolean {
  let current: ts.TypeNode = typeNode;
  while (ts.isParenthesizedTypeNode(current)) {
    current = current.type;
  }
  return current.kind === ts.SyntaxKind.AnyKeyword;
}

function findHygieneViolations(filePath: string, content: string): string[] {
  const violations: string[] = [];
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, content);
  const templateBraceDepths: number[] = [];

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.TemplateHead) {
      templateBraceDepths.push(0);
    } else if (token === ts.SyntaxKind.OpenBraceToken) {
      const top = templateBraceDepths[templateBraceDepths.length - 1];
      if (top !== undefined) {
        templateBraceDepths[templateBraceDepths.length - 1] = top + 1;
      }
    } else if (token === ts.SyntaxKind.CloseBraceToken) {
      const top = templateBraceDepths[templateBraceDepths.length - 1];
      if (top !== undefined) {
        if (top === 0) {
          templateBraceDepths.pop();
          token = scanner.reScanTemplateToken(false);
          if (token === ts.SyntaxKind.TemplateMiddle) {
            templateBraceDepths.push(0);
          }
          token = scanner.scan();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
    } else if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const line = sourceFile.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1;
      const text = scanner.getTokenText();
      const suppressionMatch = SUPPRESSION_DIRECTIVE.exec(text);
      if (suppressionMatch !== null) {
        violations.push(`${filePath}:${line}: forbidden suppression directive (${suppressionMatch[0]})`);
      } else {
        const kindLabel = token === ts.SyntaxKind.SingleLineCommentTrivia ? 'SingleLineCommentTrivia' : 'MultiLineCommentTrivia';
        violations.push(`${filePath}:${line}: forbidden comment (${kindLabel})`);
      }
    }
    token = scanner.scan();
  }

  const visit = (node: ts.Node): void => {
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && isAnyTypeNode(node.type)) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      violations.push(`${filePath}:${line}: forbidden "as any" type assertion`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return violations;
}

function isNodeBuiltinSpecifier(specifier: string): boolean {
  return specifier.startsWith('node:') || NODE_BUILTINS.has(specifier);
}

function isExistingFile(filePath: string): boolean {
  return existsSync(filePath) && statSync(filePath).isFile();
}

function resolveLocalModule(fromFile: string, specifier: string): string | undefined {
  const basePath = resolve(dirname(fromFile), specifier);
  const candidates: string[] = [basePath];
  if (basePath.endsWith('.js')) {
    candidates.push(`${basePath.slice(0, -3)}.ts`);
  } else if (basePath.endsWith('.mjs')) {
    candidates.push(`${basePath.slice(0, -4)}.mts`);
  } else if (basePath.endsWith('.cjs')) {
    candidates.push(`${basePath.slice(0, -4)}.cts`);
  } else {
    candidates.push(
      `${basePath}.ts`,
      `${basePath}.js`,
      `${basePath}.mts`,
      `${basePath}.mjs`,
      `${basePath}.cts`,
      `${basePath}.cjs`,
      join(basePath, 'index.ts'),
      join(basePath, 'index.js'),
    );
  }
  return candidates.find(isExistingFile);
}

function findWorkersImportViolations(entryFile: string): string[] {
  const violations: string[] = [];
  const visited = new Set<string>();

  const walkFile = (filePath: string): void => {
    const resolvedFile = resolve(filePath);
    if (visited.has(resolvedFile)) {
      return;
    }
    visited.add(resolvedFile);

    const content = readFileSync(resolvedFile, 'utf8');
    const sourceFile = ts.createSourceFile(resolvedFile, content, ts.ScriptTarget.Latest, true);

    const inspectSpecifier = (specifier: string, node: ts.Node): void => {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      if (isNodeBuiltinSpecifier(specifier)) {
        violations.push(`${resolvedFile}:${line}: forbidden Node built-in import "${specifier}"`);
        return;
      }
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = resolveLocalModule(resolvedFile, specifier);
        if (target === undefined) {
          violations.push(`${resolvedFile}:${line}: unresolvable local import "${specifier}"`);
          return;
        }
        walkFile(target);
      }
    };

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        if (ts.isStringLiteralLike(node.moduleSpecifier)) {
          inspectSpecifier(node.moduleSpecifier.text, node);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push(`${resolvedFile}:${line}: non-literal import specifier`);
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
        if (ts.isStringLiteralLike(node.moduleSpecifier)) {
          inspectSpecifier(node.moduleSpecifier.text, node);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push(`${resolvedFile}:${line}: non-literal export specifier`);
        }
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        if (ts.isStringLiteralLike(node.moduleReference.expression)) {
          inspectSpecifier(node.moduleReference.expression.text, node);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push(`${resolvedFile}:${line}: non-literal import=require specifier`);
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const firstArg = node.arguments[0];
        if (node.arguments.length === 1 && firstArg !== undefined && ts.isStringLiteralLike(firstArg)) {
          inspectSpecifier(firstArg.text, node);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push(`${resolvedFile}:${line}: non-literal dynamic import()`);
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  };

  walkFile(entryFile);
  return violations;
}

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

test('Static Workers-safety and AST hygiene checks on src/, test/, dist/index.js, and package.json', () => {
  assert.deepEqual(Object.keys(statewalk).sort(), ['check', 'isModel', 'model', 'replay', 'uses']);

  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
    readonly dependencies?: Record<string, string>;
    readonly devDependencies?: Record<string, string>;
  };
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), ['@types/node', 'typescript']);
  assert.ok((statSync(CLI_PATH).mode & 0o111) !== 0, 'dist/cli.js must be executable');

  const sourceFiles = [...collectSourceFiles(resolve(REPO_ROOT, 'src')), ...collectSourceFiles(resolve(REPO_ROOT, 'test'))];
  assert.ok(sourceFiles.length >= 18, `expected at least 18 source/test files, found ${sourceFiles.length}`);

  const hygieneViolations: string[] = [];
  for (const filePath of sourceFiles) {
    hygieneViolations.push(...findHygieneViolations(filePath, readFileSync(filePath, 'utf8')));
  }
  assert.deepEqual(hygieneViolations, []);

  assert.deepEqual(findWorkersImportViolations(resolve(REPO_ROOT, 'src/index.ts')), []);
  assert.deepEqual(findWorkersImportViolations(resolve(REPO_ROOT, 'dist/index.js')), []);
});

test('AST hygiene checker rejects comments, suppressions, and as any while allowing shebangs and string literals', () => {
  const cleanWithShebangAndStrings = [
    '#!/usr/bin/env node',
    'export const a = "// not a comment";',
    'export const b = "/* also not a comment */";',
    'export const c = "@ts-expect-error as any";',
    'export const d = `prefix ${a} // still not a comment /* nope */`;',
    'export const e = `nested ${`inner ${b} // safe`} // safe too`;',
    '',
  ].join('\n');
  assert.deepEqual(findHygieneViolations('clean.ts', cleanWithShebangAndStrings), []);

  const singleLine = findHygieneViolations('single.ts', 'const x = 1; // trailing comment\n');
  assert.equal(singleLine.length, 1);
  assert.match(singleLine[0] ?? '', /SingleLineCommentTrivia/);

  const multiLine = findHygieneViolations('multi.ts', '/* block comment */\nexport const x = 1;\n');
  assert.equal(multiLine.length, 1);
  assert.match(multiLine[0] ?? '', /MultiLineCommentTrivia/);

  for (const directive of ['@ts-ignore', '@ts-expect-error', 'eslint-disable', 'oxlint-disable']) {
    const lineViolation = findHygieneViolations('sup.ts', `// ${directive}\nexport const x = 1;\n`);
    assert.equal(lineViolation.length, 1);
    assert.match(lineViolation[0] ?? '', /suppression directive/);
    assert.ok((lineViolation[0] ?? '').includes(directive));

    const blockViolation = findHygieneViolations('sup-block.ts', `/* ${directive} */\nexport const x = 1;\n`);
    assert.equal(blockViolation.length, 1);
    assert.match(blockViolation[0] ?? '', /suppression directive/);
    assert.ok((blockViolation[0] ?? '').includes(directive));
  }

  const asAnyViolations = findHygieneViolations('any.ts', 'export const a = 1 as any;\nexport const b = 2 as (any);\n');
  assert.equal(asAnyViolations.length, 2);
  assert.match(asAnyViolations[0] ?? '', /as any/);
  assert.match(asAnyViolations[1] ?? '', /as any/);

  const angleBracketAny = findHygieneViolations('angle.ts', 'export const c = <any>1;\n');
  assert.equal(angleBracketAny.length, 1);
  assert.match(angleBracketAny[0] ?? '', /as any/);
});

test('Workers import-graph checker rejects node:, bare built-ins, side-effects, re-exports, dynamic imports, and transitive imports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-workers-check-'));
  try {
    const checkFixture = (files: Readonly<Record<string, string>>, entry: string): string[] => {
      const subDir = mkdtempSync(join(dir, 'case-'));
      for (const [relPath, code] of Object.entries(files)) {
        const fullPath = join(subDir, relPath);
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, code, 'utf8');
      }
      return findWorkersImportViolations(join(subDir, entry));
    };

    assert.deepEqual(
      checkFixture(
        {
          'index.ts': 'export { a } from "./a.js";\n',
          'a.ts': 'import { b } from "./b.js";\nexport const a = b + 1;\n',
          'b.ts': 'import { a } from "./a.js";\nexport const b = typeof a === "number" ? 1 : 0;\n',
        },
        'index.ts',
      ),
      [],
    );

    assert.equal(checkFixture({ 'index.ts': 'import { readFileSync } from "node:fs";\nexport const f = readFileSync;\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'import fs from "fs";\nexport const f = fs;\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'import { readFile } from "fs/promises";\nexport const f = readFile;\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'import "node:path";\nexport const x = 1;\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'import "path";\nexport const x = 1;\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'export { join } from "path";\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'export * from "node:os";\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'import fs = require("fs");\nexport const f = fs;\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'export const load = () => import("node:fs");\n' }, 'index.ts').length, 1);
    assert.equal(checkFixture({ 'index.ts': 'export const load = () => import("path");\n' }, 'index.ts').length, 1);

    const nonLiteral = checkFixture({ 'index.ts': 'export const load = (name: string) => import(name);\n' }, 'index.ts');
    assert.equal(nonLiteral.length, 1);
    assert.match(nonLiteral[0] ?? '', /non-literal dynamic import/);

    const templateDynamic = checkFixture({ 'index.ts': 'export const load = (name: string) => import(`node:${name}`);\n' }, 'index.ts');
    assert.equal(templateDynamic.length, 1);
    assert.match(templateDynamic[0] ?? '', /non-literal dynamic import/);

    const transitive = checkFixture(
      {
        'index.ts': 'export { hash } from "./mid.js";\n',
        'mid.ts': 'import { makeHash } from "./nested/leaf.js";\nexport const hash = makeHash;\n',
        'nested/leaf.ts': 'import { createHash } from "crypto";\nexport const makeHash = createHash;\n',
      },
      'index.ts',
    );
    assert.equal(transitive.length, 1);
    assert.match(transitive[0] ?? '', /forbidden Node built-in import "crypto"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

test('Real npm pack .tgz end-to-end smoke test: install, import "statewalk", run packed CLI check on multi-export TS model', () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'statewalk-pack-'));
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
