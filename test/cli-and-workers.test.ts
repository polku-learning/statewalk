import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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

test('Static Workers-safety and AST hygiene checks on src/, test/, dist/index.js, and package.json', () => {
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

  const srcCli = readFileSync(resolve(REPO_ROOT, 'src/cli.ts'), 'utf8');
  assert.equal(srcCli.includes('localeCompare'), false, 'src/cli.ts must not use localeCompare');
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
    assert.match(staleLockRes.stderr, /^@@ -\d+,\d+ \+\d+,\d+ @@ invariants$/m);
    assert.match(staleLockRes.stderr, /^ {4}"invariants": \{$/m);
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

    const coarseClockModel = join(consumerDir, 'coarse-clock.model.ts');
    writeFileSync(
      coarseClockModel,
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
        '      next: (w) => { void Math.floor(Date.now() / 60_000); return { n: prod.inc(w.n) }; },',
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
    const packClockRes = runCmd(binPath, ['check', coarseClockModel], consumerDir);
    assert.equal(packClockRes.status, 1, packClockRes.stdout);
    assert.match(packClockRes.stderr, /\[determinism\]/);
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

      const rollbackGuard = [
        item.code,
        'const __origDate = globalThis.Date;',
        'const __origDateNow = Date.now;',
        'const __origMathRandom = Math.random;',
        'const __origPerfNow = performance.now;',
        'const __origRandomUUID = crypto.randomUUID;',
        'const __origGetRandomValues = crypto.getRandomValues;',
        'process.on("exit", () => {',
        '  if (globalThis.Date !== __origDate || Date.now !== __origDateNow || Math.random !== __origMathRandom || performance.now !== __origPerfNow || crypto.randomUUID !== __origRandomUUID || crypto.getRandomValues !== __origGetRandomValues) {',
        '    process.stderr.write("PARTIAL_PATCH_LEAK\\n");',
        '    process.exitCode = 99;',
        '  }',
        '});',
      ].join('\n');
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
      { name: 'coarse-clock', stmt: 'void Math.floor(Date.now() / 60_000);' },
      { name: 'math-random', stmt: 'void Math.random();' },
      { name: 'crypto-uuid', stmt: 'void crypto.randomUUID();' },
      { name: 'crypto-random-values', stmt: 'void crypto.getRandomValues(new Uint8Array(4));' },
      { name: 'perf-now', stmt: 'void performance.now();' },
    ];

    for (const c of cases) {
      const modelFile = join(dir, `${c.name}.model.ts`);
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
      const res = runCli(['check', modelFile], dir);
      assert.equal(res.status, 1, `${c.name}: expected exit 1, got ${res.status}`);
      assert.match(res.stderr, /\[determinism\]/, `${c.name}: expected [determinism] in stderr`);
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
        '      next: (w) => ({ n: prod.inc(w.n), iso: new Date(0).toISOString() }),',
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

test('Packed dist/index.d.ts enforces all 9 strict tsc --noEmit generic model contract probes', () => {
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
  } finally {
    rmSync(packDir, { recursive: true, force: true });
    rmSync(consumerDir, { recursive: true, force: true });
  }
});

type ParsedHunk = {
  readonly beforeStart: number;
  readonly beforeCount: number;
  readonly afterStart: number;
  readonly afterCount: number;
  readonly section: string | undefined;
  readonly lines: readonly string[];
};

const HUNK_HEADER_RE = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@(?: (.+))?$/;

function extractDiffBlock(stderr: string): readonly string[] {
  const lines = stderr.split('\n');
  const startIdx = lines.findIndex((line) => line.includes(' is out of date'));
  assert.notEqual(startIdx, -1, `expected out-of-date header in stderr:\n${stderr}`);
  const endIdx = lines.findIndex((line, idx) => idx > startIdx && line.startsWith('Run with --write to update '));
  assert.notEqual(endIdx, -1, `expected --write footer in stderr:\n${stderr}`);
  return lines.slice(startIdx + 1, endIdx);
}

function parseUnifiedDiffHunks(stderr: string): readonly ParsedHunk[] {
  const diffLines = extractDiffBlock(stderr);
  assert.ok(diffLines.length > 0, `expected non-empty diff block in stderr:\n${stderr}`);
  const hunks: ParsedHunk[] = [];
  let current: {
    beforeStart: number;
    beforeCount: number;
    afterStart: number;
    afterCount: number;
    section: string | undefined;
    lines: string[];
  } | null = null;

  for (const line of diffLines) {
    const headerMatch = HUNK_HEADER_RE.exec(line);
    if (headerMatch !== null) {
      if (current !== null) {
        hunks.push(current);
      }
      current = {
        beforeStart: Number(headerMatch[1]!),
        beforeCount: Number(headerMatch[2]!),
        afterStart: Number(headerMatch[3]!),
        afterCount: Number(headerMatch[4]!),
        section: headerMatch[5],
        lines: [],
      };
      continue;
    }
    assert.notEqual(current, null, `found bare diff line outside unified hunk: ${JSON.stringify(line)}`);
    assert.ok(
      line.startsWith('  ') || line.startsWith('- ') || line.startsWith('+ '),
      `unexpected diff line prefix: ${JSON.stringify(line)}`,
    );
    current!.lines.push(line);
  }
  if (current !== null) {
    hunks.push(current);
  }

  assert.ok(hunks.length > 0, `expected at least one unified hunk in stderr:\n${stderr}`);

  for (let i = 0; i < hunks.length; i += 1) {
    const h = hunks[i]!;
    let oldSeen = 0;
    let newSeen = 0;
    for (const line of h.lines) {
      if (line.startsWith('  ')) {
        oldSeen += 1;
        newSeen += 1;
      } else if (line.startsWith('- ')) {
        oldSeen += 1;
      } else if (line.startsWith('+ ')) {
        newSeen += 1;
      }
    }
    assert.equal(oldSeen, h.beforeCount, `hunk ${i} oldCount mismatch`);
    assert.equal(newSeen, h.afterCount, `hunk ${i} newCount mismatch`);
    if (i > 0) {
      const prev = hunks[i - 1]!;
      assert.ok(
        prev.beforeStart + prev.beforeCount < h.beforeStart,
        `adjacent hunks ${i - 1} and ${i} overlap or touch in old file`,
      );
      assert.ok(
        prev.afterStart + prev.afterCount < h.afterStart,
        `adjacent hunks ${i - 1} and ${i} overlap or touch in new file`,
      );
    }
  }
  return hunks;
}

function enclosingKeysForPrettyJson(text: string): readonly (readonly string[])[] {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const stack: Array<{ readonly indent: number; readonly key: string }> = [];
  const result: (readonly string[])[] = [];
  for (const line of lines) {
    let indent = 0;
    while (indent < line.length && line[indent] === ' ') {
      indent += 1;
    }
    const trimmed = line.slice(indent);
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    result.push(stack.map((frame) => frame.key));
    const keyOpen = /^"((?:\\.|[^"\\])*)"\s*:\s*[{\[]$/.exec(trimmed);
    if (indent > 0 && indent % 2 === 0 && keyOpen !== null) {
      stack.push({ indent, key: JSON.parse(`"${keyOpen[1]!}"`) as string });
    }
  }
  return result;
}

