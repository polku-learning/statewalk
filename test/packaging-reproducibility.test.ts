import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import test from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const EXPECTED_PACK_FILES: readonly string[] = [
  'LICENSE',
  'README.md',
  'dist/cli.d.ts',
  'dist/cli.js',
  'dist/index.d.ts',
  'dist/index.js',
  'package.json',
];

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly engines?: { readonly node?: string };
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

interface PackageLockRootEntry {
  readonly name?: string;
  readonly version?: string;
  readonly engines?: { readonly node?: string };
  readonly devDependencies?: Record<string, string>;
}

interface PackageLock {
  readonly name: string;
  readonly version: string;
  readonly packages: Record<string, PackageLockRootEntry>;
}

interface PackFileEntry {
  readonly path: string;
  readonly size: number;
  readonly mode: number;
}

interface PackJsonEntry {
  readonly filename: string;
  readonly integrity: string;
  readonly size: number;
  readonly files: readonly PackFileEntry[];
}

interface IsolatedBuildResult {
  readonly distDigests: Readonly<Record<string, string>>;
  readonly rawSha512: string;
  readonly sriSha512: string;
  readonly packEntry: PackJsonEntry;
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

function hashDirectorySha256(rootDir: string): Record<string, string> {
  const digests: Record<string, string> = {};
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const relPath = relative(rootDir, fullPath).split(sep).join('/');
        digests[relPath] = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
      }
    }
  };
  walk(rootDir);
  return digests;
}

function buildAndPackIsolated(buildDir: string): IsolatedBuildResult {
  mkdirSync(buildDir, { recursive: true });
  for (const file of ['package.json', 'tsconfig.json', 'README.md', 'LICENSE'] as const) {
    copyFileSync(resolve(REPO_ROOT, file), join(buildDir, file));
  }
  cpSync(resolve(REPO_ROOT, 'src'), join(buildDir, 'src'), { recursive: true });
  symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(buildDir, 'node_modules'), 'dir');

  const buildRes = runCmd('npm', ['run', 'build'], buildDir);
  assert.equal(buildRes.status, 0, buildRes.stderr);

  const cliPath = join(buildDir, 'dist', 'cli.js');
  assert.ok((statSync(cliPath).mode & 0o111) !== 0, 'isolated dist/cli.js must be executable');

  const distDigests = hashDirectorySha256(join(buildDir, 'dist'));
  assert.ok(Object.keys(distDigests).length > 0, 'isolated dist/ must contain emitted files');

  const packRes = runCmd('npm', ['pack', '--json'], buildDir);
  assert.equal(packRes.status, 0, packRes.stderr);

  const parsed = JSON.parse(packRes.stdout) as readonly PackJsonEntry[];
  assert.equal(parsed.length, 1);
  const packEntry = parsed[0];
  assert.ok(packEntry !== undefined);

  const tgzPath = join(buildDir, packEntry.filename);
  const tgzBytes = readFileSync(tgzPath);
  assert.equal(tgzBytes.byteLength, packEntry.size);

  const rawSha512 = createHash('sha512').update(tgzBytes).digest('hex');
  const sriSha512 = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;

  return { distDigests, rawSha512, sriSha512, packEntry };
}

test('package.json and package-lock.json metadata parity and strict dependency hygiene', () => {
  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as PackageManifest;
  const lock = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package-lock.json'), 'utf8')) as PackageLock;

  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), ['@types/node', 'typescript']);

  const rootLockPkg = lock.packages[''];
  assert.ok(rootLockPkg !== undefined, 'package-lock.json must contain packages[""]');

  assert.equal(lock.name, pkg.name, 'package-lock.json name must match package.json name');
  assert.equal(rootLockPkg.name, pkg.name, 'package-lock.json packages[""].name must match package.json name');
  assert.equal(lock.version, pkg.version, 'package-lock.json version must match package.json version');
  assert.equal(rootLockPkg.version, pkg.version, 'package-lock.json packages[""].version must match package.json version');
  assert.equal(rootLockPkg.engines?.node, pkg.engines?.node, 'package-lock.json packages[""].engines.node must match package.json engines.node');
  assert.deepEqual(rootLockPkg.devDependencies, pkg.devDependencies, 'package-lock.json packages[""].devDependencies must match package.json devDependencies');
});

test('Dual isolated clean builds produce byte-identical dist/ outputs and verified .tgz SHA-512 integrity', async () => {
  const baseTmp = process.env['TMPDIR'] ?? resolve(REPO_ROOT, '..');
  const rootTmp = mkdtempSync(join(baseTmp, 'statewalk-repro-'));
  try {
    const first = buildAndPackIsolated(join(rootTmp, 'build-1'));
    await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 1100));
    const second = buildAndPackIsolated(join(rootTmp, 'build-2'));

    const workspaceDistDigests = hashDirectorySha256(resolve(REPO_ROOT, 'dist'));

    assert.deepEqual(first.distDigests, second.distDigests);
    assert.deepEqual(first.distDigests, workspaceDistDigests);

    assert.equal(first.rawSha512, second.rawSha512);
    assert.equal(first.sriSha512, second.sriSha512);
    assert.equal(first.sriSha512, first.packEntry.integrity);
    assert.equal(second.sriSha512, second.packEntry.integrity);
    assert.equal(first.packEntry.integrity, second.packEntry.integrity);

    for (const result of [first, second] as const) {
      const paths = result.packEntry.files.map((entry) => entry.path).sort();
      assert.deepEqual(paths, [...EXPECTED_PACK_FILES]);

      const cliEntry = result.packEntry.files.find((entry) => entry.path === 'dist/cli.js');
      assert.ok(cliEntry !== undefined, 'packed archive must include dist/cli.js');
      assert.ok((cliEntry.mode & 0o111) !== 0, 'packed dist/cli.js must have executable mode');
    }
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
