import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';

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

    const tscRes = runCmd(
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
        ...writtenTsPaths,
      ],
      consumerDir,
    );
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
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