function assertEveryEditHasEnclosingContext(beforeText: string, afterText: string, stderr: string): readonly ParsedHunk[] {
  const hunks = parseUnifiedDiffHunks(stderr);
  const beforeKeys = enclosingKeysForPrettyJson(beforeText);
  const afterKeys = enclosingKeysForPrettyJson(afterText);

  for (const hunk of hunks) {
    const headerSegments = hunk.section !== undefined ? hunk.section.split('.') : [];
    const visibleBody = hunk.lines.join('\n');
    let oldLine = hunk.beforeStart - 1;
    let newLine = hunk.afterStart - 1;

    for (const line of hunk.lines) {
      if (line.startsWith('  ')) {
        oldLine += 1;
        newLine += 1;
        continue;
      }
      const requiredKeys = line.startsWith('- ') ? (beforeKeys[oldLine] ?? []) : (afterKeys[newLine] ?? []);
      if (line.startsWith('- ')) {
        oldLine += 1;
      } else {
        newLine += 1;
      }
      for (const key of requiredKeys) {
        const inHeader = headerSegments.includes(key) || (hunk.section !== undefined && hunk.section.includes(key));
        const inContextOrEdit = visibleBody.includes(`"${key}":`);
        assert.ok(
          inHeader || inContextOrEdit,
          `changed line ${JSON.stringify(line)} is missing enclosing key "${key}" in hunk header (${JSON.stringify(hunk.section)}) and body:\n${visibleBody}`,
        );
      }
    }
  }
  return hunks;
}

