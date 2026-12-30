#!/usr/bin/env node
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname, relative, resolve } from 'node:path';
import { argv, cwd, exit, stderr, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import { brandModel, isModel } from './brand.js';
import { check, replay } from './index.js';
import type { CheckFailure, CheckResult, JsonValue, Model, Trace } from './index.js';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);

class NonDeterministicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonDeterministicError';
  }
}

type GuardPatch =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'getter'; readonly get: () => never };

function forbidApi(api: string): () => never {
  return () => {
    throw new NonDeterministicError(`Non-deterministic API "${api}" is forbidden during model exploration`);
  };
}

function installDeterministicClockAndRng(): () => void {
  const g = globalThis as Record<string, unknown>;
  const OrigDate = globalThis.Date;
  const perfObj = typeof g['performance'] === 'object' && g['performance'] !== null ? (g['performance'] as Record<string, unknown>) : null;
  const cryptoObj = typeof g['crypto'] === 'object' && g['crypto'] !== null ? (g['crypto'] as Record<string, unknown>) : null;
  const processObj = typeof g['process'] === 'object' && g['process'] !== null ? (g['process'] as Record<string, unknown>) : null;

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
        return forbidApi('Date.now()');
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const restoreFns: Array<() => void> = [];
  const patchOwn = (obj: Record<string, unknown>, key: string, patch: GuardPatch, label: string): void => {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc !== undefined) {
      if (desc.configurable) {
        if (patch.kind === 'getter') {
          Object.defineProperty(obj, key, {
            get: patch.get,
            configurable: true,
            ...(desc.enumerable !== undefined ? { enumerable: desc.enumerable } : {}),
          });
        } else {
          Object.defineProperty(obj, key, {
            value: patch.value,
            configurable: true,
            writable: true,
            ...(desc.enumerable !== undefined ? { enumerable: desc.enumerable } : {}),
          });
        }
        restoreFns.push(() => {
          Object.defineProperty(obj, key, desc);
        });
      } else if (patch.kind === 'value' && desc.writable === true) {
        const prev = obj[key];
        obj[key] = patch.value;
        if (obj[key] !== patch.value) {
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
    if (patch.kind === 'getter') {
      Object.defineProperty(obj, key, {
        get: patch.get,
        configurable: true,
        enumerable: true,
      });
    } else {
      Object.defineProperty(obj, key, {
        value: patch.value,
        configurable: true,
        writable: true,
        enumerable: true,
      });
    }
    restoreFns.push(() => {
      delete obj[key];
    });
  };

  const patchChain = (root: Record<string, unknown>, key: string, patch: GuardPatch, label: string): void => {
    let cur: object | null = root;
    while (cur !== null && cur !== Object.prototype) {
      const rec = cur as Record<string, unknown>;
      if (Object.getOwnPropertyDescriptor(rec, key) !== undefined) {
        patchOwn(rec, key, patch, label);
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  };

  try {
    patchOwn(g, 'Date', { kind: 'value', value: GuardedDate }, 'globalThis.Date');
    patchOwn(OrigDate as unknown as Record<string, unknown>, 'now', { kind: 'value', value: forbidApi('Date.now()') }, 'Date.now');
    patchOwn(OrigDate.prototype as unknown as Record<string, unknown>, 'constructor', { kind: 'value', value: GuardedDate }, 'Date.prototype.constructor');
    patchOwn(Math as unknown as Record<string, unknown>, 'random', { kind: 'value', value: forbidApi('Math.random()') }, 'Math.random');
    if (perfObj !== null) {
      patchChain(perfObj, 'now', { kind: 'value', value: forbidApi('performance.now()') }, 'performance.now');
      patchChain(perfObj, 'mark', { kind: 'value', value: forbidApi('performance.mark()') }, 'performance.mark');
      patchChain(perfObj, 'measure', { kind: 'value', value: forbidApi('performance.measure()') }, 'performance.measure');
      patchChain(perfObj, 'timeOrigin', { kind: 'getter', get: forbidApi('performance.timeOrigin') }, 'performance.timeOrigin');
      patchChain(perfObj, 'eventLoopUtilization', { kind: 'value', value: forbidApi('performance.eventLoopUtilization()') }, 'performance.eventLoopUtilization');
      patchChain(perfObj, 'nodeTiming', { kind: 'getter', get: forbidApi('performance.nodeTiming') }, 'performance.nodeTiming');
    }
    if (cryptoObj !== null) {
      patchChain(cryptoObj, 'randomUUID', { kind: 'value', value: forbidApi('crypto.randomUUID()') }, 'crypto.randomUUID');
      patchChain(cryptoObj, 'getRandomValues', { kind: 'value', value: forbidApi('crypto.getRandomValues()') }, 'crypto.getRandomValues');
    }
    if (processObj !== null) {
      const hrtimeDesc = Object.getOwnPropertyDescriptor(processObj, 'hrtime');
      const origHrtime =
        hrtimeDesc !== undefined
          ? 'value' in hrtimeDesc && typeof hrtimeDesc.value === 'function'
            ? (hrtimeDesc.value as unknown as Record<string, unknown>)
            : null
          : typeof processObj['hrtime'] === 'function'
            ? (processObj['hrtime'] as unknown as Record<string, unknown>)
            : null;
      const guardedHrtime = Object.assign(forbidApi('process.hrtime()'), {
        bigint: forbidApi('process.hrtime.bigint()'),
      });
      patchChain(processObj, 'hrtime', { kind: 'value', value: guardedHrtime }, 'process.hrtime');
      if (origHrtime !== null) {
        patchChain(origHrtime, 'bigint', { kind: 'value', value: forbidApi('process.hrtime.bigint()') }, 'process.hrtime.bigint');
      }
      patchChain(processObj, 'uptime', { kind: 'value', value: forbidApi('process.uptime()') }, 'process.uptime');
      patchChain(processObj, 'cpuUsage', { kind: 'value', value: forbidApi('process.cpuUsage()') }, 'process.cpuUsage');
      patchChain(processObj, 'resourceUsage', { kind: 'value', value: forbidApi('process.resourceUsage()') }, 'process.resourceUsage');
    }
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      for (let i = restoreFns.length - 1; i >= 0; i -= 1) {
        restoreFns[i]!();
      }
    };
  } catch (err) {
    for (let i = restoreFns.length - 1; i >= 0; i -= 1) {
      restoreFns[i]!();
    }
    throw err;
  }
}

function withDeterministicClockAndRng<T>(fn: () => T): T {
  const restore = installDeterministicClockAndRng();
  try {
    return fn();
  } finally {
    restore();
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
  readonly unknownReachables?: readonly string[];
  readonly faults: Readonly<Record<string, Readonly<Record<string, number>>>>;
};

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const CANDIDATE_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'] as const;

function buildRelativeCandidates(specifier: string): readonly string[] {
  const suffixIndex = specifier.search(/[?#]/);
  const basePath = suffixIndex === -1 ? specifier : specifier.slice(0, suffixIndex);
  const suffix = suffixIndex === -1 ? '' : specifier.slice(suffixIndex);
  if (basePath !== '.' && basePath !== '..' && !basePath.startsWith('./') && !basePath.startsWith('../')) {
    return [];
  }
  if (basePath === '.' || basePath === '..' || basePath.endsWith('/')) {
    const dirBase = basePath.replace(/\/+$/, '');
    return CANDIDATE_EXTENSIONS.map((ext) => `${dirBase}/index${ext}${suffix}`);
  }
  if (basePath.endsWith('.js')) return [`${basePath.slice(0, -3)}.ts${suffix}`];
  if (basePath.endsWith('.mjs')) return [`${basePath.slice(0, -4)}.mts${suffix}`];
  if (basePath.endsWith('.cjs')) return [`${basePath.slice(0, -4)}.cts${suffix}`];
  if (basePath.endsWith('.ts') || basePath.endsWith('.mts') || basePath.endsWith('.cts')) {
    return [];
  }
  return [
    ...CANDIDATE_EXTENSIONS.map((ext) => `${basePath}${ext}${suffix}`),
    ...CANDIDATE_EXTENSIONS.map((ext) => `${basePath}/index${ext}${suffix}`),
  ];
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
        for (const candidate of buildRelativeCandidates(specifier)) {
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

function sortedRecord<V>(entries: readonly (readonly [string, V])[]): Record<string, V> {
  const sorted = [...entries].sort((a, b) => compareCodePoints(a[0], b[0]));
  const out = Object.create(null) as Record<string, V>;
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
  const subjects = sortedRecord(
    Object.keys(result.subjects).map(
      (subjectName) => [subjectName, [...(result.subjects[subjectName] ?? [])].sort()] as const,
    ),
  );
  const actions = Object.keys(spec.actions).sort();
  const environment = spec.environment !== undefined ? Object.keys(spec.environment).sort() : [];
  const invariants = sortedRecord(
    Object.keys(spec.invariants).map((k) => [k, spec.invariants[k]!.claim] as const),
  );
  const steps = sortedRecord(
    spec.steps !== undefined ? Object.keys(spec.steps).map((k) => [k, spec.steps![k]!.claim] as const) : [],
  );
  const reachable = sortedRecord(
    spec.reachable !== undefined ? Object.keys(spec.reachable).map((k) => [k, spec.reachable![k]!.claim] as const) : [],
  );
  const faults = sortedRecord(
    Object.keys(spec.faults).map((faultName) => {
      const report = result.faults[faultName];
      const brokenEntries: Array<readonly [string, number]> = [];
      for (const prop of report?.broken ?? []) {
        const violation = report?.violations[prop];
        if (violation !== undefined) {
          brokenEntries.push([prop, violation.trace.steps.length]);
        }
      }
      return [faultName, sortedRecord(brokenEntries)] as const;
    }),
  );
  return {
    verdict: result.verdict,
    subjects,
    actions,
    environment,
    invariants,
    ...(Object.keys(steps).length > 0 ? { steps } : {}),
    ...(Object.keys(reachable).length > 0 ? { reachable } : {}),
    ...(result.unknownReachables.length > 0 ? { unknownReachables: [...result.unknownReachables].sort() } : {}),
    faults,
  };
}

function splitLines(text: string): readonly string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmed.length === 0 ? [] : trimmed.split('\n');
}

function diffLineArrays(before: readonly string[], after: readonly string[]): readonly string[] {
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

  if (m * n > 250_000) {
    return [...a.map((line) => `- ${line}`), ...b.map((line) => `+ ${line}`)];
  }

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

  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + (j + 1)] ?? 0)) {
      lines.push(`- ${a[i]!}`);
      i += 1;
    } else {
      lines.push(`+ ${b[j]!}`);
      j += 1;
    }
  }
  while (i < m) {
    lines.push(`- ${a[i]!}`);
    i += 1;
  }
  while (j < n) {
    lines.push(`+ ${b[j]!}`);
    j += 1;
  }
  return lines;
}

function formatLineDiff(before: string, after: string): string {
  const diff = diffLineArrays(splitLines(before), splitLines(after));
  if (diff.length > 0) {
    return diff.join('\n');
  }
  return diffLineArrays(before.split('\n'), after.split('\n')).join('\n');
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

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    if (!aIsArray || !bIsArray || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!jsonValuesEqual(a[key], b[key])) return false;
  }
  return true;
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
  if (prev === next) return;
  for (const key of Object.keys(prev)) {
    const path = joinDiffPath(prefix, key);
    if (!Object.prototype.hasOwnProperty.call(next, key)) {
      changes.push(`-${path}`);
    } else {
      const prevVal = prev[key];
      const nextVal = next[key];
      if (prevVal === nextVal) {
        continue;
      }
      if (isPlainObject(prevVal) && isPlainObject(nextVal)) {
        collectObjectDiffs(prevVal, nextVal, path, changes);
      } else if (!jsonValuesEqual(prevVal, nextVal)) {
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
  if (prev === next) return '(no state change)';
  if (isPlainObject(prev) && isPlainObject(next)) {
    const changes: string[] = [];
    collectObjectDiffs(prev, next, '', changes);
    return changes.length === 0 ? '(no state change)' : changes.join(', ');
  }
  return jsonValuesEqual(prev, next) ? '(no state change)' : JSON.stringify(next);
}

function modelWithoutReachable(m: Model<JsonValue>): Model<JsonValue> {
  if (m.spec.reachable === undefined) return m;
  const { reachable: _ignored, ...specWithoutReachable } = m.spec;
  return brandModel({ spec: specWithoutReachable });
}

function isExecutionErrorKind(kind: CheckFailure<JsonValue>['kind']): boolean {
  return kind === 'determinism' || kind === 'purity' || kind === 'soundness';
}

function formatTrace(m: Model<JsonValue>, failure: CheckFailure<JsonValue> & { readonly trace: Trace<JsonValue> }): string {
  const { trace } = failure;
  const replayed = replay(modelWithoutReachable(m), trace);
  const hasReplayError = replayed.status === 'error';
  const hasFallbackError = !hasReplayError && isExecutionErrorKind(failure.kind);
  const errorText = hasReplayError ? replayed.error : hasFallbackError ? failure.message : undefined;
  const errorStep = hasReplayError ? replayed.failedStep : hasFallbackError ? failure.failedStep : undefined;
  const isLimit = failure.kind === 'limit';
  const lines: string[] = [];
  if (trace.fault !== undefined) {
    lines.push(`  fault: ${trace.fault}`);
  }
  lines.push(`  init: ${JSON.stringify(trace.init)}`);
  for (let i = 0; i < trace.steps.length; i += 1) {
    const step = trace.steps[i]!;
    const paramText = step.param !== undefined ? `(${JSON.stringify(step.param)})` : '';
    let stateText = '';
    if (errorText !== undefined && errorStep === i) {
      if (isLimit && i === trace.steps.length - 1 && i + 1 < replayed.states.length) {
        stateText = ` -> ${formatStateDiff(replayed.states[i], replayed.states[i + 1])}`;
      } else {
        stateText = ` -> ERROR: ${errorText}`;
      }
    } else if (errorStep === undefined || i < errorStep) {
      if (i + 1 < replayed.states.length) {
        stateText = ` -> ${formatStateDiff(replayed.states[i], replayed.states[i + 1])}`;
      }
    }
    lines.push(`  ${i + 1}. [${step.kind}] ${step.action}${paramText}${stateText}`);
  }
  if (errorText !== undefined && (errorStep === undefined || errorStep >= trace.steps.length)) {
    lines.push(`  error: ${errorText}`);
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
    exit(2);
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
      exit(2);
    } else {
      fileArgs.push(resolve(cwd(), arg));
    }
  }

  const files: string[] = [];
  const discoveredLocks: string[] = [];
  if (fileArgs.length > 0) {
    for (const f of fileArgs) {
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(f);
      } catch {
        st = null;
      }
      if (st?.isSymbolicLink()) {
        stderr.write(`Symlinked model file not supported: ${f}\n`);
        exit(2);
      }
      if (st === null || !st.isFile()) {
        stderr.write(`Model file not found: ${f}\n`);
        exit(2);
      }
      files.push(f);
    }
  } else {
    discoverFiles(cwd(), files, discoveredLocks);
  }

  if (files.length === 0) {
    if (fileArgs.length === 0 && discoveredLocks.length > 0) {
      for (const lockFile of discoveredLocks) {
        const relLock = relative(cwd(), lockFile) || lockFile;
        stderr.write(`FAIL ${relLock}: orphan lockfile (matching *.model.ts file not found)\n`);
      }
      exit(1);
    }
    stderr.write('No *.model.ts files found.\n');
    exit(2);
  }

  const lockOwners = new Map<string, string[]>();
  for (const filePath of files) {
    const lockFile = lockPathFor(filePath);
    const owners = lockOwners.get(lockFile) ?? [];
    owners.push(filePath);
    lockOwners.set(lockFile, owners);
  }
  let hasLockCollision = false;
  for (const [lockFile, owners] of [...lockOwners.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
    if (owners.length > 1) {
      hasLockCollision = true;
      const relLock = relative(cwd(), lockFile) || lockFile;
      const relOwners = owners.map((p) => relative(cwd(), p) || p).join(', ');
      stderr.write(`FAIL ${relLock}: multiple model files map to the same lockfile (${relOwners})\n`);
    }
  }
  if (hasLockCollision) {
    exit(1);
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
    let restoreDeterminism: () => void;
    try {
      restoreDeterminism = installDeterministicClockAndRng();
    } catch (err) {
      if (err instanceof NonDeterministicError) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath} (invalid_model)\n`);
        stderr.write(`- [determinism] ${err.message}\n`);
        continue;
      }
      throw err;
    }
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
    } catch (err) {
      restoreDeterminism();
      if (err instanceof NonDeterministicError) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath} (invalid_model)\n`);
        stderr.write(`- [determinism] ${err.message}\n`);
        continue;
      }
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
      restoreDeterminism();
      stderr.write(`FAIL ${relPath}: no exported statewalk model found\n`);
      hasLoadError = true;
      continue;
    }
    if (foundModels.size > 1) {
      restoreDeterminism();
      stderr.write(`FAIL ${relPath}: file exports ${foundModels.size} models; export exactly one model per file\n`);
      hasLoadError = true;
      continue;
    }

    const foundModel = Array.from(foundModels)[0]!;
    let outcome: { readonly result: CheckResult<JsonValue>; readonly formattedTraces: readonly (string | undefined)[] };
    try {
      outcome = (() => {
        const checkResult = check(foundModel);
        const formattedTraces =
          checkResult.verdict === 'counterexample' || checkResult.verdict === 'invalid_model'
            ? checkResult.failures.map((failure) =>
                failure.trace !== undefined ? formatTrace(foundModel, { ...failure, trace: failure.trace }) : undefined,
              )
            : [];
        return { result: checkResult, formattedTraces };
      })();
    } catch (err) {
      restoreDeterminism();
      if (err instanceof NonDeterministicError) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath} (invalid_model)\n`);
        stderr.write(`- [determinism] ${err.message}\n`);
        continue;
      }
      throw err;
    }
    restoreDeterminism();
    const { result, formattedTraces } = outcome;
    if (result.verdict === 'counterexample' || result.verdict === 'invalid_model') {
      hasCheckFailure = true;
      stderr.write(`FAIL ${relPath} (${result.verdict})\n`);
      for (let i = 0; i < result.failures.length; i += 1) {
        const failure = result.failures[i]!;
        stderr.write(`- [${failure.kind}] ${failure.message}\n`);
        const traceText = formattedTraces[i];
        if (traceText !== undefined) {
          stderr.write(`${traceText}\n`);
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
      try {
        writeFileSync(lockFile, expectedLock, 'utf8');
        stdout.write(`PASS ${relPath} (wrote ${relLock})\n`);
      } catch (err) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath}: failed to write lockfile ${relLock} (${err instanceof Error ? err.message : String(err)})\n`);
      }
    } else {
      let existingLock: string | null = null;
      let lockReadError: string | null = null;
      try {
        existingLock = readFileSync(lockFile, 'utf8');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          existingLock = null;
        } else {
          lockReadError = err instanceof Error ? err.message : String(err);
        }
      }
      if (lockReadError !== null) {
        hasCheckFailure = true;
        stderr.write(`FAIL ${relPath}: failed to read lockfile ${relLock} (${lockReadError})\n`);
      } else if (existingLock === null) {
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
    exit(2);
  }
  if (hasCheckFailure) {
    exit(1);
  }
}

await main();
