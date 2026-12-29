import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { env, execPath } from 'node:process';
import test from 'node:test';
import ts from 'typescript';
import * as statewalk from '../dist/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist/cli.js');
const TSC_PATH = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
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

function findHygieneViolations(filePath: string, content: string): string[] {
  const violations: string[] = [];
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const seenCommentPositions = new Set<number>();

  const recordCommentRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (ranges === undefined) {
      return;
    }
    for (const range of ranges) {
      if (seenCommentPositions.has(range.pos)) {
        continue;
      }
      seenCommentPositions.add(range.pos);
      const line = sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1;
      const text = content.slice(range.pos, range.end);
      const suppressionMatch = SUPPRESSION_DIRECTIVE.exec(text);
      if (suppressionMatch !== null) {
        violations.push(`${filePath}:${line}: forbidden suppression directive (${suppressionMatch[0]})`);
      } else {
        const kindLabel =
          range.kind === ts.SyntaxKind.SingleLineCommentTrivia ? 'SingleLineCommentTrivia' : 'MultiLineCommentTrivia';
        violations.push(`${filePath}:${line}: forbidden comment (${kindLabel})`);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    recordCommentRanges(ts.getLeadingCommentRanges(content, node.pos));
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      violations.push(`${filePath}:${line}: forbidden "any" type`);
    }
    for (const child of node.getChildren(sourceFile)) {
      visit(child);
    }
    recordCommentRanges(ts.getTrailingCommentRanges(content, node.end));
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
    candidates.push(`${basePath.slice(0, -3)}.ts`, `${basePath.slice(0, -3)}.d.ts`);
  } else if (basePath.endsWith('.mjs')) {
    candidates.push(`${basePath.slice(0, -4)}.mts`, `${basePath.slice(0, -4)}.d.mts`);
  } else if (basePath.endsWith('.cjs')) {
    candidates.push(`${basePath.slice(0, -4)}.cts`, `${basePath.slice(0, -4)}.d.cts`);
  } else {
    candidates.push(
      `${basePath}.ts`,
      `${basePath}.d.ts`,
      `${basePath}.js`,
      `${basePath}.mts`,
      `${basePath}.d.mts`,
      `${basePath}.mjs`,
      `${basePath}.cts`,
      `${basePath}.d.cts`,
      `${basePath}.cjs`,
      join(basePath, 'index.ts'),
      join(basePath, 'index.d.ts'),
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
      } else if (ts.isImportTypeNode(node)) {
        if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
          inspectSpecifier(node.argument.literal.text, node);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push(`${resolvedFile}:${line}: non-literal import() type specifier`);
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const firstArg = node.arguments[0];
        if (node.arguments.length === 1 && firstArg !== undefined && ts.isStringLiteralLike(firstArg)) {
          inspectSpecifier(firstArg.text, node);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push(`${resolvedFile}:${line}: non-literal dynamic import()`);
        }
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const firstArg = node.arguments[0];
        if (node.arguments.length === 1 && firstArg !== undefined && ts.isStringLiteralLike(firstArg)) {
          inspectSpecifier(firstArg.text, node);
        } else {
          const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
          violations.push(`${resolvedFile}:${line}: non-literal require()`);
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
  extraEnv?: Readonly<Record<string, string>>,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  try {
    const out = execFileSync(bin, [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(extraEnv !== undefined ? { env: { ...env, ...extraEnv } } : {}),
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

function runCli(
  args: readonly string[],
  cwd: string,
  extraEnv?: Readonly<Record<string, string>>,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  return runCmd(execPath, [CLI_PATH, ...args], cwd, extraEnv);
}

test('Static Workers-safety and AST hygiene checks on src/, test/, dist/index.js, dist/index.d.ts, and package.json', () => {
  assert.deepEqual(Object.keys(statewalk).sort(), ['check', 'model', 'replay', 'uses']);

  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
    readonly dependencies?: Record<string, string>;
    readonly devDependencies?: Record<string, string>;
    readonly repository?: { readonly type?: string; readonly url?: string };
  };
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), ['@types/node', 'typescript']);
  assert.deepEqual(pkg.repository, {
    type: 'git',
    url: 'git+https://github.com/polku-learning/statewalk.git',
  });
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
  assert.deepEqual(findWorkersImportViolations(resolve(REPO_ROOT, 'dist/index.d.ts')), []);

  const srcCli = readFileSync(resolve(REPO_ROOT, 'src/cli.ts'), 'utf8');
  assert.equal(srcCli.includes('localeCompare'), false, 'src/cli.ts must not use localeCompare');
});

test('AST hygiene checker rejects comments, suppressions, and any types while allowing shebangs, strings, templates, and clean regexes', () => {
  const cleanWithShebangStringsAndRegexes = [
    '#!/usr/bin/env node',
    'export const a = "// not a comment";',
    'export const b = "/* also not a comment */";',
    'export const c = "@ts-expect-error as any";',
    'export const d = `prefix ${a} // still not a comment /* nope */`;',
    'export const e = `nested ${`inner ${b} // safe`} // safe too`;',
    'export const f = /a\\/\\*not a comment\\*\\//;',
    'export const g = /`/g;',
    "export const h = /'/g;",
    'export const any = 1;',
    '',
  ].join('\n');
  assert.deepEqual(findHygieneViolations('clean.ts', cleanWithShebangStringsAndRegexes), []);

  const singleLine = findHygieneViolations('single.ts', 'const x = 1; // trailing comment\n');
  assert.equal(singleLine.length, 1);
  assert.match(singleLine[0] ?? '', /SingleLineCommentTrivia/);

  const multiLine = findHygieneViolations('multi.ts', '/* block comment */\nexport const x = 1;\n');
  assert.equal(multiLine.length, 1);
  assert.match(multiLine[0] ?? '', /MultiLineCommentTrivia/);

  const emptyBlockAndEof = findHygieneViolations(
    'edge-comments.ts',
    'export function f() { /* inside empty block */ }\nexport const arr = [/* inside empty array */];\n// trailing eof\n',
  );
  assert.equal(emptyBlockAndEof.length, 3);
  assert.match(emptyBlockAndEof[0] ?? '', /MultiLineCommentTrivia/);
  assert.match(emptyBlockAndEof[1] ?? '', /MultiLineCommentTrivia/);
  assert.match(emptyBlockAndEof[2] ?? '', /SingleLineCommentTrivia/);

  const regexMaskedBacktick = findHygieneViolations('regex-backtick.ts', 'export const r = /`/;\n// hidden after backtick regex\n');
  assert.equal(regexMaskedBacktick.length, 1);
  assert.match(regexMaskedBacktick[0] ?? '', /SingleLineCommentTrivia/);

  const regexMaskedQuote = findHygieneViolations('regex-quote.ts', "export const r = /'/;\n/* hidden after quote regex */\n");
  assert.equal(regexMaskedQuote.length, 1);
  assert.match(regexMaskedQuote[0] ?? '', /MultiLineCommentTrivia/);

  const regexMaskedSuppression = findHygieneViolations(
    'regex-suppression.ts',
    'export const r = /`/;\n// @ts-ignore\nexport const x = 1;\n',
  );
  assert.equal(regexMaskedSuppression.length, 1);
  assert.match(regexMaskedSuppression[0] ?? '', /suppression directive/);
  assert.ok((regexMaskedSuppression[0] ?? '').includes('@ts-ignore'));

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

  const anyViolations = findHygieneViolations(
    'any.ts',
    [
      'export const a = 1 as any;',
      'export const b = 2 as (any);',
      'export const c = <any>3;',
      'export const d = {} as Record<string, any>;',
      'export const e = [] as any[];',
      'export const f: any = 4;',
      '',
    ].join('\n'),
  );
  assert.equal(anyViolations.length, 6);
  for (const violation of anyViolations) {
    assert.match(violation, /forbidden "any" type/);
  }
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

    const importTypeNodeBuiltin = checkFixture(
      { 'index.ts': 'export type Stats = import("node:fs").Stats;\n' },
      'index.ts',
    );
    assert.equal(importTypeNodeBuiltin.length, 1);
    assert.match(importTypeNodeBuiltin[0] ?? '', /forbidden Node built-in import "node:fs"/);

    const importTypeBareBuiltin = checkFixture(
      { 'index.d.ts': 'export type Stats = import("fs").Stats;\n' },
      'index.d.ts',
    );
    assert.equal(importTypeBareBuiltin.length, 1);
    assert.match(importTypeBareBuiltin[0] ?? '', /forbidden Node built-in import "fs"/);

    const importTypeNonLiteral = checkFixture(
      { 'index.ts': 'export type Bad = import(number).Foo;\n' },
      'index.ts',
    );
    assert.equal(importTypeNonLiteral.length, 1);
    assert.match(importTypeNonLiteral[0] ?? '', /non-literal import\(\) type specifier/);

    const importTypeTransitive = checkFixture(
      {
        'index.d.ts': 'export type Leaf = import("./leaf.js").Leaf;\n',
        'leaf.d.ts': 'export type Leaf = import("node:path").ParsedPath;\n',
      },
      'index.d.ts',
    );
    assert.equal(importTypeTransitive.length, 1);
    assert.match(importTypeTransitive[0] ?? '', /forbidden Node built-in import "node:path"/);

    const requireNodeBuiltin = checkFixture(
      { 'index.ts': 'export const fsMod = require("node:fs");\n' },
      'index.ts',
    );
    assert.equal(requireNodeBuiltin.length, 1);
    assert.match(requireNodeBuiltin[0] ?? '', /forbidden Node built-in import "node:fs"/);

    const requireBareBuiltin = checkFixture(
      { 'index.ts': 'export const fsMod = require("fs");\n' },
      'index.ts',
    );
    assert.equal(requireBareBuiltin.length, 1);
    assert.match(requireBareBuiltin[0] ?? '', /forbidden Node built-in import "fs"/);

    const requireNonLiteral = checkFixture(
      { 'index.ts': 'export const load = (x: string) => require(x);\n' },
      'index.ts',
    );
    assert.equal(requireNonLiteral.length, 1);
    assert.match(requireNonLiteral[0] ?? '', /non-literal require/);

    const requireTemplate = checkFixture(
      { 'index.ts': 'export const load = (x: string) => require(`node:${x}`);\n' },
      'index.ts',
    );
    assert.equal(requireTemplate.length, 1);
    assert.match(requireTemplate[0] ?? '', /non-literal require/);

    const requireTransitive = checkFixture(
      {
        'index.js': 'export const leaf = require("./leaf.js");\n',
        'leaf.js': 'export const fsMod = require("node:fs");\n',
      },
      'index.js',
    );
    assert.equal(requireTransitive.length, 1);
    assert.match(requireTransitive[0] ?? '', /forbidden Node built-in import "node:fs"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Workers-isolated tsconfig.lib.json build rejects Node globals, require, and inline node:* type imports', () => {
  const probes: readonly { readonly name: string; readonly target: 'src/index.ts' | 'src/brand.ts'; readonly snippet: string }[] = [
    { name: 'process.env', target: 'src/index.ts', snippet: '\nexport const probeProcessEnv = process.env;\n' },
    { name: 'Buffer.from', target: 'src/index.ts', snippet: '\nexport const probeBufferFrom = Buffer.from("statewalk");\n' },
    {
      name: 'process.getBuiltinModule',
      target: 'src/brand.ts',
      snippet: '\nexport const probeGetBuiltin = process.getBuiltinModule("node:fs");\n',
    },
    { name: 'require("node:fs")', target: 'src/index.ts', snippet: '\nexport const probeRequire = require("node:fs");\n' },
    { name: 'import("node:fs").Stats', target: 'src/index.ts', snippet: '\nexport type ProbeNodeStats = import("node:fs").Stats;\n' },
  ];

  const rootTmp = mkdtempSync(join(tmpdir(), 'statewalk-workers-tsconfig-'));
  try {
    const buildDir = join(rootTmp, 'probe-build');
    mkdirSync(buildDir, { recursive: true });
    cpSync(resolve(REPO_ROOT, 'package.json'), join(buildDir, 'package.json'));
    cpSync(resolve(REPO_ROOT, 'tsconfig.json'), join(buildDir, 'tsconfig.json'));
    cpSync(resolve(REPO_ROOT, 'tsconfig.lib.json'), join(buildDir, 'tsconfig.lib.json'));
    cpSync(resolve(REPO_ROOT, 'src'), join(buildDir, 'src'), { recursive: true });
    symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(buildDir, 'node_modules'), 'dir');

    const originals: Readonly<Record<'src/index.ts' | 'src/brand.ts', string>> = {
      'src/index.ts': readFileSync(join(buildDir, 'src/index.ts'), 'utf8'),
      'src/brand.ts': readFileSync(join(buildDir, 'src/brand.ts'), 'utf8'),
    };

    for (const probe of probes) {
      const targetPath = join(buildDir, probe.target);
      writeFileSync(targetPath, originals[probe.target] + probe.snippet, 'utf8');
      try {
        const res = runCmd('npm', ['run', 'build'], buildDir);
        assert.notEqual(res.status, 0, `expected npm run build to reject ${probe.name}`);
      } finally {
        writeFileSync(targetPath, originals[probe.target], 'utf8');
      }
    }
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

function stripYamlComment(line: string): string {
  return line.replace(/\s+#.*$/, '').trimEnd();
}

function lineIndent(line: string): number {
  const match = /^(\s*)/.exec(line);
  return match?.[1]?.length ?? 0;
}

const NODE20_CHECKED_ACTIONS = new Set(['actions/checkout', 'actions/setup-node']);
const DEPRECATED_NODE20_SHAS = new Set([
  '11d5960a326750d5838078e36cf38b85af677262',
  '49933ea5288caeca8642d1e84afbd3f7d6820020',
]);

function findUnignoredNpmInstallCommands(script: string): string[] {
  const unfolded = script.replace(/\\\r?\n/g, ' ');
  const segments = unfolded.split(/\r?\n|&&|\|\||;|\|/);
  const offending: string[] = [];
  for (const rawSegment of segments) {
    const segment = rawSegment.replace(/(?:^|\s)#.*$/, '').trim();
    if (segment === '') continue;
    if (!/(?:^|\s)npm\s+(?:-\S+\s+)*(?:ci|install)(?:\s|$)/.test(segment)) continue;
    if (!/(?:^|\s)--ignore-scripts(?:=true)?(?:\s|$)/.test(segment)) {
      offending.push(segment);
    }
  }
  return offending;
}

function findWorkflowPolicyViolations(content: string): readonly string[] {
  const rawLines = content.split(/\r?\n/);
  const lines: string[] = [];
  const runBlocks: { startLine: number; script: string }[] = [];
  let blockScalarIndent: number | undefined;
  let activeRunBlock: { startLine: number; lines: string[] } | undefined;

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? '';
    const trimmed = rawLine.trim();
    const indent = lineIndent(rawLine);
    if (blockScalarIndent !== undefined) {
      if (trimmed === '' || indent > blockScalarIndent) {
        lines.push('');
        if (activeRunBlock !== undefined) {
          activeRunBlock.lines.push(rawLine);
        }
        continue;
      }
      if (activeRunBlock !== undefined) {
        runBlocks.push({ startLine: activeRunBlock.startLine, script: activeRunBlock.lines.join('\n') });
        activeRunBlock = undefined;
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
      if (/^\s*(?:-\s+)?run:\s*[|>][-+]?\s*$/.test(clean)) {
        activeRunBlock = { startLine: i + 1, lines: [] };
      }
      continue;
    }
    const singleRunMatch = /^\s*(?:-\s+)?run:\s*(.+)$/.exec(clean);
    if (singleRunMatch !== null) {
      const rawCmd = (singleRunMatch[1] ?? '').trim();
      const unquoted = rawCmd.replace(/^(['"])(.*)\1$/, '$2');
      runBlocks.push({ startLine: i + 1, script: unquoted });
    }
  }
  if (activeRunBlock !== undefined) {
    runBlocks.push({ startLine: activeRunBlock.startLine, script: activeRunBlock.lines.join('\n') });
  }

  const violations: string[] = [];
  let hasTopLevelPermissions = false;
  let hasTopLevelContentsRead = false;
  let hasTopLevelConcurrency = false;
  let hasTopLevelConcurrencyGroup = false;
  let hasTopLevelConcurrencyCancelInProgress = false;

  for (const runBlock of runBlocks) {
    const offending = findUnignoredNpmInstallCommands(runBlock.script);
    for (const cmd of offending) {
      violations.push(`line ${runBlock.startLine}: npm install/ci command must include --ignore-scripts (${cmd})`);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line === '') continue;

    const concurrencyMatch = /^concurrency:\s*(.*)$/.exec(line);
    if (concurrencyMatch !== null) {
      hasTopLevelConcurrency = true;
      for (let j = i + 1; j < lines.length; j++) {
        const sub = lines[j];
        if (sub === undefined || sub === '') continue;
        if (lineIndent(sub) === 0) break;
        const entry = sub.trim();
        if (/^group:\s*\S+/.test(entry)) {
          hasTopLevelConcurrencyGroup = true;
        }
        if (/^cancel-in-progress:\s*\S+/.test(entry)) {
          hasTopLevelConcurrencyCancelInProgress = true;
        }
      }
      continue;
    }

    if (/^jobs:\s*$/.test(line)) {
      let jobIndent: number | undefined;
      for (let j = i + 1; j < lines.length; j++) {
        const sub = lines[j];
        if (sub === undefined || sub === '') continue;
        const subIndent = lineIndent(sub);
        if (subIndent === 0) break;
        if (jobIndent === undefined) {
          jobIndent = subIndent;
        }
        if (subIndent !== jobIndent) continue;
        const jobMatch = /^([^:\s]+):\s*$/.exec(sub.trim());
        if (jobMatch === null) continue;
        const jobName = jobMatch[1] ?? '';
        let jobPropIndent: number | undefined;
        let hasTimeoutMinutes = false;
        for (let k = j + 1; k < lines.length; k++) {
          const bodyLine = lines[k];
          if (bodyLine === undefined || bodyLine === '') continue;
          const bodyIndent = lineIndent(bodyLine);
          if (bodyIndent <= jobIndent) break;
          if (jobPropIndent === undefined) {
            jobPropIndent = bodyIndent;
          }
          if (bodyIndent !== jobPropIndent) continue;
          const timeoutMatch = /^timeout-minutes:\s*(.*)$/.exec(bodyLine.trim());
          if (timeoutMatch === null) continue;
          hasTimeoutMinutes = true;
          const timeoutValue = (timeoutMatch[1] ?? '').trim();
          if (!/^[1-9]\d*$/.test(timeoutValue)) {
            violations.push(`line ${k + 1}: job "${jobName}" timeout-minutes must be a positive integer (${timeoutValue})`);
          }
        }
        if (!hasTimeoutMinutes) {
          violations.push(`line ${j + 1}: job "${jobName}" must declare a positive numeric timeout-minutes`);
        }
      }
      continue;
    }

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

    const atIndex = target.indexOf('@');
    const actionName = atIndex >= 0 ? target.slice(0, atIndex) : target;
    const actionRef = atIndex >= 0 ? target.slice(atIndex + 1) : '';
    if (NODE20_CHECKED_ACTIONS.has(actionName)) {
      if (DEPRECATED_NODE20_SHAS.has(actionRef)) {
        violations.push(`line ${i + 1}: ${actionName} pins deprecated node20 SHA (${actionRef})`);
      }
      const rawLine = rawLines[i] ?? '';
      const commentMatch = /#(.*)$/.exec(rawLine);
      const versionMatch = commentMatch?.[1] !== undefined ? /\bv(\d+)(?:\.\d+)*\b/i.exec(commentMatch[1]) : null;
      if (versionMatch?.[1] !== undefined && Number(versionMatch[1]) < 5) {
        violations.push(`line ${i + 1}: ${actionName} must not pin version comment below v5 (${versionMatch[0]})`);
      }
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

  if (!hasTopLevelConcurrency) {
    violations.push('missing top-level concurrency block');
  } else {
    if (!hasTopLevelConcurrencyGroup) {
      violations.push('top-level concurrency block must declare group');
    }
    if (!hasTopLevelConcurrencyCancelInProgress) {
      violations.push('top-level concurrency block must declare cancel-in-progress');
    }
  }

  return violations;
}

test('Static workflow security policy: least-privilege permissions, concurrency, timeouts, SHA-pinned node24 actions, --ignore-scripts, and persist-credentials: false', () => {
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

  const validBaseline = [
    'permissions:',
    '  contents: read',
    'concurrency:',
    '  group: ${{ github.workflow }}-${{ github.ref }}',
    "  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
    'jobs:',
    '  t:',
    '    timeout-minutes: 15',
    '    steps:',
    '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    '        with:',
    '          persist-credentials: false',
    '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
    '      - run: npm ci --ignore-scripts',
  ].join('\n');
  assert.deepEqual(findWorkflowPolicyViolations(validBaseline), []);

  const missingPermissions = findWorkflowPolicyViolations(
    validBaseline.replace('permissions:\n  contents: read\n', ''),
  );
  assert.ok(missingPermissions.some((v) => /missing top-level permissions block/.test(v)));

  const writeScope = findWorkflowPolicyViolations(
    validBaseline.replace('  contents: read', '  contents: read\n  packages: write'),
  );
  assert.ok(writeScope.some((v) => /must not grant write scope/.test(v)));

  const floatingTag = findWorkflowPolicyViolations(
    validBaseline.replace(
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      'actions/checkout@v7',
    ),
  );
  assert.ok(floatingTag.some((v) => /40-char lowercase hex SHA/.test(v)));

  const missingPersistFalse = findWorkflowPolicyViolations(
    validBaseline.replace('        with:\n          persist-credentials: false\n', ''),
  );
  assert.ok(missingPersistFalse.some((v) => /persist-credentials: false/.test(v)));

  const missingConcurrency = findWorkflowPolicyViolations(
    validBaseline.replace(
      "concurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}\n",
      '',
    ),
  );
  assert.ok(missingConcurrency.some((v) => /missing top-level concurrency block/.test(v)));

  const missingConcurrencyCancel = findWorkflowPolicyViolations(
    validBaseline.replace("  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}\n", ''),
  );
  assert.ok(missingConcurrencyCancel.some((v) => /concurrency block must declare cancel-in-progress/.test(v)));

  const missingConcurrencyGroup = findWorkflowPolicyViolations(
    validBaseline.replace('  group: ${{ github.workflow }}-${{ github.ref }}\n', ''),
  );
  assert.ok(missingConcurrencyGroup.some((v) => /concurrency block must declare group/.test(v)));

  const missingTimeout = findWorkflowPolicyViolations(
    validBaseline.replace('    timeout-minutes: 15\n', ''),
  );
  assert.ok(missingTimeout.some((v) => /job "t" must declare a positive numeric timeout-minutes/.test(v)));

  const zeroTimeout = findWorkflowPolicyViolations(
    validBaseline.replace('    timeout-minutes: 15', '    timeout-minutes: 0'),
  );
  assert.ok(zeroTimeout.some((v) => /timeout-minutes must be a positive integer/.test(v)));

  const stepOnlyTimeout = findWorkflowPolicyViolations(
    validBaseline
      .replace('    timeout-minutes: 15\n', '')
      .replace('      - run: npm ci --ignore-scripts', '      - run: npm ci --ignore-scripts\n        timeout-minutes: 5'),
  );
  assert.ok(stepOnlyTimeout.some((v) => /job "t" must declare a positive numeric timeout-minutes/.test(v)));

  const unignoredSingleLineNpmCi = findWorkflowPolicyViolations(
    validBaseline.replace('      - run: npm ci --ignore-scripts', '      - run: npm ci'),
  );
  assert.ok(unignoredSingleLineNpmCi.some((v) => /must include --ignore-scripts/.test(v)));

  const unignoredMultiLineNpmInstall = findWorkflowPolicyViolations(
    validBaseline.replace(
      '      - run: npm ci --ignore-scripts',
      '      - run: |\n          echo installing\n          npm install --no-audit',
    ),
  );
  assert.ok(unignoredMultiLineNpmInstall.some((v) => /must include --ignore-scripts/.test(v)));

  const ignoredMultiLineContinuation = findWorkflowPolicyViolations(
    validBaseline.replace(
      '      - run: npm ci --ignore-scripts',
      '      - run: |\n          npm ci \\\n            --ignore-scripts',
    ),
  );
  assert.deepEqual(ignoredMultiLineContinuation, []);

  const deprecatedCheckoutSha = findWorkflowPolicyViolations(
    validBaseline.replace(
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      'actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
    ),
  );
  assert.ok(deprecatedCheckoutSha.some((v) => /actions\/checkout pins deprecated node20 SHA/.test(v)));

  const deprecatedSetupNodeSha = findWorkflowPolicyViolations(
    validBaseline.replace(
      'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
    ),
  );
  assert.ok(deprecatedSetupNodeSha.some((v) => /actions\/setup-node pins deprecated node20 SHA/.test(v)));

  const deprecatedVersionComment = findWorkflowPolicyViolations(
    validBaseline.replace(
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v4.4.0',
    ),
  );
  assert.ok(deprecatedVersionComment.some((v) => /must not pin version comment below v5/.test(v)));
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
    const initialLockText = readFileSync(lockFile, 'utf8');
    assert.equal(initialLockText.endsWith('\n'), true);
    const lockObj = JSON.parse(initialLockText) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lockObj), ['verdict', 'subjects', 'actions', 'environment', 'invariants', 'faults']);
    assert.equal(lockObj['verdict'], 'verified');
    assert.deepEqual(lockObj['subjects'], { counter: ['inc'] });
    assert.deepEqual(lockObj['actions'], ['step']);
    assert.deepEqual(lockObj['environment'], []);
    assert.deepEqual(lockObj['invariants'], { bounded: 'n never exceeds 2' });
    assert.deepEqual(lockObj['faults'], { jump: { bounded: 1 } });
    assert.equal('steps' in lockObj, false);
    assert.equal('reachable' in lockObj, false);
    assert.equal('hasBound' in lockObj, false);
    assert.equal('hasTerminal' in lockObj, false);
    assert.equal('maxStates' in lockObj, false);
    assert.equal(initialLockText, JSON.stringify(lockObj, null, 2) + '\n');

    const checked = runCli(['check'], dir);
    assert.equal(checked.status, 0, checked.stderr);
    const coverage = (output: string): unknown => {
      const line = output.split('\n').find((entry) => entry.startsWith('EXPLORATION '));
      assert.ok(line, output);
      return JSON.parse(line.slice('EXPLORATION '.length));
    };
    const full = {
      file: 'counter.model.ts',
      verdict: 'verified',
      states: 3,
      edges: 2,
      truncatedByBound: 0,
      maxShortestSteps: 2,
      faults: { jump: { bounded: 1 } },
    };
    assert.deepEqual(coverage(written.stdout), full);
    assert.deepEqual(coverage(checked.stdout), full);
    const original = readFileSync(modelFile, 'utf8');
    writeFileSync(modelFile, original.replace('w.n < 2', 'w.n < 1').replace('w.n === 2', 'w.n === 1'));
    const shorter = runCli(['check'], dir);
    assert.equal(shorter.status, 0, shorter.stderr);
    assert.deepEqual(coverage(shorter.stdout), { ...full, states: 2, edges: 1, maxShortestSteps: 1 });
    assert.equal(readFileSync(lockFile, 'utf8'), initialLockText);
    writeFileSync(modelFile, original);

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
      'verdict',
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
    assert.deepEqual(richLockObj['faults'], { jump: { bounded: 1, done: 0, smallJump: 1 } });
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

    const duckOnlyFile = join(dir, 'duck-only.model.ts');
    writeFileSync(
      duckOnlyFile,
      [
        'export const duckFakeModel = { spec: { subjects: {}, init: [], actions: {}, invariants: {}, faults: {} } };',
        '',
      ].join('\n'),
      'utf8',
    );
    const duckOnlyRes = runCli(['check', duckOnlyFile], dir);
    assert.equal(duckOnlyRes.status, 2);
    assert.match(duckOnlyRes.stderr, /no exported statewalk model found/);
    rmSync(duckOnlyFile);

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

test('CLI relative specifier resolution matrix covers dot-segmented files, directory barrels, extensionless JS, suffixes, TS-before-JS precedence, and exit 2 failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-resolve-matrix-'));
  try {
    mkdirSync(join(dir, 'nested'), { recursive: true });
    mkdirSync(join(dir, 'sub'), { recursive: true });
    mkdirSync(join(dir, 'v1.0'), { recursive: true });
    mkdirSync(join(dir, 'dual-dir'), { recursive: true });

    const tsInc = 'export function inc(n: number): number {\n  return n + 1;\n}\n';
    const jsInc = 'export function inc(n) {\n  return n + 1;\n}\n';
    const cjsInc = 'exports.inc = function inc(n) {\n  return n + 1;\n};\n';
    const ctsInc = 'exports.inc = function inc(n: number): number {\n  return n + 1;\n};\n';
    const jsBadInc = 'export function inc(n) {\n  return n + 100;\n}\n';

    writeFileSync(join(dir, 'prod.ts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'mod.mts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'mod.cts'), ctsInc, 'utf8');
    writeFileSync(join(dir, 'auth.service.ts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'index.ts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'sub', 'index.ts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'v1.0', 'index.ts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'js-helper.js'), jsInc, 'utf8');
    writeFileSync(join(dir, 'mjs-helper.mjs'), jsInc, 'utf8');
    writeFileSync(join(dir, 'cjs-helper.cjs'), cjsInc, 'utf8');
    writeFileSync(join(dir, 'dual.ts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'dual.js'), jsBadInc, 'utf8');
    writeFileSync(join(dir, 'dual-dir', 'index.ts'), tsInc, 'utf8');
    writeFileSync(join(dir, 'dual-dir', 'index.js'), jsBadInc, 'utf8');
    writeFileSync(join(dir, 'missing.ts.ts'), tsInc, 'utf8');

    const cases: readonly {
      readonly name: string;
      readonly modelRelPath: string;
      readonly specifier: string;
      readonly expectedStatus: 0 | 2;
    }[] = [
      { name: 'extensionless TS', modelRelPath: 'c1.model.ts', specifier: './prod', expectedStatus: 0 },
      { name: 'NodeNext .js to .ts', modelRelPath: 'c2.model.ts', specifier: './prod.js', expectedStatus: 0 },
      { name: 'NodeNext .mjs to .mts', modelRelPath: 'c3.model.ts', specifier: './mod.mjs', expectedStatus: 0 },
      { name: 'NodeNext .cjs to .cts', modelRelPath: 'c4.model.ts', specifier: './mod.cjs', expectedStatus: 0 },
      { name: 'dot-segmented TS filename', modelRelPath: 'c5.model.ts', specifier: './auth.service', expectedStatus: 0 },
      { name: 'dot-segmented TS filename with query', modelRelPath: 'c6.model.ts', specifier: './auth.service?v=1', expectedStatus: 0 },
      { name: 'dot-segmented TS filename with hash', modelRelPath: 'c7.model.ts', specifier: './auth.service#frag', expectedStatus: 0 },
      { name: 'NodeNext .js with query', modelRelPath: 'c8.model.ts', specifier: './prod.js?v=1', expectedStatus: 0 },
      { name: 'bare dot directory barrel', modelRelPath: 'c9.model.ts', specifier: '.', expectedStatus: 0 },
      { name: 'parent dot-dot directory barrel', modelRelPath: 'nested/c10.model.ts', specifier: '..', expectedStatus: 0 },
      { name: 'nested directory barrel', modelRelPath: 'c11.model.ts', specifier: './sub', expectedStatus: 0 },
      { name: 'trailing-slash directory barrel', modelRelPath: 'c12.model.ts', specifier: './sub/', expectedStatus: 0 },
      { name: 'dotted directory barrel', modelRelPath: 'c13.model.ts', specifier: './v1.0', expectedStatus: 0 },
      { name: 'dotted directory trailing-slash barrel', modelRelPath: 'c14.model.ts', specifier: './v1.0/', expectedStatus: 0 },
      { name: 'extensionless .js module', modelRelPath: 'c15.model.ts', specifier: './js-helper', expectedStatus: 0 },
      { name: 'extensionless .mjs module', modelRelPath: 'c16.model.ts', specifier: './mjs-helper', expectedStatus: 0 },
      { name: 'extensionless .cjs module', modelRelPath: 'c17.model.ts', specifier: './cjs-helper', expectedStatus: 0 },
      { name: 'TS-before-JS file precedence', modelRelPath: 'c18.model.ts', specifier: './dual', expectedStatus: 0 },
      { name: 'TS-before-JS directory index precedence', modelRelPath: 'c19.model.ts', specifier: './dual-dir/', expectedStatus: 0 },
      { name: 'missing relative module', modelRelPath: 'c20.model.ts', specifier: './missing', expectedStatus: 2 },
      { name: 'explicit .ts typo', modelRelPath: 'c21.model.ts', specifier: './missing.ts', expectedStatus: 2 },
      { name: 'uninstalled bare package', modelRelPath: 'c22.model.ts', specifier: 'nonexistent-pkg-statewalk-test', expectedStatus: 2 },
    ];

    for (const tc of cases) {
      const modelFile = join(dir, tc.modelRelPath);
      writeFileSync(
        modelFile,
        [
          `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
          `import * as prodMod from ${JSON.stringify(tc.specifier)};`,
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

      if (tc.expectedStatus === 0) {
        const writeRes = runCli(['check', modelFile, '--write'], dir);
        assert.equal(writeRes.status, 0, `${tc.name} (--write): ${writeRes.stderr}`);
        const checkRes = runCli(['check', modelFile], dir);
        assert.equal(checkRes.status, 0, `${tc.name} (check): ${checkRes.stderr}`);
      } else {
        const failRes = runCli(['check', modelFile], dir);
        assert.equal(failRes.status, 2, `${tc.name}: expected exit 2, got ${failRes.status}\n${failRes.stderr}`);
        assert.match(failRes.stderr, /FAIL .*: failed to import/, `${tc.name}: ${failRes.stderr}`);
      }
    }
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
    cpSync(resolve(REPO_ROOT, 'tsconfig.lib.json'), join(buildDir, 'tsconfig.lib.json'));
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
      ['LICENSE', 'README.md', 'dist/brand.js', 'dist/cli.js', 'dist/index.d.ts', 'dist/index.js', 'package.json'],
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

    const prodFile = join(consumerDir, 'prod.ts');
    writeFileSync(
      prodFile,
      ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
      'utf8',
    );

    const typecheckFile = join(consumerDir, 'typecheck-consumer.ts');
    writeFileSync(
      typecheckFile,
      [
        'import { check, model, replay, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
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
        '--erasableSyntaxOnly',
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

    const modelFile = join(consumerDir, 'multi-export.model.ts');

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
      [
        '--input-type=module',
        '-e',
        'import * as sw from "statewalk"; const keys = Object.keys(sw).sort(); if (JSON.stringify(keys) !== JSON.stringify(["check","model","replay","uses"])) process.exit(1); if (!keys.every((k) => typeof sw[k] === "function")) process.exit(1);',
      ],
      consumerDir,
    );
    assert.equal(importSmoke.status, 0, importSmoke.stderr);

    const blockedBrandImport = runCmd(
      execPath,
      [
        '--input-type=module',
        '-e',
        'try { await import("statewalk/brand"); process.exit(1); } catch (err) { if (err?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") process.exit(2); }',
      ],
      consumerDir,
    );
    assert.equal(blockedBrandImport.status, 0, blockedBrandImport.stderr);

    const binPath = join(consumerDir, 'node_modules', '.bin', 'statewalk');
    const writeRes = runCmd(binPath, ['check', '--write'], consumerDir);
    assert.equal(writeRes.status, 0, writeRes.stderr);

    const checkRes = runCmd(binPath, ['check'], consumerDir);
    assert.equal(checkRes.status, 0, checkRes.stderr);

    const resolverDir = join(consumerDir, 'resolver-smoke');
    mkdirSync(resolverDir, { recursive: true });
    writeFileSync(
      join(resolverDir, 'auth.service.ts'),
      'export function inc(n: number): number {\n  return n + 1;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(resolverDir, 'index.ts'),
      'export function bump(n: number): number {\n  return n + 1;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(resolverDir, 'js-helper.js'),
      'export function step(n) {\n  return n + 1;\n}\n',
      'utf8',
    );
    const resolverModel = join(resolverDir, 'bundler-imports.model.ts');
    writeFileSync(
      resolverModel,
      [
        'import { model, uses } from "statewalk";',
        'import * as authMod from "./auth.service";',
        'import * as barrelMod from ".";',
        'import * as jsMod from "./js-helper";',
        'const auth = uses(authMod);',
        'const barrel = uses(barrelMod);',
        'const jsHelper = uses(jsMod);',
        'export default model({',
        '  subjects: { auth, barrel, jsHelper },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    viaAuth: {',
        '      when: (w) => w.n === 0,',
        '      next: (w) => ({ n: auth.inc(w.n) }),',
        '    },',
        '    viaBarrel: {',
        '      when: (w) => w.n === 1,',
        '      next: (w) => ({ n: barrel.bump(w.n) }),',
        '    },',
        '    viaJs: {',
        '      when: (w) => w.n === 2,',
        '      next: (w) => ({ n: jsHelper.step(w.n) }),',
        '    },',
        '  },',
        '  invariants: {',
        '    bounded: { claim: "n never exceeds 3", holds: (w) => w.n <= 3 },',
        '  },',
        '  terminal: (w) => w.n === 3,',
        '  faults: {',
        '    jump: { swap: { "auth.inc": (n: number) => n + 5 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const packResolverWrite = runCmd(binPath, ['check', resolverModel, '--write'], consumerDir);
    assert.equal(packResolverWrite.status, 0, packResolverWrite.stderr);
    const packResolverCheck = runCmd(binPath, ['check', resolverModel], consumerDir);
    assert.equal(packResolverCheck.status, 0, packResolverCheck.stderr);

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

    const zeroMutationScript = [
      'import assert from "node:assert/strict";',
      'import { check, model, replay, uses } from "statewalk";',
      'import * as prodMod from "./prod.ts";',
      'const origDate = globalThis.Date;',
      'const origDateNow = Date.now;',
      'const origMathRandom = Math.random;',
      'const origPerfNow = performance.now;',
      'const origRandomUUID = crypto.randomUUID;',
      'const origGetRandomValues = crypto.getRandomValues;',
      'const prod = uses(prodMod);',
      'let observed = 0;',
      'const assertUntouched = () => {',
      '  assert.equal(globalThis.Date, origDate);',
      '  assert.equal(Date.now, origDateNow);',
      '  assert.equal(Math.random, origMathRandom);',
      '  assert.equal(performance.now, origPerfNow);',
      '  assert.equal(crypto.randomUUID, origRandomUUID);',
      '  assert.equal(crypto.getRandomValues, origGetRandomValues);',
      '  observed += 1;',
      '};',
      'const m = model({',
      '  subjects: { counter: prod },',
      '  init: [{ n: 0 }],',
      '  actions: { step: { when: (w) => w.n < 2, next: (w) => { assertUntouched(); return { n: prod.inc(w.n) }; } } },',
      '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
      '  terminal: (w) => w.n === 2,',
      '  faults: { jump: { swap: { "counter.inc": (n) => n + 5 }, breaks: ["bounded"] } },',
      '});',
      'const res = check(m);',
      'assert.equal(res.verdict, "verified");',
      'const rep = replay(m, res.faults["jump"].violations["bounded"].trace);',
      'assert.equal(rep.status, "violated");',
      'assert.ok(observed > 0);',
    ].join('\n');
    const packZeroMutRes = runCmd(execPath, ['--input-type=module', '-e', zeroMutationScript], consumerDir);
    assert.equal(packZeroMutRes.status, 0, packZeroMutRes.stderr);

    const packBypassCases: readonly { readonly name: string; readonly stmt: string }[] = [
      { name: 'coarse-clock', stmt: 'void Math.floor(Date.now() / 60_000);' },
      { name: 'date-proto-ctor', stmt: 'void (Date.prototype.constructor as () => string)();' },
      { name: 'perf-proto-now', stmt: 'void Object.getPrototypeOf(performance).now.call(performance);' },
      { name: 'crypto-proto-uuid', stmt: 'void Object.getPrototypeOf(crypto).randomUUID.call(crypto);' },
      { name: 'process-hrtime-bigint', stmt: 'void process.hrtime.bigint();' },
      { name: 'process-uptime', stmt: 'void process.uptime();' },
    ];
    for (const bypass of packBypassCases) {
      const bypassModel = join(consumerDir, `${bypass.name}.model.ts`);
      const bypassLock = join(consumerDir, `${bypass.name}.model.lock.json`);
      writeFileSync(
        bypassModel,
        [
          'import { model, uses } from "statewalk";',
          'import * as prodMod from "./prod";',
          'const prod = uses(prodMod);',
          'export default model({',
          '  subjects: { counter: prod },',
          '  init: [{ n: 0 }],',
          '  actions: {',
          '    step: {',
          '      when: (w) => w.n < 2,',
          `      next: (w) => { ${bypass.stmt} return { n: prod.inc(w.n) }; },`,
          '    },',
          '  },',
          '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
          '  terminal: (w) => w.n === 2,',
          '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] } },',
          '});',
          '',
        ].join('\n'),
        'utf8',
      );
      const packBypassRes = runCmd(binPath, ['check', '--write', bypassModel], consumerDir);
      assert.equal(packBypassRes.status, 1, `${bypass.name}: ${packBypassRes.stdout}`);
      assert.match(packBypassRes.stderr, /\[determinism\]/, `${bypass.name}: ${packBypassRes.stderr}`);
      assert.equal(existsSync(bypassLock), false, `${bypass.name}: lockfile must not be written`);
    }
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('Core library check() and replay() leave all six globalThis descriptors untouched before, during, and after execution', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-zero-patch-'));
  try {
    const prodFile = join(dir, 'prod.ts');
    writeFileSync(prodFile, ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'), 'utf8');
    const prodUrl = new URL(`file://${prodFile}`).href;
    const script = [
      'import assert from "node:assert/strict";',
      `import { check, model, replay, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
      `import * as prodMod from ${JSON.stringify(prodUrl)};`,
      'const snapshot = () => ({',
      '  dateVal: globalThis.Date,',
      '  dateDesc: Object.getOwnPropertyDescriptor(globalThis, "Date"),',
      '  dateNowVal: Date.now,',
      '  dateNowDesc: Object.getOwnPropertyDescriptor(Date, "now"),',
      '  mathRandomVal: Math.random,',
      '  mathRandomDesc: Object.getOwnPropertyDescriptor(Math, "random"),',
      '  perfNowVal: performance.now,',
      '  perfNowDesc: Object.getOwnPropertyDescriptor(performance, "now"),',
      '  randomUUIDVal: crypto.randomUUID,',
      '  randomUUIDDesc: Object.getOwnPropertyDescriptor(crypto, "randomUUID"),',
      '  getRandomValuesVal: crypto.getRandomValues,',
      '  getRandomValuesDesc: Object.getOwnPropertyDescriptor(crypto, "getRandomValues"),',
      '});',
      'const before = snapshot();',
      'const assertSame = () => {',
      '  const now = snapshot();',
      '  assert.equal(now.dateVal, before.dateVal);',
      '  assert.deepEqual(now.dateDesc, before.dateDesc);',
      '  assert.equal(now.dateNowVal, before.dateNowVal);',
      '  assert.deepEqual(now.dateNowDesc, before.dateNowDesc);',
      '  assert.equal(now.mathRandomVal, before.mathRandomVal);',
      '  assert.deepEqual(now.mathRandomDesc, before.mathRandomDesc);',
      '  assert.equal(now.perfNowVal, before.perfNowVal);',
      '  assert.deepEqual(now.perfNowDesc, before.perfNowDesc);',
      '  assert.equal(now.randomUUIDVal, before.randomUUIDVal);',
      '  assert.deepEqual(now.randomUUIDDesc, before.randomUUIDDesc);',
      '  assert.equal(now.getRandomValuesVal, before.getRandomValuesVal);',
      '  assert.deepEqual(now.getRandomValuesDesc, before.getRandomValuesDesc);',
      '};',
      'const prod = uses(prodMod);',
      'let checks = 0;',
      'const m = model({',
      '  subjects: { counter: prod },',
      '  init: [{ n: 0 }],',
      '  actions: {',
      '    step: {',
      '      when: (w) => { assertSame(); checks += 1; return w.n < 2; },',
      '      next: (w) => { assertSame(); checks += 1; return { n: prod.inc(w.n) }; },',
      '    },',
      '  },',
      '  invariants: { bounded: { claim: "n <= 2", holds: (w) => { assertSame(); return w.n <= 2; } } },',
      '  terminal: (w) => { assertSame(); return w.n === 2; },',
      '  faults: { jump: { swap: { "counter.inc": (n) => n + 5 }, breaks: ["bounded"] } },',
      '});',
      'const res = check(m);',
      'assert.equal(res.verdict, "verified");',
      'assertSame();',
      'const rep = replay(m, res.faults["jump"].violations["bounded"].trace);',
      'assert.equal(rep.status, "violated");',
      'assertSame();',
      'assert.ok(checks > 0);',
    ].join('\n');
    const out = runCmd(execPath, ['--input-type=module', '-e', script], dir);
    assert.equal(out.status, 0, out.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Locked globals: core library succeeds with zero mutation while CLI fails closed with exit code 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-locked-globals-'));
  try {
    const prodFile = join(dir, 'prod.ts');
    const modelFile = join(dir, 'counter.model.ts');
    writeFileSync(prodFile, ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'), 'utf8');
    writeFileSync(
      modelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 2, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
        '  terminal: (w) => w.n === 2,',
        '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] } },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const writeLockRes = runCli(['check', '--write'], dir);
    assert.equal(writeLockRes.status, 0, writeLockRes.stderr);

    const descriptorGuardBody = [
      'const __perfProto = Object.getPrototypeOf(globalThis.performance);',
      'const __cryptoProto = Object.getPrototypeOf(globalThis.crypto);',
      'const __origHrtime = process.hrtime;',
      'const __targets = [',
      '  [globalThis, "Date"],',
      '  [Date, "now"],',
      '  [Date.prototype, "constructor"],',
      '  [Math, "random"],',
      '  [globalThis.performance, "now"],',
      '  [globalThis.performance, "mark"],',
      '  [globalThis.performance, "measure"],',
      '  [globalThis.performance, "timeOrigin"],',
      '  [globalThis.performance, "eventLoopUtilization"],',
      '  [globalThis.performance, "nodeTiming"],',
      '  [__perfProto, "now"],',
      '  [__perfProto, "mark"],',
      '  [__perfProto, "measure"],',
      '  [__perfProto, "timeOrigin"],',
      '  [__perfProto, "eventLoopUtilization"],',
      '  [__perfProto, "nodeTiming"],',
      '  [globalThis.crypto, "randomUUID"],',
      '  [globalThis.crypto, "getRandomValues"],',
      '  [__cryptoProto, "randomUUID"],',
      '  [__cryptoProto, "getRandomValues"],',
      '  [process, "hrtime"],',
      '  [__origHrtime, "bigint"],',
      '  [process, "uptime"],',
      '  [process, "cpuUsage"],',
      '  [process, "resourceUsage"],',
      '];',
      'const __before = __targets.map(([obj, key]) => Object.getOwnPropertyDescriptor(obj, key));',
      'const __sameDesc = (a, b) => {',
      '  if (a === undefined || b === undefined) return a === b;',
      '  return a.configurable === b.configurable && a.enumerable === b.enumerable && a.writable === b.writable && a.value === b.value && a.get === b.get && a.set === b.set;',
      '};',
      'process.on("exit", () => {',
      '  for (let i = 0; i < __targets.length; i += 1) {',
      '    const [obj, key] = __targets[i];',
      '    const after = Object.getOwnPropertyDescriptor(obj, key);',
      '    if (!__sameDesc(__before[i], after)) {',
      '      process.stderr.write(`PARTIAL_PATCH_LEAK:${key}\\n`);',
      '      process.exitCode = 99;',
      '      return;',
      '    }',
      '  }',
      '});',
    ].join('\n');

    const passRestoreUrl = `data:text/javascript,${encodeURIComponent(descriptorGuardBody)}`;
    const passRestoreRes = runCmd(execPath, ['--import', passRestoreUrl, CLI_PATH, 'check', modelFile], dir);
    assert.equal(passRestoreRes.status, 0, passRestoreRes.stderr);
    assert.doesNotMatch(passRestoreRes.stderr, /PARTIAL_PATCH_LEAK/);

    const failModelFile = join(dir, 'fail-restore.model.ts');
    writeFileSync(
      failModelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 2, next: (w) => { void performance.timeOrigin; return { n: prod.inc(w.n) }; } } },',
        '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
        '  terminal: (w) => w.n === 2,',
        '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] } },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const failRestoreRes = runCmd(execPath, ['--import', passRestoreUrl, CLI_PATH, 'check', failModelFile], dir);
    assert.equal(failRestoreRes.status, 1, failRestoreRes.stderr);
    assert.match(failRestoreRes.stderr, /\[determinism\]/);
    assert.doesNotMatch(failRestoreRes.stderr, /PARTIAL_PATCH_LEAK/);

    const lockSnippets: readonly { readonly name: string; readonly code: string }[] = [
      {
        name: 'locked crypto.randomUUID',
        code: 'Object.defineProperty(globalThis.crypto, "randomUUID", { value: globalThis.crypto.randomUUID.bind(globalThis.crypto), writable: false, configurable: false });',
      },
      {
        name: 'getter-only performance.now',
        code: 'const origPerfNow = globalThis.performance.now.bind(globalThis.performance); Object.defineProperty(globalThis.performance, "now", { get: () => origPerfNow, configurable: false });',
      },
      {
        name: 'locked globalThis.Date',
        code: 'Object.defineProperty(globalThis, "Date", { value: globalThis.Date, writable: false, configurable: false });',
      },
      {
        name: 'locked Date.prototype.constructor',
        code: 'Object.defineProperty(Date.prototype, "constructor", { value: Date, writable: false, configurable: false });',
      },
      {
        name: 'locked Performance.prototype.now',
        code: 'const perfProto = Object.getPrototypeOf(globalThis.performance); Object.defineProperty(perfProto, "now", { value: perfProto.now, writable: false, configurable: false });',
      },
      {
        name: 'locked Performance.prototype.timeOrigin',
        code: 'const perfProto = Object.getPrototypeOf(globalThis.performance); const origDesc = Object.getOwnPropertyDescriptor(perfProto, "timeOrigin"); Object.defineProperty(perfProto, "timeOrigin", { get: origDesc.get, configurable: false });',
      },
      {
        name: 'locked Crypto.prototype.randomUUID',
        code: 'const cryptoProto = Object.getPrototypeOf(globalThis.crypto); Object.defineProperty(cryptoProto, "randomUUID", { value: cryptoProto.randomUUID, writable: false, configurable: false });',
      },
      {
        name: 'locked process.hrtime',
        code: 'Object.defineProperty(process, "hrtime", { value: process.hrtime, writable: false, configurable: false });',
      },
    ];

    const prodUrl = new URL(`file://${prodFile}`).href;
    for (const item of lockSnippets) {
      const libScript = [
        item.code,
        'import assert from "node:assert/strict";',
        `import { check, model, replay, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        `import * as prodMod from ${JSON.stringify(prodUrl)};`,
        'const prod = uses(prodMod);',
        'const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { when: (w) => w.n < 2, next: (w) => ({ n: prod.inc(w.n) }) } },',
        '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
        '  terminal: (w) => w.n === 2,',
        '  faults: { jump: { swap: { "counter.inc": (n) => n + 5 }, breaks: ["bounded"] } },',
        '});',
        'const res = check(m);',
        'assert.equal(res.verdict, "verified");',
        'const rep = replay(m, res.faults["jump"].violations["bounded"].trace);',
        'assert.equal(rep.status, "violated");',
      ].join('\n');
      const libRes = runCmd(execPath, ['--input-type=module', '-e', libScript], dir);
      assert.equal(libRes.status, 0, `${item.name} core library failed: ${libRes.stderr}`);

      const rollbackGuard = [item.code, descriptorGuardBody].join('\n');
      const preloadUrl = `data:text/javascript,${encodeURIComponent(rollbackGuard)}`;
      const cliRes = runCmd(execPath, ['--import', preloadUrl, CLI_PATH, 'check', modelFile], dir);
      assert.equal(cliRes.status, 1, `${item.name} CLI must fail closed with exit code 1, got ${cliRes.status}`);
      assert.match(cliRes.stderr, /\[determinism\]/, `${item.name} CLI stderr must report determinism failure`);
      assert.doesNotMatch(cliRes.stderr, /PARTIAL_PATCH_LEAK/, `${item.name} CLI leaked partial global patches`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI statewalk check rejects ambient clock and RNG calls including coarse clocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-cli-clock-rng-'));
  try {
    const prodFile = join(dir, 'prod.ts');
    writeFileSync(prodFile, ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'), 'utf8');

    const cases: readonly { readonly name: string; readonly stmt: string }[] = [
      { name: 'date-now', stmt: 'void Date.now();' },
      { name: 'new-date', stmt: 'void new Date().getTime();' },
      { name: 'date-call-number', stmt: 'void (Date as unknown as (v: number) => string)(0);' },
      { name: 'date-call-string', stmt: 'void (Date as unknown as (v: string) => string)("2025-01-01");' },
      { name: 'date-proto-ctor', stmt: 'void (Date.prototype.constructor as () => string)();' },
      { name: 'new-date-proto-ctor', stmt: 'void new (Date.prototype.constructor as DateConstructor)().getTime();' },
      { name: 'new-date-instance-ctor', stmt: 'void new (new Date(0).constructor as DateConstructor)().getTime();' },
      { name: 'coarse-clock', stmt: 'void Math.floor(Date.now() / 60_000);' },
      { name: 'math-random', stmt: 'void Math.random();' },
      { name: 'crypto-uuid', stmt: 'void crypto.randomUUID();' },
      { name: 'crypto-random-values', stmt: 'void crypto.getRandomValues(new Uint8Array(4));' },
      { name: 'crypto-proto-uuid', stmt: 'void Object.getPrototypeOf(crypto).randomUUID.call(crypto);' },
      { name: 'crypto-proto-random-values', stmt: 'void Object.getPrototypeOf(crypto).getRandomValues.call(crypto, new Uint8Array(4));' },
      { name: 'perf-now', stmt: 'void performance.now();' },
      { name: 'perf-proto-now', stmt: 'void Object.getPrototypeOf(performance).now.call(performance);' },
      { name: 'perf-mark', stmt: 'void performance.mark("m");' },
      { name: 'perf-measure', stmt: 'void performance.measure("m");' },
      { name: 'perf-time-origin', stmt: 'void performance.timeOrigin;' },
      { name: 'perf-elu', stmt: 'void (performance as unknown as { eventLoopUtilization: () => unknown }).eventLoopUtilization();' },
      { name: 'perf-node-timing', stmt: 'void (performance as unknown as { nodeTiming: unknown }).nodeTiming;' },
      { name: 'process-hrtime', stmt: 'void process.hrtime();' },
      { name: 'process-hrtime-bigint', stmt: 'void process.hrtime.bigint();' },
      { name: 'process-uptime', stmt: 'void process.uptime();' },
      { name: 'process-cpu-usage', stmt: 'void process.cpuUsage();' },
      { name: 'process-resource-usage', stmt: 'void process.resourceUsage();' },
    ];

    for (const c of cases) {
      const modelFile = join(dir, `${c.name}.model.ts`);
      const lockFile = join(dir, `${c.name}.model.lock.json`);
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
          `      next: (w) => { ${c.stmt} return { n: prod.inc(w.n) }; },`,
          '    },',
          '  },',
          '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
          '  terminal: (w) => w.n === 2,',
          '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] } },',
          '});',
          '',
        ].join('\n'),
        'utf8',
      );
      const res = runCli(['check', '--write', modelFile], dir);
      assert.equal(res.status, 1, `${c.name}: expected exit 1, got ${res.status}`);
      assert.match(res.stderr, /\[determinism\]/, `${c.name}: expected [determinism] in stderr`);
      assert.equal(existsSync(lockFile), false, `${c.name}: lockfile must not be written`);
    }

    const fixedDateModel = join(dir, 'fixed-date.model.ts');
    writeFileSync(
      fixedDateModel,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0, iso: "" }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < 2,',
        '      next: (w) => ({ n: prod.inc(w.n), iso: new (new Date(0).constructor as DateConstructor)(0).toISOString() }),',
        '    },',
        '  },',
        '  invariants: { bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
        '  terminal: (w) => w.n === 2,',
        '  faults: { jump: { swap: { "counter.inc": (n: number) => n + 5 }, breaks: ["bounded"] } },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const fixedDateRes = runCli(['check', fixedDateModel, '--write'], dir);
    assert.equal(fixedDateRes.status, 0, fixedDateRes.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI lockfile detects verified to verified_within_bound degradation and sorts mixed-case keys identically across locales', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-verdict-locale-'));
  try {
    const prodFile = join(dir, 'prod.ts');
    const modelFile = join(dir, 'bound.model.ts');
    const lockFile = join(dir, 'bound.model.lock.json');

    writeFileSync(
      prodFile,
      ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
      'utf8',
    );

    const modelSource = (boundLimit: number): string =>
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      next: (w) => ({ n: w.n < 3 ? prod.inc(w.n) : 3 }),',
        '    },',
        '    reset: {',
        '      when: (w) => w.n > 0,',
        '      next: () => ({ n: 0 }),',
        '    },',
        '  },',
        '  invariants: {',
        '    a_inv: { claim: "n stays non-negative", holds: (w) => w.n >= 0 },',
        '    B_inv: { claim: "n is an integer", holds: (w) => Number.isInteger(w.n) },',
        '  },',
        `  bound: (w) => w.n <= ${boundLimit},`,
        '  faults: {',
        '    neg: { swap: { "counter.inc": () => -1 }, breaks: ["a_inv"] },',
        '    frac: { swap: { "counter.inc": (n: number) => n + 0.5 }, breaks: ["B_inv"] },',
        '  },',
        '});',
        '',
      ].join('\n');

    writeFileSync(modelFile, modelSource(3), 'utf8');

    const writeEn = runCli(['check', '--write'], dir, { LC_ALL: 'en_US.UTF-8' });
    assert.equal(writeEn.status, 0, writeEn.stderr);
    const lockEn = readFileSync(lockFile, 'utf8');

    const writeC = runCli(['check', '--write'], dir, { LC_ALL: 'C' });
    assert.equal(writeC.status, 0, writeC.stderr);
    const lockC = readFileSync(lockFile, 'utf8');

    assert.equal(lockEn, lockC);
    const parsedVerified = JSON.parse(lockEn) as {
      readonly verdict?: unknown;
      readonly invariants: Record<string, string>;
    };
    assert.equal(parsedVerified.verdict, 'verified');
    assert.deepEqual(Object.keys(parsedVerified.invariants), ['B_inv', 'a_inv']);

    writeFileSync(modelFile, modelSource(2), 'utf8');
    const degradedCheck = runCli(['check'], dir);
    assert.equal(degradedCheck.status, 1);

    const writeBounded = runCli(['check', '--write'], dir);
    assert.equal(writeBounded.status, 0, writeBounded.stderr);
    const parsedBounded = JSON.parse(readFileSync(lockFile, 'utf8')) as {
      readonly verdict?: unknown;
    };
    assert.equal(parsedBounded.verdict, 'verified_within_bound');
    assert.equal(runCli(['check'], dir).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI lockfile always emits environment and records deterministic shortest counterexample step counts per fault property', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-lock-visibility-'));
  try {
    const prodFile = join(dir, 'prod.ts');
    const modelFile = join(dir, 'steps.model.ts');
    const lockFile = join(dir, 'steps.model.lock.json');

    writeFileSync(
      prodFile,
      [
        'export function nextPhase(phase: number): number {',
        '  return phase + 1;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const buildModelSource = (faultSwap: string, includeEnv: boolean): string =>
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { flow: prod },',
        '  init: [{ phase: 0 }],',
        '  actions: {',
        '    advance: {',
        '      when: (w) => w.phase < 2,',
        '      next: (w) => ({ phase: prod.nextPhase(w.phase) }),',
        '    },',
        '  },',
        ...(includeEnv
          ? [
              '  environment: {',
              '    crashReset: {',
              '      when: (w) => w.phase === 1,',
              '      next: () => ({ phase: 0 }),',
              '    },',
              '  },',
            ]
          : []),
        '  invariants: {',
        '    safe: { claim: "phase never exceeds 2", holds: (w) => w.phase <= 2 },',
        '  },',
        '  terminal: (w) => w.phase === 2,',
        '  faults: {',
        `    overshoot: { swap: { "flow.nextPhase": ${faultSwap} }, breaks: ["safe"] },`,
        '  },',
        '});',
        '',
      ].join('\n');

    writeFileSync(modelFile, buildModelSource('(p: number) => (p === 1 ? 3 : p + 1)', false), 'utf8');
    const writeTwoStep = runCli(['check', '--write'], dir);
    assert.equal(writeTwoStep.status, 0, writeTwoStep.stderr);

    const twoStepLock = JSON.parse(readFileSync(lockFile, 'utf8')) as {
      readonly verdict: string;
      readonly environment: readonly string[];
      readonly faults: Record<string, Record<string, number>>;
    };
    assert.equal(twoStepLock.verdict, 'verified');
    assert.deepEqual(twoStepLock.environment, []);
    assert.deepEqual(twoStepLock.faults, { overshoot: { safe: 2 } });

    writeFileSync(modelFile, buildModelSource('() => 3', false), 'utf8');
    const stepCountDrift = runCli(['check'], dir);
    assert.equal(stepCountDrift.status, 1);
    assert.match(stepCountDrift.stderr, /^- {7}"safe": 2$/m);
    assert.match(stepCountDrift.stderr, /^\+ {7}"safe": 1$/m);

    writeFileSync(modelFile, buildModelSource('(p: number) => (p === 1 ? 3 : p + 1)', true), 'utf8');
    const writeWithEnv = runCli(['check', '--write'], dir);
    assert.equal(writeWithEnv.status, 0, writeWithEnv.stderr);

    const envLock = JSON.parse(readFileSync(lockFile, 'utf8')) as {
      readonly environment: readonly string[];
      readonly faults: Record<string, Record<string, number>>;
    };
    assert.deepEqual(envLock.environment, ['crashReset']);
    assert.deepEqual(envLock.faults, { overshoot: { safe: 2 } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Packed dist/index.d.ts enforces all strict tsc --noEmit generic model contract probes', () => {
  const packDir = mkdtempSync(join(tmpdir(), 'statewalk-types-pack-'));
  const consumerDir = mkdtempSync(join(tmpdir(), 'statewalk-types-consumer-'));
  try {
    const packRes = runCmd('npm', ['pack', '--json', '--pack-destination', packDir], REPO_ROOT);
    assert.equal(packRes.status, 0, packRes.stderr);
    const packInfo = JSON.parse(packRes.stdout) as readonly { readonly filename: string }[];
    const packEntry = packInfo[0];
    assert.ok(packEntry !== undefined, 'npm pack --json returned an empty array');
    const tgzPath = join(packDir, packEntry.filename);

    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'statewalk-type-probes', private: true, type: 'module' }, null, 2) + '\n',
      'utf8',
    );
    const installRes = runCmd('npm', ['install', '--no-audit', '--no-fund', tgzPath], consumerDir);
    assert.equal(installRes.status, 0, installRes.stderr);

    writeFileSync(
      join(consumerDir, 'prod.ts'),
      [
        'export const LIMIT = 2;',
        'export function add(n: number, delta: number): number {',
        '  return n + delta;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const runTscProbe = (name: string, source: string, expectSuccess: boolean): void => {
      const filePath = join(consumerDir, `${name}.ts`);
      writeFileSync(filePath, source, 'utf8');
      const res = runCmd(
        execPath,
        [
          TSC_PATH,
          '--noEmit',
          '--strict',
          '--noUncheckedIndexedAccess',
          '--exactOptionalPropertyTypes',
          '--erasableSyntaxOnly',
          '--skipLibCheck',
          'false',
          '--module',
          'NodeNext',
          '--moduleResolution',
          'NodeNext',
          '--target',
          'ES2024',
          filePath,
        ],
        consumerDir,
      );
      if (expectSuccess) {
        assert.equal(res.status, 0, `Probe "${name}" expected success, got:\n${res.stdout}\n${res.stderr}`);
      } else {
        assert.notEqual(res.status, 0, `Probe "${name}" expected tsc error, but compiled cleanly`);
      }
    };

    runTscProbe(
      'probe-1-unwrapped-subject',
      [
        'import { model } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'export const m = model({',
        '  subjects: { counter: prodMod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prodMod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-2-wrong-param-annotation-when',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      params: () => [1, 2] as const,',
        '      when: (w, p: string) => w.n < p.length,',
        '      next: (w, p) => ({ n: prod.add(w.n, p) }),',
        '    },',
        '  },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-2b-wrong-param-annotation-next',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      params: () => [1, 2] as const,',
        '      next: (w, p: string) => ({ n: prod.add(w.n, p.length) }),',
        '    },',
        '  },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-3-inferred-params-and-interface-state',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'interface World {',
        '  readonly n: number;',
        '  readonly tags: readonly string[];',
        '}',
        'const prod = uses(prodMod);',
        'const init: readonly World[] = [{ n: 0, tags: [] }];',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init,',
        '  actions: {',
        '    step: {',
        '      params: () => [1, 2] as const,',
        '      when: (w, p) => {',
        '        const exact: 1 | 2 = p;',
        '        return w.n + exact <= 4;',
        '      },',
        '      next: (w, p) => {',
        '        const exact: 1 | 2 = p;',
        '        return { ...w, n: prod.add(w.n, exact) };',
        '      },',
        '    },',
        '    reset: {',
        '      when: (w, p) => {',
        '        const none: undefined = p;',
        '        return none === undefined && w.n > 0;',
        '      },',
        '      next: (w, p) => {',
        '        const none: undefined = p;',
        '        return none === undefined ? { ...w, n: 0 } : w;',
        '      },',
        '    },',
        '  },',
        '  environment: {',
        '    tick: {',
        '      next: (w) => w,',
        '    },',
        '  },',
        '  invariants: { bounded: { claim: "n <= 4", holds: (w) => w.n <= 4 } },',
        '  steps: {',
        '    onlyStepOrTick: {',
        '      claim: "step names are typed",',
        '      holds: (_prev, step, _next) => {',
        '        if (step.kind === "action") {',
        '          const name: "step" | "reset" = step.action;',
        '          return name === "step" || name === "reset";',
        '        }',
        '        const envName: "tick" = step.action;',
        '        return envName === "tick";',
        '      },',
        '    },',
        '  },',
        '  reachable: { canReach4: { claim: "can reach 4", goal: (w) => w.n === 4 } },',
        '  faults: {',
        '    jump: {',
        '      swap: { "counter.add": (n: number, d: number) => n + d + 10 },',
        '      breaks: ["bounded", "onlyStepOrTick", "canReach4", "deadlock"],',
        '    },',
        '  },',
        '});',
        '',
      ].join('\n'),
      true,
    );

    runTscProbe(
      'probe-4-unknown-swap-key',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {',
        '    bad: { swap: { "counter.nonExistent": (n: number) => n }, breaks: ["ok"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-5-wrong-swap-signature',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {',
        '    bad: { swap: { "counter.add": (n: string) => n }, breaks: ["ok"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-6-misspelled-breaks',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {',
        '    bad: { swap: { "counter.add": (n: number, d: number) => n - d }, breaks: ["okTypo"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      false,
    );

    for (const [label, initExpr] of [
      ['date', '[{ at: new Date() }]'],
      ['map', '[{ m: new Map<string, number>() }]'],
      ['set', '[{ s: new Set<number>() }]'],
      ['fn', '[{ f: () => 1 }]'],
      ['symbol', '[{ sym: Symbol("x") }]'],
      ['bigint', '[{ b: 1n }]'],
      ['undefined', '[{ u: undefined }]'],
    ] as const) {
      runTscProbe(
        `probe-7-non-json-${label}`,
        [
          'import { model, uses } from "statewalk";',
          'import * as prodMod from "./prod.js";',
          'const prod = uses(prodMod);',
          'export const m = model({',
          '  subjects: { counter: prod },',
          `  init: ${initExpr},`,
          '  actions: { step: { next: (w) => w } },',
          '  invariants: { ok: { claim: "ok", holds: () => true } },',
          '  faults: {},',
          '});',
          '',
        ].join('\n'),
        false,
      );
    }

    runTscProbe(
      'probe-8-misspelled-step-action',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  steps: {',
        '    checkName: {',
        '      claim: "check",',
        '      holds: (_prev, step, _next) => step.action === "stepTypo",',
        '    },',
        '  },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-9-generic-failure-trace',
      [
        'import { check, model, replay, uses } from "statewalk";',
        'import type { Trace } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'type World = { readonly n: number };',
        'const prod = uses(prodMod);',
        'const init: readonly World[] = [{ n: 0 }];',
        'const m = model({',
        '  subjects: { counter: prod },',
        '  init,',
        '  actions: { step: { when: (w) => w.n < 2, next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n <= 2", holds: (w) => w.n <= 2 } },',
        '  terminal: (w) => w.n === 2,',
        '  faults: { bad: { swap: { "counter.add": (n: number, d: number) => n + d + 5 }, breaks: ["ok"] } },',
        '});',
        'const res = check(m);',
        'export const firstTrace: Trace<World> | undefined = res.failures[0]?.trace;',
        'export const replayed = firstTrace !== undefined ? replay(m, firstTrace) : undefined;',
        '',
      ].join('\n'),
      true,
    );

    const nonJsonParamCases = [
      ['date', '[new Date(0), new Date(1)]'],
      ['map', '[new Map<string, number>([["a", 1]]), new Map<string, number>([["b", 2]])]'],
      ['set', '[new Set<number>([1]), new Set<number>([2])]'],
      ['fn', '[() => 1, () => 2]'],
      ['symbol', '[Symbol("a"), Symbol("b")]'],
      ['bigint', '[1n, 2n]'],
      ['undefined', '[undefined, undefined]'],
      ['nested-object', '[{ at: new Date(0) }, { at: new Date(1) }]'],
      ['mixed-union', '[1, new Date(0)]'],
    ] as const;

    for (const [label, paramsExpr] of nonJsonParamCases) {
      runTscProbe(
        `probe-10a-action-non-json-params-${label}`,
        [
          'import { model, uses } from "statewalk";',
          'import * as prodMod from "./prod.js";',
          'const prod = uses(prodMod);',
          'export const m = model({',
          '  subjects: { counter: prod },',
          '  init: [{ n: 0 }],',
          '  actions: {',
          '    step: {',
          `      params: () => ${paramsExpr},`,
          '      next: (w) => ({ n: prod.add(w.n, 1) }),',
          '    },',
          '  },',
          '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
          '  faults: {},',
          '});',
          '',
        ].join('\n'),
        false,
      );

      runTscProbe(
        `probe-10b-env-non-json-params-${label}`,
        [
          'import { model, uses } from "statewalk";',
          'import * as prodMod from "./prod.js";',
          'const prod = uses(prodMod);',
          'export const m = model({',
          '  subjects: { counter: prod },',
          '  init: [{ n: 0 }],',
          '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
          '  environment: {',
          '    tick: {',
          `      params: () => ${paramsExpr},`,
          '      next: (w) => w,',
          '    },',
          '  },',
          '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
          '  faults: {},',
          '});',
          '',
        ].join('\n'),
        false,
      );
    }

    runTscProbe(
      'probe-10c-valid-json-params-literals-interfaces-omitted',
      [
        'import { model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'interface DeltaParam {',
        '  readonly delta: number;',
        '  readonly label: string;',
        '}',
        'const prod = uses(prodMod);',
        'const actionParams: readonly DeltaParam[] = [',
        '  { delta: 1, label: "one" },',
        '  { delta: 2, label: "two" },',
        '];',
        'const envParams: readonly DeltaParam[] = [',
        '  { delta: 0, label: "noop" },',
        '  { delta: 1, label: "bump" },',
        '];',
        'export const m = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    literalStep: {',
        '      params: () => [1, 2] as const,',
        '      when: (w, p) => {',
        '        const d: 1 | 2 = p;',
        '        return w.n + d <= 4;',
        '      },',
        '      next: (w, p) => ({ n: prod.add(w.n, p) }),',
        '    },',
        '    interfaceStep: {',
        '      params: () => actionParams,',
        '      when: (w, p) => {',
        '        const item: DeltaParam = p;',
        '        return w.n + item.delta <= 4;',
        '      },',
        '      next: (w, p) => ({ n: prod.add(w.n, p.delta) }),',
        '    },',
        '    omittedStep: {',
        '      next: (w) => ({ n: prod.add(w.n, 1) }),',
        '    },',
        '  },',
        '  environment: {',
        '    literalTick: {',
        '      params: () => ["a", "b"] as const,',
        '      when: (_w, p) => {',
        '        const tag: "a" | "b" = p;',
        '        return tag.length > 0;',
        '      },',
        '      next: (w) => w,',
        '    },',
        '    interfaceTick: {',
        '      params: () => envParams,',
        '      next: (w, p) => ({ n: prod.add(w.n, p.delta) }),',
        '    },',
        '    omittedTick: {',
        '      next: (w) => w,',
        '    },',
        '  },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      true,
    );

    runTscProbe(
      'probe-11a-unbranded-model-type',
      [
        'import { model, uses } from "statewalk";',
        'import type { Model } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'const valid = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        'export const fake: Model<{ readonly n: number }> = { spec: valid.spec };',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-11b-unbranded-model-check',
      [
        'import { check, model, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'const valid = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        'export const res = check({ spec: valid.spec });',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-11c-unbranded-model-replay',
      [
        'import { model, replay, uses } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'const prod = uses(prodMod);',
        'const valid = model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        'export const res = replay({ spec: valid.spec }, { init: { n: 0 }, steps: [] });',
        '',
      ].join('\n'),
      false,
    );

    runTscProbe(
      'probe-10-limit-failure-trace-narrowing',
      [
        'import { check, model, replay, uses } from "statewalk";',
        'import type { Trace } from "statewalk";',
        'import * as prodMod from "./prod.js";',
        'type World = { readonly n: number };',
        'const prod = uses(prodMod);',
        'const init: readonly World[] = [{ n: 0 }];',
        'const m = model({',
        '  subjects: { counter: prod },',
        '  init,',
        '  maxStates: 2,',
        '  actions: { step: { next: (w) => ({ n: prod.add(w.n, 1) }) } },',
        '  invariants: { ok: { claim: "n >= 0", holds: (w) => w.n >= 0 } },',
        '  faults: {},',
        '});',
        'const res = check(m);',
        'export const limitTraces: Trace<World>[] = [];',
        'for (const f of res.failures) {',
        '  if (f.kind === "limit") {',
        '    const narrowed: Trace<World> = f.trace;',
        '    replay(m, narrowed);',
        '    limitTraces.push(narrowed);',
        '  }',
        '}',
        '',
      ].join('\n'),
      true,
    );
  } finally {
    rmSync(packDir, { recursive: true, force: true });
    rmSync(consumerDir, { recursive: true, force: true });
  }
});

test('CLI lockfile preserves __proto__ and Object.prototype property names across subjects, invariants, steps, reachable, faults, and broken properties', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-cli-proto-'));
  try {
    writeFileSync(
      join(dir, 'prod.ts'),
      ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
      'utf8',
    );

    const invModelFile = join(dir, 'proto-inv.model.ts');
    const invLockFile = join(dir, 'proto-inv.model.lock.json');
    writeFileSync(
      invModelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: {',
        '    toString: prod,',
        '    ["__proto__"]: prod,',
        '    hasOwnProperty: prod,',
        '    constructor: prod,',
        '  },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < 2,',
        '      next: (w) => ({ n: prod.inc(w.n) }),',
        '    },',
        '  },',
        '  invariants: {',
        '    toString: { claim: "n < 3", holds: (w) => w.n < 3 },',
        '    ["__proto__"]: { claim: "n <= 2", holds: (w) => w.n <= 2 },',
        '    hasOwnProperty: { claim: "n <= 4", holds: (w) => w.n <= 4 },',
        '    constructor: { claim: "n !== 5", holds: (w) => w.n !== 5 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    toString: { swap: { "toString.inc": (n: number) => n + 5 }, breaks: ["__proto__"] },',
        '    ["__proto__"]: {',
        '      swap: { "__proto__.inc": (n: number) => n + 5 },',
        '      breaks: ["toString", "__proto__", "hasOwnProperty", "constructor"],',
        '    },',
        '    hasOwnProperty: { swap: { "hasOwnProperty.inc": (n: number) => n + 5 }, breaks: ["__proto__"] },',
        '    constructor: { swap: { "constructor.inc": (n: number) => n + 5 }, breaks: ["__proto__"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const stepModelFile = join(dir, 'proto-step.model.ts');
    const stepLockFile = join(dir, 'proto-step.model.lock.json');
    writeFileSync(
      stepModelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { ["__proto__"]: prod },',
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
        '  steps: {',
        '    ["__proto__"]: { claim: "delta <= 1", holds: (prev, _step, next) => next.n - prev.n <= 1 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    ["__proto__"]: { swap: { "__proto__.inc": (n: number) => n + 5 }, breaks: ["bounded", "__proto__"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const reachModelFile = join(dir, 'proto-reachable.model.ts');
    const reachLockFile = join(dir, 'proto-reachable.model.lock.json');
    writeFileSync(
      reachModelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { ["__proto__"]: prod },',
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
        '  reachable: {',
        '    ["__proto__"]: { claim: "reaches 2", goal: (w) => w.n === 2 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    ["__proto__"]: { swap: { "__proto__.inc": (n: number) => n + 5 }, breaks: ["bounded", "__proto__"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const writeRes = runCli(['check', '--write'], dir);
    assert.equal(writeRes.status, 0, writeRes.stderr);

    const checkRes = runCli(['check'], dir);
    assert.equal(checkRes.status, 0, checkRes.stderr);

    const expectedOrder = ['__proto__', 'constructor', 'hasOwnProperty', 'toString'];

    const invRaw = readFileSync(invLockFile, 'utf8');
    assert.equal(invRaw.includes('"__proto__": [\n      "inc"\n    ]'), true, invRaw);
    assert.equal(invRaw.includes('"__proto__": "n <= 2"'), true, invRaw);
    assert.equal(invRaw.includes('"__proto__": 1'), true, invRaw);
    const invParsed = JSON.parse(invRaw) as {
      readonly subjects: Record<string, readonly string[]>;
      readonly invariants: Record<string, string>;
      readonly faults: Record<string, Record<string, number>>;
    };
    assert.deepEqual(Object.keys(invParsed.subjects), expectedOrder);
    assert.deepEqual(Object.getOwnPropertyDescriptor(invParsed.subjects, '__proto__')?.value, ['inc']);
    assert.deepEqual(Object.keys(invParsed.invariants), expectedOrder);
    assert.equal(Object.getOwnPropertyDescriptor(invParsed.invariants, '__proto__')?.value, 'n <= 2');
    assert.deepEqual(Object.keys(invParsed.faults), expectedOrder);
    const protoFault = Object.getOwnPropertyDescriptor(invParsed.faults, '__proto__')?.value as Record<string, number>;
    assert.deepEqual(Object.keys(protoFault), expectedOrder);
    assert.equal(Object.getOwnPropertyDescriptor(protoFault, '__proto__')?.value, 1);

    const stepRaw = readFileSync(stepLockFile, 'utf8');
    assert.equal(stepRaw.includes('"steps": {\n    "__proto__": "delta <= 1"\n  }'), true, stepRaw);
    const stepParsed = JSON.parse(stepRaw) as {
      readonly subjects: Record<string, readonly string[]>;
      readonly steps?: Record<string, string>;
      readonly faults: Record<string, Record<string, number>>;
    };
    assert.deepEqual(Object.keys(stepParsed.subjects), ['__proto__']);
    assert.ok(stepParsed.steps !== undefined);
    assert.deepEqual(Object.keys(stepParsed.steps), ['__proto__']);
    assert.equal(Object.getOwnPropertyDescriptor(stepParsed.steps, '__proto__')?.value, 'delta <= 1');
    assert.deepEqual(Object.keys(stepParsed.faults), ['__proto__']);
    const stepProtoFault = Object.getOwnPropertyDescriptor(stepParsed.faults, '__proto__')?.value as Record<string, number>;
    assert.deepEqual(Object.keys(stepProtoFault), ['__proto__', 'bounded']);
    assert.equal(Object.getOwnPropertyDescriptor(stepProtoFault, '__proto__')?.value, 1);

    const reachRaw = readFileSync(reachLockFile, 'utf8');
    assert.equal(reachRaw.includes('"reachable": {\n    "__proto__": "reaches 2"\n  }'), true, reachRaw);
    const reachParsed = JSON.parse(reachRaw) as {
      readonly subjects: Record<string, readonly string[]>;
      readonly reachable?: Record<string, string>;
      readonly faults: Record<string, Record<string, number>>;
    };
    assert.deepEqual(Object.keys(reachParsed.subjects), ['__proto__']);
    assert.ok(reachParsed.reachable !== undefined);
    assert.deepEqual(Object.keys(reachParsed.reachable), ['__proto__']);
    assert.equal(Object.getOwnPropertyDescriptor(reachParsed.reachable, '__proto__')?.value, 'reaches 2');
    assert.deepEqual(Object.keys(reachParsed.faults), ['__proto__']);
    const reachProtoFault = Object.getOwnPropertyDescriptor(reachParsed.faults, '__proto__')?.value as Record<string, number>;
    assert.deepEqual(Object.keys(reachProtoFault), ['__proto__', 'bounded']);
    assert.equal(Object.getOwnPropertyDescriptor(reachProtoFault, '__proto__')?.value, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
