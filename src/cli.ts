#!/usr/bin/env node
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname, relative, resolve } from 'node:path';
import process, { argv, cwd, stderr, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import { isModel } from './brand.js';
import { check, replay } from './index.js';
import type { CheckResult, JsonValue, Model, Trace } from './index.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);

class NonDeterministicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonDeterministicError';
  }
}

function withDeterministicClockAndRng<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const OrigDate = globalThis.Date;
  const perfObj = typeof g['performance'] === 'object' && g['performance'] !== null ? (g['performance'] as Record<string, unknown>) : null;
  const cryptoObj = typeof g['crypto'] === 'object' && g['crypto'] !== null ? (g['crypto'] as Record<string, unknown>) : null;

  const GuardedDate: DateConstructor = new Proxy(OrigDate, {
    apply(): never {
      throw new NonDeterministicError('Non-deterministic API "Date()" is forbidden during model exploration');
    },
    construct(target, args: readonly unknown[], newTarget): Date {
      if (args.length === 0) throw new NonDeterministicError('Non-deterministic API "new Date()" is forbidden during model exploration');
      return Reflect.construct(target, args, newTarget === GuardedDate ? target : newTarget) as Date;
    },
    get(target, prop, receiver): unknown {
      if (prop === 'now') {
        return () => {
          throw new NonDeterministicError('Non-deterministic API "Date.now()" is forbidden during model exploration');
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const restoreFns: Array<() => void> = [];
  const patchProp = (obj: Record<string, unknown>, key: string, replacement: unknown, label: string): void => {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc !== undefined) {
      if (desc.configurable) {
        Object.defineProperty(obj, key, {
          value: replacement,
          configurable: true,
          writable: true,
          ...(desc.enumerable !== undefined ? { enumerable: desc.enumerable } : {}),
        });
        restoreFns.push(() => {
          Object.defineProperty(obj, key, desc);
        });
      } else if (desc.writable === true) {
        const prev = obj[key];
        obj[key] = replacement;
        if (obj[key] !== replacement) {
          throw new NonDeterministicError(`Cannot guard "${label}": property assignment did not take effect`);
        }
        restoreFns.push(() => {
          obj[key] = prev;
        });
      } else {
        throw new NonDeterministicError(`Cannot guard "${label}": descriptor is non-configurable and non-writable`);
      }
      return;
    }
    if (!Object.isExtensible(obj)) {
      throw new NonDeterministicError(`Cannot guard "${label}": host object is not extensible`);
    }
    Object.defineProperty(obj, key, {
      value: replacement,
      configurable: true,
      writable: true,
      enumerable: true,
    });
    restoreFns.push(() => {
      delete obj[key];
    });
  };

  try {
    patchProp(g, 'Date', GuardedDate, 'globalThis.Date');
    patchProp(
      OrigDate as unknown as Record<string, unknown>,
      'now',
      () => {
        throw new NonDeterministicError('Non-deterministic API "Date.now()" is forbidden during model exploration');
      },
      'Date.now',
    );
    patchProp(
      Math as unknown as Record<string, unknown>,
      'random',
      () => {
        throw new NonDeterministicError('Non-deterministic API "Math.random()" is forbidden during model exploration');
      },
      'Math.random',
    );
    if (perfObj !== null && typeof perfObj['now'] === 'function') {
      patchProp(
        perfObj,
        'now',
        () => {
          throw new NonDeterministicError('Non-deterministic API "performance.now()" is forbidden during model exploration');
        },
        'performance.now',
      );
    }
    if (cryptoObj !== null && typeof cryptoObj['randomUUID'] === 'function') {
      patchProp(
        cryptoObj,
        'randomUUID',
        () => {
          throw new NonDeterministicError('Non-deterministic API "crypto.randomUUID()" is forbidden during model exploration');
        },
        'crypto.randomUUID',
      );
    }
    if (cryptoObj !== null && typeof cryptoObj['getRandomValues'] === 'function') {
      patchProp(
        cryptoObj,
        'getRandomValues',
        () => {
          throw new NonDeterministicError('Non-deterministic API "crypto.getRandomValues()" is forbidden during model exploration');
        },
        'crypto.getRandomValues',
      );
    }
    return fn();
  } finally {
    for (let i = restoreFns.length - 1; i >= 0; i -= 1) {
      restoreFns[i]!();
    }
  }
}

type LockSummary = {
  readonly verdict: 'verified' | 'verified_within_bound';
  readonly subjects: Readonly<Record<string, readonly string[]>>;
  readonly actions: readonly string[];
  readonly environment: readonly string[];
  readonly invariants: Readonly<Record<string, string>>;
  readonly steps?: Readonly<Record<string, string>>;
  readonly reachable?: Readonly<Record<string, string>>;
  readonly faults: Readonly<Record<string, Readonly<Record<string, number>>>>;
};

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function installTsResolveHooks(): void {
  const selfIndexUrl = new URL('./index.js', import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'statewalk') {
        return { url: selfIndexUrl, shortCircuit: true };
      }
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
  entries.sort((a, b) => compareCodePoints(a.name, b.name));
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
  const sorted = [...entries].sort((a, b) => compareCodePoints(a[0], b[0]));
  const out: Record<string, string> = {};
  for (const [k, v] of sorted) {
    out[k] = v;
  }
  return out;
}

function buildLock(
  m: Model<JsonValue>,
  result: Extract<CheckResult<JsonValue>, { readonly verdict: 'verified' | 'verified_within_bound' }>,
): LockSummary {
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
  const faults: Record<string, Readonly<Record<string, number>>> = {};
  for (const faultName of Object.keys(spec.faults).sort()) {
    const report = result.faults[faultName];
    const brokenSteps: Record<string, number> = {};
    for (const prop of [...(report?.broken ?? [])].sort()) {
      const violation = report?.violations[prop];
      if (violation !== undefined) {
        brokenSteps[prop] = violation.trace.steps.length;
      }
    }
    faults[faultName] = brokenSteps;
  }
  return {
    verdict: result.verdict,
    subjects,
    actions,
    environment,
    invariants,
    ...(Object.keys(steps).length > 0 ? { steps } : {}),
    ...(Object.keys(reachable).length > 0 ? { reachable } : {}),
    faults,
  };
}

function splitLines(text: string): readonly string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmed.length === 0 ? [] : trimmed.split('\n');
}

const DIFF_CONTEXT_LINES = 2;
const MAX_LCS_CELLS = 250_000;
const JSON_BLOCK_KEY_LINE = /^"((?:\\.|[^"\\])*)"\s*:\s*[{\[]$/;

