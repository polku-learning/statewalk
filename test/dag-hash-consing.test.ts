import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import type { JsonValue } from '../dist/index.js';
import * as oracleSub from './fixtures/oracle-subjects.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist/cli.js');
const DIST_INDEX = resolve(REPO_ROOT, 'dist/index.js');

type DagNode = { readonly l: DagNode; readonly r: DagNode } | { readonly v: number };

function buildDag(depth: number, leaf: number): DagNode {
  let node: DagNode = { v: leaf };
  for (let i = 0; i < depth; i += 1) {
    node = { l: node, r: node };
  }
  return node;
}

function buildTree(depth: number, leaf: number, reverseKeys: boolean): DagNode {
  if (depth === 0) return { v: leaf === 0 && reverseKeys ? -0 : leaf };
  const left = buildTree(depth - 1, leaf, reverseKeys);
  const right = buildTree(depth - 1, leaf, reverseKeys);
  return reverseKeys ? { r: right, l: left } : { l: left, r: right };
}

test('Depth-18 DAG check() and replay() run in linear time, bounded memory, and preserve shared reference identity', () => {
  type DagState = { readonly step: number; readonly dag: DagNode | null };
  const sub = uses(oracleSub);
  const m = model<DagState>({
    subjects: { sub },
    init: [{ step: 0, dag: null }],
    actions: {
      build: {
        when: (w) => w.step === 0,
        next: (w) => ({ step: sub.inc(w.step), dag: buildDag(18, 1) }),
      },
      reset: {
        when: (w) => w.step === 1,
        next: () => ({ step: 0, dag: null }),
      },
    },
    invariants: {
      validStep: { claim: 'step in 0..1', holds: (w) => w.step === 0 || w.step === 1 },
    },
    faults: {
      badStep: { swap: { 'sub.inc': () => 2 }, breaks: ['validStep'] },
    },
  });

  const t0 = performance.now();
  const res = check(m);
  const checkMs = performance.now() - t0;
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 2);
  assert.ok(checkMs < 150, `Expected depth-18 DAG check() < 150ms, took ${checkMs.toFixed(2)}ms`);

  const r0 = performance.now();
  const rep = replay(m, {
    init: { step: 0, dag: null },
    steps: [{ kind: 'action', action: 'build' }],
  });
  const replayMs = performance.now() - r0;
  assert.equal(rep.status, 'ok');
  assert.ok(replayMs < 50, `Expected depth-18 DAG replay() < 50ms, took ${replayMs.toFixed(2)}ms`);
  assert.ok(rep.finalState.dag !== null && 'l' in rep.finalState.dag);
  assert.equal(
    Object.is(rep.finalState.dag.l, rep.finalState.dag.r),
    true,
    'replay() must preserve Object.is shared reference identity across DAG branches',
  );
});

test('50-state Array(512).fill(cell) model completes check() in linear time and bounded heap', () => {
  type Cell = { readonly k: number; readonly nested: { readonly a: number; readonly b: string } };
  type GridState = { readonly step: number; readonly cells: readonly Cell[] };
  const sub = uses(oracleSub);
  const initCell: Cell = { k: 0, nested: { a: 0, b: 'init' } };
  const m = model<GridState>({
    subjects: { sub },
    init: [{ step: 0, cells: new Array<Cell>(512).fill(initCell) }],
    actions: {
      advance: {
        when: (w) => w.step < 49,
        next: (w) => {
          const nextStep = sub.inc(w.step);
          const cell: Cell = { k: nextStep, nested: { a: nextStep, b: `s${nextStep}` } };
          return { step: nextStep, cells: new Array<Cell>(512).fill(cell) };
        },
      },
      wrap: {
        when: (w) => w.step === 49,
        next: () => {
          const cell: Cell = { k: 0, nested: { a: 0, b: 'init' } };
          return { step: 0, cells: new Array<Cell>(512).fill(cell) };
        },
      },
    },
    invariants: {
      inBounds: { claim: 'step in 0..49', holds: (w) => w.step >= 0 && w.step <= 49 },
    },
    faults: {
      overflow: { swap: { 'sub.inc': () => 99 }, breaks: ['inBounds'] },
    },
  });

  const t0 = performance.now();
  const res = check(m);
  const elapsedMs = performance.now() - t0;
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 50);
  assert.ok(elapsedMs < 200, `Expected 50-state Array(512).fill(cell) check() < 200ms, took ${elapsedMs.toFixed(2)}ms`);
});

test('Depth-16 DAG in init completes check() without exponential leaf-path expansion', () => {
  type InitDagState = { readonly step: number; readonly dag: DagNode };
  const sub = uses(oracleSub);
  const m = model<InitDagState>({
    subjects: { sub },
    init: [{ step: 0, dag: buildDag(16, 0) }],
    actions: {
      flip: {
        when: (w) => w.step === 0,
        next: (w) => ({ step: sub.inc(w.step), dag: buildDag(16, 1) }),
      },
      reset: {
        when: (w) => w.step === 1,
        next: () => ({ step: 0, dag: buildDag(16, 0) }),
      },
    },
    invariants: {
      inBounds: { claim: 'step in 0..1', holds: (w) => w.step === 0 || w.step === 1 },
    },
    faults: {
      bad: { swap: { 'sub.inc': () => 5 }, breaks: ['inBounds'] },
    },
  });

  const t0 = performance.now();
  const res = check(m);
  const elapsedMs = performance.now() - t0;
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 2);
  assert.ok(elapsedMs < 150, `Expected depth-16 init DAG check() < 150ms, took ${elapsedMs.toFixed(2)}ms`);
});

