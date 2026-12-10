#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname, relative, resolve, sep } from 'node:path';
import { argv, cwd, exit, stderr, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import { check, isModel, replay } from './index.js';
import type { CheckResult, Model, Trace } from './index.js';

const DEFAULT_MAX_STATES = 100_000;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);

type LockSummary = {
  readonly subjects: Readonly<Record<string, readonly string[]>>;
  readonly actions: readonly string[];
  readonly environment: readonly string[];
  readonly invariants: Readonly<Record<string, string>>;
  readonly steps: Readonly<Record<string, string>>;
  readonly reachable: Readonly<Record<string, string>>;
  readonly faults: Readonly<Record<string, readonly string[]>>;
  readonly hasBound: boolean;
  readonly hasTerminal: boolean;
  readonly maxStates: number;
};

function installTsResolveHooks(): void {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
        if (!isRelative) throw err;
        const candidates: string[] = [];
        if (specifier.endsWith('.js')) {
          candidates.push(`${specifier.slice(0, -3)}.ts`);
        } else if (specifier.endsWith('.mjs')) {
          candidates.push(`${specifier.slice(0, -4)}.mts`);
        } else if (extname(specifier) === '') {
          candidates.push(`${specifier}.ts`, `${specifier}/index.ts`, `${specifier}.mts`);
        }
        for (const candidate of candidates) {
          try {
            return nextResolve(candidate, context);
          } catch {
            continue;
          }
        }
        throw err;
      }
    },
  });
}

function discoverFiles(dir: string, models: string[], locks: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        discoverFiles(resolve(dir, entry.name), models, locks);
      }
      continue;
    }
    if (entry.isFile()) {
      if (entry.name.endsWith('.model.ts')) {
        models.push(resolve(dir, entry.name));
      } else if (entry.name.endsWith('.model.lock.json')) {
        locks.push(resolve(dir, entry.name));
      }
    }
  }
}

function sortedRecord(entries: readonly [string, string][]): Record<string, string> {
  const sorted = [...entries].sort((a, b) => a[0].localeCompare(b[0]));
  const out: Record<string, string> = {};
  for (const [k, v] of sorted) {
    out[k] = v;
  }
  return out;
}

function buildLock(m: Model<unknown>, result: CheckResult<unknown>): string {
  const spec = m.spec;
  const subjects: Record<string, readonly string[]> = {};
  for (const subjectName of Object.keys(result.subjects).sort()) {
    subjects[subjectName] = [...(result.subjects[subjectName] ?? [])].sort();
  }
  const actions = Object.keys(spec.actions).sort();
  const environment = spec.environment !== undefined ? Object.keys(spec.environment).sort() : [];
  const invariants = sortedRecord(
    Object.keys(spec.invariants).map((k) => [k, spec.invariants[k]!.claim]),
  );
  const steps = sortedRecord(
    spec.steps !== undefined ? Object.keys(spec.steps).map((k) => [k, spec.steps![k]!.claim]) : [],
  );
  const reachable = sortedRecord(
    spec.reachable !== undefined ? Object.keys(spec.reachable).map((k) => [k, spec.reachable![k]!.claim]) : [],
  );
  const faults: Record<string, readonly string[]> = {};
  for (const faultName of Object.keys(spec.faults).sort()) {
    const broken = result.faults[faultName]?.broken ?? [];
    faults[faultName] = [...broken].sort();
  }
  const summary: LockSummary = {
    subjects,
    actions,
    environment,
    invariants,
    steps,
    reachable,
    faults,
    hasBound: spec.bound !== undefined,
    hasTerminal: spec.terminal !== undefined,
    maxStates: spec.maxStates ?? DEFAULT_MAX_STATES,
  };
  return JSON.stringify(summary, null, 2) + '\n';
}

function lockPathFor(modelPath: string): string {
  const ext = extname(modelPath);
  const base = ext.length > 0 ? modelPath.slice(0, -ext.length) : modelPath;
  return `${base}.lock.json`;
}

function formatTrace(m: Model<unknown>, trace: Trace): string {
  const lines: string[] = [];
  lines.push(`  init: ${JSON.stringify(trace.init)}`);
  for (let i = 0; i < trace.steps.length; i += 1) {
    const step = trace.steps[i]!;
    const currentTrace: Trace = {
      init: trace.init,
      steps: trace.steps.slice(0, i + 1),
      ...(trace.fault !== undefined ? { fault: trace.fault } : {}),
    };
    const replayed = replay(m, currentTrace);
    const paramText = step.param !== undefined ? `(${JSON.stringify(step.param)})` : '';
    const stateText = replayed.status !== 'error' ? ` -> ${JSON.stringify(replayed.finalState)}` : '';
    lines.push(`  ${i + 1}. [${step.kind}] ${step.action}${paramText}${stateText}`);
  }
  lines.push(`  trace JSON: ${JSON.stringify(trace)}`);
  return lines.join('\n');
}