type DiffEntry =
  | { readonly kind: 'context'; readonly beforeIndex: number; readonly afterIndex: number; readonly text: string }
  | { readonly kind: 'remove'; readonly beforeIndex: number; readonly afterIndex: number; readonly text: string }
  | { readonly kind: 'add'; readonly beforeIndex: number; readonly afterIndex: number; readonly text: string };

type DiffEditEntry = Extract<DiffEntry, { readonly kind: 'remove' | 'add' }>;

type DiffHunk = {
  readonly beforeStart: number;
  readonly beforeCount: number;
  readonly afterStart: number;
  readonly afterCount: number;
  readonly section?: string;
  readonly entries: readonly DiffEntry[];
};

function computeDiffEntries(before: readonly string[], after: readonly string[]): readonly DiffEntry[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  const a = before.slice(start, beforeEnd);
  const b = after.slice(start, afterEnd);
  const m = a.length;
  const n = b.length;

  if (m === 0 && n === 0) {
    return [];
  }

  const entries: DiffEntry[] = [];
  for (let idx = 0; idx < start; idx += 1) {
    entries.push({ kind: 'context', beforeIndex: idx, afterIndex: idx, text: before[idx]! });
  }

  if (m * n > MAX_LCS_CELLS) {
    for (let i = 0; i < m; i += 1) {
      entries.push({ kind: 'remove', beforeIndex: start + i, afterIndex: start, text: a[i]! });
    }
    for (let j = 0; j < n; j += 1) {
      entries.push({ kind: 'add', beforeIndex: beforeEnd, afterIndex: start + j, text: b[j]! });
    }
  } else {
    const cols = n + 1;
    const table = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) {
          table[i * cols + j] = (table[(i + 1) * cols + (j + 1)] ?? 0) + 1;
        } else {
          const down = table[(i + 1) * cols + j] ?? 0;
          const right = table[i * cols + (j + 1)] ?? 0;
          table[i * cols + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        entries.push({ kind: 'context', beforeIndex: start + i, afterIndex: start + j, text: a[i]! });
        i += 1;
        j += 1;
      } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + (j + 1)] ?? 0)) {
        entries.push({ kind: 'remove', beforeIndex: start + i, afterIndex: start + j, text: a[i]! });
        i += 1;
      } else {
        entries.push({ kind: 'add', beforeIndex: start + i, afterIndex: start + j, text: b[j]! });
        j += 1;
      }
    }
    while (i < m) {
      entries.push({ kind: 'remove', beforeIndex: start + i, afterIndex: start + j, text: a[i]! });
      i += 1;
    }
    while (j < n) {
      entries.push({ kind: 'add', beforeIndex: start + i, afterIndex: start + j, text: b[j]! });
      j += 1;
    }
  }

  for (let k = 0; beforeEnd + k < before.length; k += 1) {
    entries.push({
      kind: 'context',
      beforeIndex: beforeEnd + k,
      afterIndex: afterEnd + k,
      text: before[beforeEnd + k]!,
    });
  }

  return entries;
}