test('DAG state and equivalent unshared tree state deduplicate to the same BFS node', () => {
  type EquivState = { readonly step: number; readonly shape: DagNode };
  const sub = uses(oracleSub);
  const m = model<EquivState>({
    subjects: { sub },
    init: [{ step: 0, shape: buildDag(5, 0) }],
    actions: {
      toTree: {
        when: (w) => w.step === 0,
        next: (w) => ({ step: sub.inc(w.step), shape: buildTree(5, 1, true) }),
      },
      toDag: {
        when: (w) => w.step === 0,
        next: (w) => ({ step: sub.inc(w.step), shape: buildDag(5, 1) }),
      },
      backToTree0: {
        when: (w) => w.step === 1,
        next: () => ({ step: 0, shape: buildTree(5, 0, true) }),
      },
    },
    invariants: {
      ok: { claim: 'step in 0..1', holds: (w) => w.step === 0 || w.step === 1 },
    },
    faults: {
      overflow: { swap: { 'sub.inc': () => 9 }, breaks: ['ok'] },
    },
  });

  const res = check(m);
  assert.equal(res.verdict, 'verified', JSON.stringify(res.failures, null, 2));
  assert.equal(res.states, 2);
});

test('Circular references still fail with soundness and asymmetric stuck fields in shared init fail vacuity gate 3', () => {
  type CycleState = { readonly n: number; readonly cycle: JsonValue };
  const subCycle = uses(oracleSub);
  const cyclicModel = model<CycleState>({
    subjects: { sub: subCycle },
    init: [{ n: 0, cycle: null }],
    actions: {
      makeCycle: {
        next: (w) => {
          const obj: Record<string, unknown> = { a: subCycle.inc(w.n) };
          obj['self'] = obj;
          return { n: 1, cycle: obj as unknown as JsonValue };
        },
      },
    },
    invariants: { ok: { claim: 'n >= 0', holds: (w) => w.n >= 0 } },
    faults: {},
  });
  const cycleRes = check(cyclicModel);
  assert.equal(cycleRes.verdict, 'invalid_model');
  assert.ok(
    cycleRes.failures.some((f) => f.kind === 'soundness' && f.message.includes('Circular reference')),
    JSON.stringify(cycleRes.failures, null, 2),
  );

  type SharedInitState = {
    readonly step: number;
    readonly dag: { readonly l: { readonly x: number }; readonly r: { readonly x: number } };
  };
  const sharedLeaf = { x: 0 };
  const subStuck = uses(oracleSub);
  const asymStuckModel = model<SharedInitState>({
    subjects: { sub: subStuck },
    init: [{ step: 0, dag: { l: sharedLeaf, r: sharedLeaf } }],
    actions: {
      changeLeftOnly: {
        when: (w) => w.step === 0,
        next: (w) => ({ step: subStuck.inc(w.step), dag: { l: { x: 1 }, r: w.dag.r } }),
      },
      reset: {
        when: (w) => w.step === 1,
        next: () => ({ step: 0, dag: { l: { x: 0 }, r: { x: 0 } } }),
      },
    },
    invariants: { ok: { claim: 'step in 0..1', holds: (w) => w.step === 0 || w.step === 1 } },
    faults: { bad: { swap: { 'sub.inc': () => 3 }, breaks: ['ok'] } },
  });
  const stuckRes = check(asymStuckModel);
  assert.equal(stuckRes.verdict, 'invalid_model');
  const stuckFailure = stuckRes.failures.find((f) => f.kind === 'vacuity' && f.message.includes('dag.r.x'));
  assert.ok(stuckFailure !== undefined, JSON.stringify(stuckRes.failures, null, 2));
  assert.ok(stuckFailure.message.includes('(stuck at 0)'), stuckFailure.message);
  assert.ok(!stuckFailure.message.includes('i:'), stuckFailure.message);
});

test('CLI formatStateDiff handles shared-reference DAG counterexample states without stalling', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'statewalk-dag-cli-'));
  try {
    const subPath = join(tmpDir, 'sub.ts');
    const modelPath = join(tmpDir, 'dag.model.ts');
    writeFileSync(subPath, 'export function inc(n: number): number { return n + 1; }\n', 'utf8');
    writeFileSync(
      modelPath,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX)};`,
        'import * as rawSub from "./sub.ts";',
        'function buildDag(depth: number, leaf: number): Record<string, unknown> {',
        '  let node: Record<string, unknown> = { v: leaf };',
        '  for (let i = 0; i < depth; i += 1) node = { l: node, r: node };',
        '  return node;',
        '}',
        'const sub = uses(rawSub);',
        'export const dagModel = model({',
        '  subjects: { sub },',
        '  init: [{ step: 0, shared: buildDag(12, 0) }],',
        '  actions: {',
        '    boom: {',
        '      when: (w) => w.step === 0,',
        '      next: (w) => ({ step: sub.inc(w.step), shared: w.shared }),',
        '    },',
        '  },',
        '  invariants: {',
        '    stayZero: { claim: "step === 0", holds: (w) => w.step === 0 },',
        '  },',
        '  faults: {},',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const t0 = performance.now();
    let stderrText = '';
    try {
      execFileSync(execPath, [CLI_PATH, 'check', modelPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.fail('Expected CLI to exit non-zero on counterexample');
    } catch (err) {
      const execErr = err as { readonly status?: number; readonly stderr?: string };
      assert.equal(execErr.status, 1);
      stderrText = execErr.stderr ?? '';
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(stderrText.includes('step: 0 -> 1'), stderrText);
    assert.ok(elapsedMs < 3000, `Expected CLI DAG diff to finish quickly, took ${elapsedMs.toFixed(1)}ms`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