function readGitBaseLock(baseRef: string, lockFile: string): string | null {
  try {
    const topLevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const relToRepo = relative(topLevel, lockFile).split(sep).join('/');
    return execFileSync('git', ['show', `${baseRef}:${relToRepo}`], {
      cwd: topLevel,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

function usage(): void {
  stderr.write('Usage: statewalk check [files...] [--write]\n');
  stderr.write('       statewalk diff --base <ref> [files...]\n');
}

async function main(): Promise<void> {
  const args = argv.slice(2);
  if (args.length === 0 || (args[0] !== 'check' && args[0] !== 'diff')) {
    usage();
    exit(2);
  }

  const command = args[0];
  let writeLock = false;
  let baseRef: string | null = null;
  const fileArgs: string[] = [];

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (command === 'check' && arg === '--write') {
      writeLock = true;
    } else if (command === 'diff' && arg === '--base') {
      const nextArg = args[i + 1];
      if (nextArg === undefined || nextArg.startsWith('-')) {
        stderr.write('Missing value for --base\n');
        usage();
        exit(2);
      }
      baseRef = nextArg;
      i += 1;
    } else if (command === 'diff' && arg.startsWith('--base=')) {
      baseRef = arg.slice('--base='.length);
      if (baseRef.length === 0) {
        stderr.write('Missing value for --base\n');
        usage();
        exit(2);
      }
    } else if (arg.startsWith('-')) {
      stderr.write(`Unknown option: ${arg}\n`);
      usage();
      exit(2);
    } else {
      fileArgs.push(resolve(cwd(), arg));
    }
  }

  if (command === 'diff' && baseRef === null) {
    stderr.write('diff requires --base <ref>\n');
    usage();
    exit(2);
  }

  const files: string[] = [];
  const discoveredLocks: string[] = [];
  if (fileArgs.length > 0) {
    for (const f of fileArgs) {
      let exists = false;
      try {
        exists = statSync(f).isFile();
      } catch {
        exists = false;
      }
      if (!exists) {
        stderr.write(`Model file not found: ${f}\n`);
        exit(2);
      }
      files.push(f);
    }
  } else {
    discoverFiles(cwd(), files, discoveredLocks);
  }

  if (files.length === 0) {
    stderr.write('No *.model.ts files found.\n');
    exit(2);
  }

  installTsResolveHooks();

  let hasLoadError = false;
  let hasCheckFailure = false;

  if (command === 'check' && fileArgs.length === 0) {
    const expectedLocks = new Set(files.map((f) => lockPathFor(f)));
    for (const lockFile of discoveredLocks) {
      if (!expectedLocks.has(lockFile)) {
        const relLock = relative(cwd(), lockFile) || lockFile;
        stderr.write(`FAIL ${relLock}: orphan lockfile (matching *.model.ts file not found)\n`);
        hasCheckFailure = true;
      }
    }
  }

  for (const filePath of files) {
    const relPath = relative(cwd(), filePath) || filePath;
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
    } catch (err) {
      stderr.write(`FAIL ${relPath}: failed to import (${err instanceof Error ? err.message : String(err)})\n`);
      hasLoadError = true;
      continue;
    }

    const foundModels = new Set<Model<unknown>>();
    for (const key of Object.keys(mod)) {
      const value = mod[key];
      if (isModel(value)) {
        foundModels.add(value);
      }
    }

    if (foundModels.size === 0) {
      stderr.write(`FAIL ${relPath}: no exported statewalk model found\n`);
      hasLoadError = true;
      continue;
    }
    if (foundModels.size > 1) {
      stderr.write(`FAIL ${relPath}: file exports ${foundModels.size} models; export exactly one model per file\n`);
      hasLoadError = true;
      continue;
    }

    const foundModel = Array.from(foundModels)[0]!;
    const result = check(foundModel);
    if (result.verdict === 'counterexample' || result.verdict === 'invalid_model') {
      hasCheckFailure = true;
      stderr.write(`FAIL ${relPath} (${result.verdict})\n`);
      for (const failure of result.failures) {
        stderr.write(`- [${failure.kind}] ${failure.message}\n`);
        if (failure.trace !== undefined) {
          stderr.write(`${formatTrace(foundModel, failure.trace)}\n`);
        }
      }
      continue;
    }

    const expectedLock = buildLock(foundModel, result);
    const lockFile = lockPathFor(filePath);
    const relLock = relative(cwd(), lockFile) || lockFile;

    if (command === 'diff') {
      const baseLock = readGitBaseLock(baseRef!, lockFile);
      if (baseLock === null) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath}: base lockfile ${relLock} not found at ${baseRef!}\n`);
      } else if (baseLock !== expectedLock) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath}: lockfile ${relLock} changed relative to ${baseRef!}\n`);
      } else {
        stdout.write(`PASS ${relPath}\n`);
      }
      continue;
    }

    if (writeLock) {
      writeFileSync(lockFile, expectedLock, 'utf8');
      stdout.write(`PASS ${relPath} (wrote ${relLock})\n`);
    } else {
      let existingLock: string | null = null;
      try {
        existingLock = readFileSync(lockFile, 'utf8');
      } catch {
        existingLock = null;
      }
      if (existingLock === null) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath}: missing lockfile ${relLock} (run with --write)\n`);
      } else if (existingLock !== expectedLock) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath}: lockfile ${relLock} is out of date (run with --write)\n`);
      } else {
        stdout.write(`PASS ${relPath}\n`);
      }
    }
  }

  if (hasLoadError) {
    exit(2);
  }
  if (hasCheckFailure) {
    exit(1);
  }
}

await main();