function formatKeyStack(stack: readonly { readonly indent: number; readonly key: string }[]): string {
  let path = '';
  for (const frame of stack) {
    path = joinDiffPath(path, frame.key);
  }
  return path;
}

function computeJsonEnclosingPaths(lines: readonly string[]): readonly string[] {
  const stack: Array<{ readonly indent: number; readonly key: string }> = [];
  const paths: string[] = [];
  for (const line of lines) {
    let indent = 0;
    while (indent < line.length && line[indent] === ' ') {
      indent += 1;
    }
    const trimmed = line.slice(indent);
    if (trimmed.length === 0) {
      paths.push(formatKeyStack(stack));
      continue;
    }
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    paths.push(formatKeyStack(stack));
    if (indent > 0 && indent % 2 === 0) {
      const match = JSON_BLOCK_KEY_LINE.exec(trimmed);
      if (match !== null) {
        try {
          const decoded: unknown = JSON.parse(`"${match[1]!}"`);
          if (typeof decoded === 'string') {
            stack.push({ indent, key: decoded });
          }
        } catch {
          continue;
        }
      }
    }
  }
  return paths;
}

function resolveHunkSection(
  firstEdit: DiffEditEntry,
  beforePaths: readonly string[],
  afterPaths: readonly string[],
): string | undefined {
  const primary = firstEdit.kind === 'remove' ? beforePaths[firstEdit.beforeIndex] : afterPaths[firstEdit.afterIndex];
  if (primary !== undefined && primary.length > 0) {
    return primary;
  }
  const fallback = firstEdit.kind === 'remove' ? afterPaths[firstEdit.afterIndex] : beforePaths[firstEdit.beforeIndex];
  return fallback !== undefined && fallback.length > 0 ? fallback : undefined;
}

function createDiffHunk(
  entries: readonly DiffEntry[],
  windowStart: number,
  windowEnd: number,
  firstEdit: DiffEditEntry,
  beforePaths: readonly string[],
  afterPaths: readonly string[],
): DiffHunk {
  const hunkEntries = entries.slice(windowStart, windowEnd + 1);
  let beforeCount = 0;
  let afterCount = 0;
  for (const entry of hunkEntries) {
    if (entry.kind === 'context') {
      beforeCount += 1;
      afterCount += 1;
    } else if (entry.kind === 'remove') {
      beforeCount += 1;
    } else {
      afterCount += 1;
    }
  }
  const firstEntry = hunkEntries[0]!;
  const beforeStart = beforeCount === 0 ? firstEntry.beforeIndex : firstEntry.beforeIndex + 1;
  const afterStart = afterCount === 0 ? firstEntry.afterIndex : firstEntry.afterIndex + 1;
  const section = resolveHunkSection(firstEdit, beforePaths, afterPaths);
  return {
    beforeStart,
    beforeCount,
    afterStart,
    afterCount,
    ...(section !== undefined ? { section } : {}),
    entries: hunkEntries,
  };
}