test('CLI lockfile drift emits unified hunks with JSON section breadcrumbs across multi-section, deep, malformed, CRLF, and large diffs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-hunk-diff-'));
  const refModelsUrl = new URL('./fixtures/reference-models.ts', import.meta.url).href;
  try {
    const grantModelFile = join(dir, 'coverage-grant.model.ts');
    const grantLockFile = join(dir, 'coverage-grant.model.lock.json');
    writeFileSync(
      grantModelFile,
      [
        `import { buildCoverageGrant } from ${JSON.stringify(refModelsUrl)};`,
        'export default buildCoverageGrant();',
        '',
      ].join('\n'),
      'utf8',
    );
    const writeGrant = runCli(['check', grantModelFile, '--write'], dir);
    assert.equal(writeGrant.status, 0, writeGrant.stderr);
    const expectedGrantLock = readFileSync(grantLockFile, 'utf8');

    const multiSectionDrifted = expectedGrantLock
      .replace('"unfreeze"', '"thaw"')
      .replace('"canExhaust": 2', '"canExhaust": 3')
      .replace('"neverApplyWhileFrozen": 2', '"neverApplyWhileFrozen": 4');
    assert.notEqual(multiSectionDrifted, expectedGrantLock);
    writeFileSync(grantLockFile, multiSectionDrifted, 'utf8');
    const multiRes = runCli(['check', grantModelFile], dir);
    assert.equal(multiRes.status, 1);
    const multiHunks = assertEveryEditHasEnclosingContext(multiSectionDrifted, expectedGrantLock, multiRes.stderr);
    assert.ok(multiHunks.length >= 2, `expected separate hunks for actions and faults, got:\n${multiRes.stderr}`);
    assert.ok(
      multiHunks.some((h) => h.section === 'actions'),
      `expected actions breadcrumb in hunk header:\n${multiRes.stderr}`,
    );
    assert.ok(
      multiHunks.some((h) => h.section === 'faults.allowOverdraw'),
      `expected faults.allowOverdraw breadcrumb in hunk header:\n${multiRes.stderr}`,
    );
    assert.match(multiRes.stderr, /"skipFrozenCheck": \{/);

    const singleKeyDrifted = expectedGrantLock.replace(
      'Remaining grant count is never negative',
      'Remaining grant count is strictly >= 0',
    );
    writeFileSync(grantLockFile, singleKeyDrifted, 'utf8');
    const singleRes = runCli(['check', grantModelFile], dir);
    assert.equal(singleRes.status, 1);
    const singleHunks = assertEveryEditHasEnclosingContext(singleKeyDrifted, expectedGrantLock, singleRes.stderr);
    assert.equal(singleHunks.length, 1);
    assert.equal(singleHunks[0]!.section, 'invariants');

    writeFileSync(grantLockFile, 'not valid json\n', 'utf8');
    const malformedRes = runCli(['check', grantModelFile], dir);
    assert.equal(malformedRes.status, 1);
    const malformedHunks = parseUnifiedDiffHunks(malformedRes.stderr);
    assert.equal(malformedHunks.length, 1);
    assert.equal(malformedHunks[0]!.section, undefined);
    assert.equal(malformedHunks[0]!.beforeStart, 1);
    assert.equal(malformedHunks[0]!.beforeCount, 1);
    assert.match(malformedRes.stderr, /^- not valid json$/m);

    const crlfLock = expectedGrantLock.replace(/\n/g, '\r\n');
    writeFileSync(grantLockFile, crlfLock, 'utf8');
    const crlfRes = runCli(['check', grantModelFile], dir);
    assert.equal(crlfRes.status, 1);
    const crlfHunks = parseUnifiedDiffHunks(crlfRes.stderr);
    assert.ok(crlfHunks.length >= 1);

    const largeLock = `${Array.from({ length: 12000 }, (_, i) => `junk-${i}`).join('\n')}\n`;
    writeFileSync(grantLockFile, largeLock, 'utf8');
    const largeRes = runCli(['check', grantModelFile], dir);
    assert.equal(largeRes.status, 1);
    const largeHunks = parseUnifiedDiffHunks(largeRes.stderr);
    assert.equal(largeHunks.length, 1);
    assert.equal(largeHunks[0]!.beforeCount, 12000);

    const deepModelFile = join(dir, 'deep.model.ts');
    const deepLockFile = join(dir, 'deep.model.lock.json');
    writeFileSync(
      join(dir, 'deep-prod.ts'),
      ['export function bump(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
      'utf8',
    );
    writeFileSync(
      deepModelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./deep-prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0 }],',
        '  actions: {',
        '    a01: { when: (w) => w.n === 0, next: (w) => ({ n: prod.bump(w.n) }) },',
        '    a02: { when: (w) => w.n === 1, next: (w) => ({ n: prod.bump(w.n) }) },',
        '    a03: { when: (w) => w.n === 2, next: (w) => ({ n: prod.bump(w.n) }) },',
        '    a04: { when: (w) => w.n === 3, next: (w) => ({ n: prod.bump(w.n) }) },',
        '    a05: { when: (w) => w.n === 4, next: (w) => ({ n: prod.bump(w.n) }) },',
        '    a06: { when: (w) => w.n === 5, next: (w) => ({ n: prod.bump(w.n) }) },',
        '    a07: { when: (w) => w.n === 6, next: (w) => ({ n: prod.bump(w.n) }) },',
        '    a08: { when: (w) => w.n === 7, next: (w) => ({ n: prod.bump(w.n) }) },',
        '  },',
        '  invariants: {',
        '    bounded: { claim: "n never exceeds 8", holds: (w) => w.n <= 8 },',
        '  },',
        '  terminal: (w) => w.n === 8,',
        '  faults: {',
        '    overshoot: { swap: { "counter.bump": (n: number) => n + 20 }, breaks: ["bounded"] },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const deepWrite = runCli(['check', deepModelFile, '--write'], dir);
    assert.equal(deepWrite.status, 0, deepWrite.stderr);
    const expectedDeepLock = readFileSync(deepLockFile, 'utf8');
    const deepDrifted = expectedDeepLock.replace('"a07"', '"a07Renamed"');
    writeFileSync(deepLockFile, deepDrifted, 'utf8');
    const deepRes = runCli(['check', deepModelFile], dir);
    assert.equal(deepRes.status, 1);
    const deepHunks = assertEveryEditHasEnclosingContext(deepDrifted, expectedDeepLock, deepRes.stderr);
    assert.equal(deepHunks.length, 1);
    assert.equal(deepHunks[0]!.section, 'actions');
    assert.doesNotMatch(deepHunks[0]!.lines.join('\n'), /"actions": \[/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI lockfile drift invariant holds across all reference models', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-ref-hunks-'));
  const refModelsUrl = new URL('./fixtures/reference-models.ts', import.meta.url).href;
  const referenceBuilders = [
    ['coverage-grant', 'buildCoverageGrant'],
    ['outbox', 'buildOutbox'],
    ['queue-once-ack', 'buildQueueOnceAck'],
    ['config-secret-cache', 'buildConfigSecretCache'],
  ] as const;

  try {
    for (const [slug, builderName] of referenceBuilders) {
      const modelFile = join(dir, `${slug}.model.ts`);
      const lockFile = join(dir, `${slug}.model.lock.json`);
      writeFileSync(
        modelFile,
        [
          `import { ${builderName} } from ${JSON.stringify(refModelsUrl)};`,
          `export default ${builderName}();`,
          '',
        ].join('\n'),
        'utf8',
      );
      const writeRes = runCli(['check', modelFile, '--write'], dir);
      assert.equal(writeRes.status, 0, `${slug}: ${writeRes.stderr}`);
      const expectedLock = readFileSync(lockFile, 'utf8');
      const parsed = JSON.parse(expectedLock) as {
        actions: string[];
        invariants: Record<string, string>;
        faults: Record<string, Record<string, number>>;
      };

      const actionMutated = structuredClone(parsed);
      actionMutated.actions[actionMutated.actions.length - 1] = `${actionMutated.actions[actionMutated.actions.length - 1]!}Drifted`;

      const invKey = Object.keys(parsed.invariants)[0]!;
      const invMutated = structuredClone(parsed);
      invMutated.invariants[invKey] = `${invMutated.invariants[invKey]!} (drifted)`;

      const faultKey = Object.keys(parsed.faults)[0]!;
      const propKey = Object.keys(parsed.faults[faultKey]!)[0]!;
      const faultMutated = structuredClone(parsed);
      faultMutated.faults[faultKey]![propKey] = (faultMutated.faults[faultKey]![propKey] ?? 0) + 7;

      const combinedMutated = structuredClone(parsed);
      combinedMutated.actions[combinedMutated.actions.length - 1] = `${combinedMutated.actions[combinedMutated.actions.length - 1]!}Drifted`;
      combinedMutated.invariants[invKey] = `${combinedMutated.invariants[invKey]!} (drifted)`;
      combinedMutated.faults[faultKey]![propKey] = (combinedMutated.faults[faultKey]![propKey] ?? 0) + 7;

      for (const mutatedObj of [actionMutated, invMutated, faultMutated, combinedMutated]) {
        const driftedText = JSON.stringify(mutatedObj, null, 2) + '\n';
        writeFileSync(lockFile, driftedText, 'utf8');
        const checkRes = runCli(['check', modelFile], dir);
        assert.equal(checkRes.status, 1, `${slug}: expected lockfile drift failure`);
        assertEveryEditHasEnclosingContext(driftedText, expectedLock, checkRes.stderr);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI flushes large (>64KB) stderr lockfile diffs completely under pipe backpressure before exiting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-stderr-flush-'));
  const refModelsUrl = new URL('./fixtures/reference-models.ts', import.meta.url).href;
  try {
    const modelFile = join(dir, 'coverage-grant.model.ts');
    const lockFile = join(dir, 'coverage-grant.model.lock.json');
    writeFileSync(
      modelFile,
      [
        `import { buildCoverageGrant } from ${JSON.stringify(refModelsUrl)};`,
        'export default buildCoverageGrant();',
        '',
      ].join('\n'),
      'utf8',
    );
    const writeRes = runCli(['check', modelFile, '--write'], dir);
    assert.equal(writeRes.status, 0, writeRes.stderr);

    const lineCount = 20000;
    const largeLock = `${Array.from({ length: lineCount }, (_, i) => `junk-${i}`).join('\n')}\n`;
    writeFileSync(lockFile, largeLock, 'utf8');

    const child = spawn(execPath, [CLI_PATH, 'check', modelFile], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderrText = '';
    let pausedOnce = false;
    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
      if (!pausedOnce) {
        pausedOnce = true;
        child.stderr.pause();
        setTimeout(() => {
          child.stderr.resume();
        }, 50);
      }
    });
    const status = await new Promise<number | null>((resolveExit) => {
      child.on('close', (code) => {
        resolveExit(code);
      });
    });

    assert.equal(status, 1);
    assert.ok(Buffer.byteLength(stderrText) > 200_000, `expected >200KB stderr diff, got ${Buffer.byteLength(stderrText)} bytes`);
    const hunks = parseUnifiedDiffHunks(stderrText);
    assert.equal(hunks.length, 1);
    assert.equal(hunks[0]!.beforeCount, lineCount);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
