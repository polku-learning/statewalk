#!/usr/bin/env node
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { argv, cwd, exit, stderr, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import { check, replay } from './index.js';
import type { CheckResult, Model, Trace } from './index.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);

type LockSummary = {
  readonly actions: readonly string[];
  readonly environment: readonly string[];
  readonly invariants: Readonly<Record<string, string>>;
  readonly steps: Readonly<Record<string, string>>;
  readonly reachable: Readonly<Record<string, string>>;
  readonly faults: Readonly<Record<string, readonly string[]>>;
};

function discoverModels(dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        discoverModels(resolve(dir, entry.name), out);
      }
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.model.ts')) {
      out.push(resolve(dir, entry.name));
    }
  }
}

function isModel(value: unknown): value is Model<unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { readonly spec?: unknown };
  if (typeof candidate.spec !== 'object' || candidate.spec === null) {
    return false;
  }
  const spec = candidate.spec as { readonly init?: unknown; readonly actions?: unknown; readonly invariants?: unknown; readonly faults?: unknown };
  return Array.isArray(spec.init) && typeof spec.actions === 'object' && spec.actions !== null && typeof spec.invariants === 'object' && spec.invariants !== null && typeof spec.faults === 'object' && spec.faults !== null;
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
    actions,
    environment,
    invariants,
    steps,
    reachable,
    faults,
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
  let currentTrace: Trace = { init: trace.init, steps: [], ...(trace.fault !== undefined ? { fault: trace.fault } : {}) };
  for (let i = 0; i < trace.steps.length; i += 1) {
    const step = trace.steps[i]!;
    currentTrace = {
      init: trace.init,
      steps: trace.steps.slice(0, i + 1),
      ...(trace.fault !== undefined ? { fault: trace.fault } : {}),
    };
    const replayed = replay(m, currentTrace);
    const paramText = step.param !== undefined ? `(${JSON.stringify(step.param)})` : '';
    const stateText = replayed.ok ? ` -> ${JSON.stringify(replayed.finalState)}` : '';
    lines.push(`  ${i + 1}. [${step.kind}] ${step.action}${paramText}${stateText}`);
  }
  lines.push(`  trace JSON: ${JSON.stringify(trace)}`);
  return lines.join('\n');
}

function usage(): void {
  stderr.write('Usage: statewalk check [files...] [--write]\n');
}

async function main(): Promise<void> {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] !== 'check') {
    usage();
    exit(1);
  }

  let writeLock = false;
  const fileArgs: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--write') {
      writeLock = true;
    } else if (arg.startsWith('-')) {
      stderr.write(`Unknown option: ${arg}\n`);
      usage();
      exit(1);
    } else {
      fileArgs.push(resolve(cwd(), arg));
    }
  }

  const files: string[] = [];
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
        exit(1);
      }
      files.push(f);
    }
  } else {
    discoverModels(cwd(), files);
  }

  if (files.length === 0) {
    stderr.write('No *.model.ts files found.\n');
    exit(1);
  }

  let allPassed = true;

  for (const filePath of files) {
    const relPath = relative(cwd(), filePath) || filePath;
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
    } catch (err) {
      stderr.write(`FAIL ${relPath}: failed to import (${err instanceof Error ? err.message : String(err)})\n`);
      allPassed = false;
      continue;
    }

    let foundModel: Model<unknown> | null = null;
    if (isModel(mod['default'])) {
      foundModel = mod['default'];
    } else {
      for (const key of Object.keys(mod)) {
        if (isModel(mod[key])) {
          foundModel = mod[key];
          break;
        }
      }
    }

    if (foundModel === null) {
      stderr.write(`FAIL ${relPath}: no exported statewalk model found\n`);
      allPassed = false;
      continue;
    }

    const result = check(foundModel);
    if (!result.ok) {
      allPassed = false;
      stderr.write(`FAIL ${relPath}\n`);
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

    if (writeLock) {
      statSync(dirname(lockFile));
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
        allPassed = false;
        stderr.write(`FAIL ${relPath}: missing lockfile ${relLock} (run with --write)\n`);
      } else if (existingLock !== expectedLock) {
        allPassed = false;
        stderr.write(`FAIL ${relPath}: lockfile ${relLock} is out of date (run with --write)\n`);
      } else {
        stdout.write(`PASS ${relPath}\n`);
      }
    }
  }

  if (!allPassed) {
    exit(1);
  }
}

await main();