function buildDiffHunks(before: readonly string[], after: readonly string[]): readonly DiffHunk[] {
  const entries = computeDiffEntries(before, after);
  const editIndices: number[] = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    if (entries[idx]!.kind !== 'context') {
      editIndices.push(idx);
    }
  }
  if (editIndices.length === 0) {
    return [];
  }

  const beforePaths = computeJsonEnclosingPaths(before);
  const afterPaths = computeJsonEnclosingPaths(after);
  const hunks: DiffHunk[] = [];

  let firstEditIdx = editIndices[0]!;
  let windowStart = Math.max(0, firstEditIdx - DIFF_CONTEXT_LINES);
  let windowEnd = Math.min(entries.length - 1, firstEditIdx + DIFF_CONTEXT_LINES);

  for (let k = 1; k < editIndices.length; k += 1) {
    const editIdx = editIndices[k]!;
    const nextStart = Math.max(0, editIdx - DIFF_CONTEXT_LINES);
    const nextEnd = Math.min(entries.length - 1, editIdx + DIFF_CONTEXT_LINES);
    if (nextStart <= windowEnd + 1) {
      windowEnd = Math.max(windowEnd, nextEnd);
    } else {
      hunks.push(
        createDiffHunk(entries, windowStart, windowEnd, entries[firstEditIdx]! as DiffEditEntry, beforePaths, afterPaths),
      );
      firstEditIdx = editIdx;
      windowStart = nextStart;
      windowEnd = nextEnd;
    }
  }

  hunks.push(
    createDiffHunk(entries, windowStart, windowEnd, entries[firstEditIdx]! as DiffEditEntry, beforePaths, afterPaths),
  );
  return hunks;
}

function formatDiffHunks(hunks: readonly DiffHunk[]): string {
  const lines: string[] = [];
  for (const hunk of hunks) {
    const coords = `@@ -${hunk.beforeStart},${hunk.beforeCount} +${hunk.afterStart},${hunk.afterCount} @@`;
    lines.push(hunk.section !== undefined ? `${coords} ${hunk.section}` : coords);
    for (const entry of hunk.entries) {
      if (entry.kind === 'context') {
        lines.push(`  ${entry.text}`);
      } else if (entry.kind === 'remove') {
        lines.push(`- ${entry.text}`);
      } else {
        lines.push(`+ ${entry.text}`);
      }
    }
  }
  return lines.join('\n');
}

function formatLineDiff(before: string, after: string): string {
  const hunks = buildDiffHunks(splitLines(before), splitLines(after));
  if (hunks.length > 0) {
    return formatDiffHunks(hunks);
  }
  return formatDiffHunks(buildDiffHunks(before.split('\n'), after.split('\n')));
}

