import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const CLI = resolve(import.meta.dirname, '../dist/cli.js');

function runCli(
  args: readonly string[],
  cwd: string,
): { readonly code: number; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const PROD_SRC = 'export function inc(n: number): number { return n + 1; }\n';
const MODEL_SRC = `
import { model, uses } from 'statewalk';
import * as prod from './prod.ts';
const sub = uses(prod);
export default model({
  subjects: { sub },
  init: [{ n: 0 }],
  actions: { step: { when: (w) => w.n < 1, next: (w) => ({ n: sub.inc(w.n) }) } },
  invariants: { ok: { claim: 'ok', holds: (w) => w.n <= 1 } },
  terminal: (w) => w.n >= 1,
  faults: { bad: { swap: { 'sub.inc': (n) => n + 2 }, breaks: ['ok'] } },
});
`;

test('#79 CLI reports orphan lock when last model removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw79-'));
  try {
    writeFileSync(join(dir, 'a.model.lock.json'), '{}\n');
    const r = runCli(['check'], dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /orphan lockfile/);
    assert.match(r.stderr, /a\.model\.lock\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#93 CLI refuses lockfile basename collision before writing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw93-'));
  try {
    writeFileSync(join(dir, 'prod.ts'), PROD_SRC);
    writeFileSync(join(dir, 'foo.model.ts'), MODEL_SRC);
    writeFileSync(join(dir, 'foo.model.mts'), MODEL_SRC);
    const r = runCli(['check', '--write', join(dir, 'foo.model.ts'), join(dir, 'foo.model.mts')], dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /same lockfile/);
    assert.throws(() => lstatSync(join(dir, 'foo.model.lock.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#96 CLI rejects symlinked model file selection consistently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw96-'));
  try {
    mkdirSync(join(dir, 'real'));
    writeFileSync(join(dir, 'prod.ts'), PROD_SRC);
    writeFileSync(join(dir, 'real', 'prod.ts'), PROD_SRC);
    writeFileSync(join(dir, 'real', 'shared.model.ts'), MODEL_SRC);
    symlinkSync(join(dir, 'real', 'shared.model.ts'), join(dir, 'link.model.ts'));
    const r = runCli(['check', join(dir, 'link.model.ts')], dir);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Symlinked model file not supported/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#87 CLI reports lockfile read I/O errors distinctly from missing lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw87-'));
  try {
    writeFileSync(join(dir, 'prod.ts'), PROD_SRC);
    writeFileSync(join(dir, 'a.model.ts'), MODEL_SRC);
    mkdirSync(join(dir, 'a.model.lock.json'));
    const r = runCli(['check', join(dir, 'a.model.ts')], dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /failed to read lockfile/);
    assert.doesNotMatch(r.stderr, /missing lockfile/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#92 CLI guards module-init captured clock helpers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw92-'));
  try {
    writeFileSync(join(dir, 'prod.ts'), 'export function inc(n: number): number { return n + 1; }\nexport function stamp(): number { return 0; }\n');
    writeFileSync(join(dir, 'clock.model.ts'), `
import { model, uses } from 'statewalk';
import * as prod from './prod.ts';
const now = Date.now;
const sub = uses(prod);
export default model({
  subjects: { sub },
  init: [{ n: 0 }],
  actions: { step: { when: (w) => w.n < 1, next: (w) => { now(); sub.stamp(); return { n: sub.inc(w.n) }; } } },
  invariants: { ok: { claim: 'ok', holds: (w) => w.n <= 1 } },
  terminal: (w) => w.n >= 1,
  faults: { bad: { swap: { 'sub.inc': (n) => n + 2 }, breaks: ['ok'] } },
});
`);
    const r = runCli(['check', join(dir, 'clock.model.ts')], dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr + r.stdout, /determinism|Date\.now|Non-deterministic/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#83 limit trace keeps frontier diff when replay sees later invariant error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw83-'));
  try {
    writeFileSync(join(dir, 'prod.ts'), 'export function inc(n: number): number { return n + 1; }\n');
    writeFileSync(join(dir, 'm.model.ts'), `
import { model, uses } from 'statewalk';
import * as prod from './prod.ts';
const sub = uses(prod);
export default model({
  subjects: { sub },
  init: [{ n: 0 }],
  actions: { step: { when: (w) => w.n < 10, next: (w) => ({ n: sub.inc(w.n) }) } },
  invariants: { ok: { claim: 'ok', holds: (w) => { if (w.n === 3) throw new Error('boom-at-3'); return w.n <= 10; } } },
  terminal: (w) => w.n >= 10,
  maxStates: 3,
  faults: { bad: { swap: { 'sub.inc': (n) => n + 2 }, breaks: ['ok'] } },
});
`);
    const r = runCli(['check', join(dir, 'm.model.ts')], dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /n: 2 -> 3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