function lockPathFor(modelPath: string): string {
  const ext = extname(modelPath);
  const base = ext.length > 0 ? modelPath.slice(0, -ext.length) : modelPath;
  return `${base}.lock.json`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalKey(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalKey(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalKey(obj[k])}`).join(',')}}`;
}

const SAFE_DIFF_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function joinDiffPath(prefix: string, key: string): string {
  if (SAFE_DIFF_KEY.test(key)) {
    return prefix.length === 0 ? key : `${prefix}.${key}`;
  }
  const quoted = JSON.stringify(key);
  return prefix.length === 0 ? quoted : `${prefix}[${quoted}]`;
}

function collectObjectDiffs(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
  prefix: string,
  changes: string[],
): void {
  for (const key of Object.keys(prev)) {
    const path = joinDiffPath(prefix, key);
    if (!Object.prototype.hasOwnProperty.call(next, key)) {
      changes.push(`-${path}`);
    } else {
      const prevVal = prev[key];
      const nextVal = next[key];
      if (canonicalKey(prevVal) === canonicalKey(nextVal)) {
        continue;
      }
      if (isPlainObject(prevVal) && isPlainObject(nextVal)) {
        collectObjectDiffs(prevVal, nextVal, path, changes);
      } else {
        changes.push(`${path}: ${JSON.stringify(prevVal)} -> ${JSON.stringify(nextVal)}`);
      }
    }
  }
  for (const key of Object.keys(next)) {
    if (!Object.prototype.hasOwnProperty.call(prev, key)) {
      changes.push(`+${joinDiffPath(prefix, key)}: ${JSON.stringify(next[key])}`);
    }
  }
}

function formatStateDiff(prev: unknown, next: unknown): string {
  if (isPlainObject(prev) && isPlainObject(next)) {
    if (canonicalKey(prev) === canonicalKey(next)) {
      return '(no state change)';
    }
    const changes: string[] = [];
    collectObjectDiffs(prev, next, '', changes);
    return changes.length === 0 ? '(no state change)' : changes.join(', ');
  }
  return canonicalKey(prev) === canonicalKey(next) ? '(no state change)' : JSON.stringify(next);
}

function modelWithoutReachable(m: Model<JsonValue>): Model<JsonValue> {
  if (m.spec.reachable === undefined) return m;
  const { reachable: _ignored, ...specWithoutReachable } = m.spec;
  return { spec: specWithoutReachable };
}

function formatTrace(m: Model<JsonValue>, trace: Trace): string {
  const replayed = replay(modelWithoutReachable(m), trace);
  const lines: string[] = [];
  if (trace.fault !== undefined) {
    lines.push(`  fault: ${trace.fault}`);
  }
  lines.push(`  init: ${JSON.stringify(trace.init)}`);
  for (let i = 0; i < trace.steps.length; i += 1) {
    const step = trace.steps[i]!;
    const paramText = step.param !== undefined ? `(${JSON.stringify(step.param)})` : '';
    let stateText = '';
    if (replayed.status === 'error' && replayed.failedStep === i) {
      stateText = ` -> ERROR: ${replayed.error}`;
    } else if (i + 1 < replayed.states.length) {
      stateText = ` -> ${formatStateDiff(replayed.states[i], replayed.states[i + 1])}`;
    }
    lines.push(`  ${i + 1}. [${step.kind}] ${step.action}${paramText}${stateText}`);
  }
  if (replayed.status === 'error' && (replayed.failedStep === undefined || replayed.failedStep >= trace.steps.length)) {
    lines.push(`  error: ${replayed.error}`);
  }
  lines.push(`  trace JSON: ${JSON.stringify(trace)}`);
  return lines.join('\n');
}

function usage(): void {
  stderr.write('Usage: statewalk check [files...] [--write]\n');
}

async function main(): Promise<number> {
  const args = argv.slice(2);
  if (args.length === 0 || args[0] !== 'check') {
    usage();
    return 2;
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
      return 2;
    } else {
      fileArgs.push(resolve(cwd(), arg));
    }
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
        return 2;
      }
      files.push(f);
    }
  } else {
    discoverFiles(cwd(), files, discoveredLocks);
  }

  if (files.length === 0) {
    stderr.write('No *.model.ts files found.\n');
    return 2;
  }

  installTsResolveHooks();

  let hasLoadError = false;
  let hasCheckFailure = false;

  if (fileArgs.length === 0) {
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

    const foundModels = new Set<Model<JsonValue>>();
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
    let result: CheckResult<JsonValue>;
    try {
      result = withDeterministicClockAndRng(() => check(foundModel));
    } catch (err) {
      if (err instanceof NonDeterministicError) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath} (invalid_model)\n`);
        stderr.write(`- [determinism] ${err.message}\n`);
        continue;
      }
      throw err;
    }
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

    const summary = buildLock(foundModel, result);
    const expectedLock = JSON.stringify(summary, null, 2) + '\n';
    const { verdict, states, edges, truncatedByBound, maxShortestSteps } = result;
    const exploration = { file: relPath, verdict, states, edges, truncatedByBound, maxShortestSteps, faults: summary.faults };
    stdout.write(`EXPLORATION ${JSON.stringify(exploration)}\n`);
    const lockFile = lockPathFor(filePath);
    const relLock = relative(cwd(), lockFile) || lockFile;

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
        stderr.write(`FAIL ${relPath}: lockfile ${relLock} is out of date\n`);
        const diff = formatLineDiff(existingLock, expectedLock);
        if (diff.length > 0) {
          stderr.write(`${diff}\n`);
        }
        stderr.write(`Run with --write to update ${relLock}\n`);
      } else {
        stdout.write(`PASS ${relPath}\n`);
      }
    }
  }

  if (hasLoadError) {
    return 2;
  }
  if (hasCheckFailure) {
    return 1;
  }
  return 0;
}

process.exitCode = await main();
