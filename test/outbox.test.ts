import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import * as counterProd from './fixtures/counter-prod.ts';
import { buildOutbox, buildOutboxSpec } from './fixtures/reference-models.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = resolve(REPO_ROOT, 'dist/cli.js');
const DIST_INDEX_URL = new URL('../dist/index.js', import.meta.url).href;

function runCli(args: readonly string[], cwd: string): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  try {
    const out = execFileSync(execPath, [CLI_PATH, ...args], {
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

test('Outbox passes clean and bounded checks, yields shortest counterexamples, and replays them', () => {
  const result = check(buildOutbox());
  assert.equal(result.verdict, 'verified', JSON.stringify(result.failures, null, 2));
  assert.ok(result.states > 0);
  assert.ok(result.edges > 0);

  const skipReport = result.faults['skipOutboxOnCommit'];
  assert.ok(skipReport !== undefined);
  assert.deepEqual(skipReport.broken, ['canFinish', 'committedHasOutbox']);
  const commitViol = skipReport.violations['committedHasOutbox'];
  assert.ok(commitViol !== undefined);
  assert.equal(commitViol.trace.steps.length, 1);
  assert.equal(commitViol.trace.steps[0]?.action, 'commitTx');

  const replayedCommit = replay(buildOutbox(), commitViol.trace);
  assert.equal(replayedCommit.status, 'violated');
  assert.ok(replayedCommit.violated.includes('committedHasOutbox'));
  assert.equal(replayedCommit.finalState.dbCommitted, true);
  assert.equal(replayedCommit.finalState.outboxPhase, 'empty');

  const markReport = result.faults['markBeforeDeliver'];
  assert.ok(markReport !== undefined);
  assert.deepEqual(markReport.broken, ['canFinish', 'markPublishedRequiresDelivery', 'publishedImpliesDelivered']);

  const deliveredViol = markReport.violations['publishedImpliesDelivered'];
  assert.ok(deliveredViol !== undefined);
  assert.equal(deliveredViol.trace.steps.length, 4);
  assert.equal(deliveredViol.trace.steps[0]?.action, 'commitTx');
  assert.equal(deliveredViol.trace.steps[1]?.action, 'claimOutbox');
  assert.equal(deliveredViol.trace.steps[2]?.action, 'relayResult');
  assert.equal(deliveredViol.trace.steps[2]?.param, 'ack');
  assert.equal(deliveredViol.trace.steps[3]?.action, 'applyRelayEffect');

  const replayedDelivered = replay(buildOutbox(), deliveredViol.trace);
  assert.equal(replayedDelivered.status, 'violated');
  assert.ok(replayedDelivered.violated.includes('publishedImpliesDelivered'));
  assert.ok(replayedDelivered.violated.includes('markPublishedRequiresDelivery'));
  assert.equal(replayedDelivered.finalState.outboxPhase, 'published');
  assert.equal(replayedDelivered.finalState.brokerDelivered, false);

  const { reachable: _ignoredReachable, ...boundedBase } = buildOutboxSpec();
  const boundedModel = model({
    ...boundedBase,
    actions: {
      ...boundedBase.actions,
      claimOutbox: {
        when: (w) => w.outboxPhase === 'pending',
        next: (w) => ({
          ...w,
          outboxPhase: 'publishing' as const,
          attempts: w.attempts + 1,
        }),
      },
    },
    faults: {
      skipOutboxOnCommit: {
        swap: boundedBase.faults['skipOutboxOnCommit']!.swap,
        breaks: ['committedHasOutbox'],
      },
      markBeforeDeliver: {
        swap: boundedBase.faults['markBeforeDeliver']!.swap,
        breaks: ['publishedImpliesDelivered', 'markPublishedRequiresDelivery'],
      },
    },
    bound: (w) => w.attempts <= 2,
  });
  const boundedResult = check(boundedModel);
  assert.equal(boundedResult.verdict, 'verified_within_bound', JSON.stringify(boundedResult.failures, null, 2));
  assert.ok(boundedResult.truncatedByBound > 0);
});

test('check() enriches constant-field vacuity with stuck value and fault mismatch with sorted broken properties or none', () => {
  const prod = uses(counterProd);

  const caseAModel = model({
    subjects: { counter: prod },
    init: [{ n: 0, cap: 10 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ ...w, n: prod.inc(w.n) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
      bounded: { claim: 'n <= 2', holds: (w) => w.n <= 2 },
    },
    terminal: (w) => w.n === 2,
    faults: {
      jumpHigh: {
        swap: { 'counter.inc': (n: number) => n + 5 },
        breaks: ['nonNeg'],
      },
      noEffect: {
        swap: { 'counter.inc': (n: number) => n + 1 },
        breaks: ['bounded'],
      },
    },
  });

  const res = check(caseAModel);
  assert.equal(res.verdict, 'invalid_model');

  const capFailure = res.failures.find((f) => f.kind === 'vacuity' && f.message.includes('State field "cap"'));
  assert.ok(capFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    capFailure.message,
    'State field "cap" never changes value across reachable transitions (stuck at 10)',
  );

  const jumpFailure = res.failures.find((f) => f.kind === 'fault' && f.message.includes('Fault "jumpHigh"'));
  assert.ok(jumpFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    jumpFailure.message,
    'Fault "jumpHigh" did not break expected property "nonNeg" (actually broke: bounded, deadlock)',
  );

  const noneFailure = res.failures.find((f) => f.kind === 'fault' && f.message.includes('Fault "noEffect"'));
  assert.ok(noneFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    noneFailure.message,
    'Fault "noEffect" did not break expected property "bounded" (actually broke: none)',
  );
});

test('CLI statewalk check prints stuck value and actual broken properties to stderr', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statewalk-diag-'));
  try {
    writeFileSync(
      join(dir, 'prod.ts'),
      ['export function inc(n: number): number {', '  return n + 1;', '}', ''].join('\n'),
      'utf8',
    );
    const modelFile = join(dir, 'diag.model.ts');
    writeFileSync(
      modelFile,
      [
        `import { model, uses } from ${JSON.stringify(DIST_INDEX_URL)};`,
        'import * as prodMod from "./prod";',
        'const prod = uses(prodMod);',
        'export default model({',
        '  subjects: { counter: prod },',
        '  init: [{ n: 0, cap: 10 }],',
        '  actions: {',
        '    step: {',
        '      when: (w) => w.n < 2,',
        '      next: (w) => ({ ...w, n: prod.inc(w.n) }),',
        '    },',
        '  },',
        '  invariants: {',
        '    nonNeg: { claim: "n >= 0", holds: (w) => w.n >= 0 },',
        '    bounded: { claim: "n <= 2", holds: (w) => w.n <= 2 },',
        '  },',
        '  terminal: (w) => w.n === 2,',
        '  faults: {',
        '    jumpHigh: {',
        '      swap: { "counter.inc": (n: number) => n + 5 },',
        '      breaks: ["nonNeg"],',
        '    },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const res = runCli(['check', modelFile], dir);
    assert.equal(res.status, 1);
    assert.ok(
      res.stderr.includes('State field "cap" never changes value across reachable transitions (stuck at 10)'),
      res.stderr,
    );
    assert.ok(
      res.stderr.includes('Fault "jumpHigh" did not break expected property "nonNeg" (actually broke: bounded, deadlock)'),
      res.stderr,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check() distinguishes unfired action causes: self-loop, bound-pruned, both, and never-enabled', () => {
  const prod = uses(counterProd);

  const diagModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 2,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
      selfOnly: {
        when: (w) => w.n === 0,
        next: (w) => ({ n: w.n }),
      },
      prunedOnly: {
        when: (w) => w.n === 1,
        next: (w) => ({ n: prod.inc(w.n) + 1 }),
      },
      bothCauses: {
        when: (w) => w.n === 0 || w.n === 1,
        next: (w) => (w.n === 0 ? { n: 0 } : { n: prod.inc(w.n) + 1 }),
      },
      neverEnabled: {
        when: (w) => w.n === 99,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    bound: (w) => w.n <= 2,
    terminal: (w) => w.n === 2,
    faults: {
      negate: {
        swap: { 'counter.inc': () => -1 },
        breaks: ['nonNeg'],
      },
    },
  });

  const res = check(diagModel);
  assert.equal(res.verdict, 'invalid_model');

  const selfFailure = res.failures.find((f) => f.kind === 'vacuity' && f.message.includes('action "selfOnly" never fired'));
  assert.ok(selfFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    selfFailure.message,
    'action "selfOnly" never fired in any reachable state (all attempts were self-loops)',
  );

  const prunedFailure = res.failures.find((f) => f.kind === 'vacuity' && f.message.includes('action "prunedOnly" never fired'));
  assert.ok(prunedFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    prunedFailure.message,
    'action "prunedOnly" never fired in any reachable state (all attempts were pruned by bound())',
  );

  const bothFailure = res.failures.find((f) => f.kind === 'vacuity' && f.message.includes('action "bothCauses" never fired'));
  assert.ok(bothFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    bothFailure.message,
    'action "bothCauses" never fired in any reachable state (all attempts were self-loops or pruned by bound())',
  );

  const neverFailure = res.failures.find((f) => f.kind === 'vacuity' && f.message.includes('action "neverEnabled" never fired'));
  assert.ok(neverFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    neverFailure.message,
    'action "neverEnabled" never fired in any reachable state',
  );
});

test('check() reports deduplicated sorted stuck values across all init states and skips <absent> when concrete values exist', () => {
  const prod = uses(counterProd);

  type MultiWorld = { readonly n: number; readonly mode: string; readonly tag?: string };

  const multiInitModel = model<MultiWorld>({
    subjects: { counter: prod },
    init: [
      { n: 0, mode: 'b' },
      { n: 0, mode: 'a', tag: 'v1' },
      { n: 0, mode: 'b', tag: 'v1' },
    ],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ ...w, n: prod.inc(w.n) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      negate: {
        swap: { 'counter.inc': () => -1 },
        breaks: ['nonNeg'],
      },
    },
  });

  const res = check(multiInitModel);
  assert.equal(res.verdict, 'invalid_model');

  const modeFailure = res.failures.find((f) => f.kind === 'vacuity' && f.message.includes('State field "mode"'));
  assert.ok(modeFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    modeFailure.message,
    'State field "mode" never changes value across reachable transitions (stuck at "a", "b")',
  );

  const tagFailure = res.failures.find((f) => f.kind === 'vacuity' && f.message.includes('State field "tag"'));
  assert.ok(tagFailure !== undefined, JSON.stringify(res.failures, null, 2));
  assert.equal(
    tagFailure.message,
    'State field "tag" never changes value across reachable transitions (stuck at "v1")',
  );
});

test('check() distinguishes zero-goal reachable violations from unreachable-branch violations and preserves replay()', () => {
  const prod = uses(counterProd);

  const zeroGoalModel = model({
    subjects: { counter: prod },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w) => w.n < 1,
        next: (w) => ({ n: prod.inc(w.n) }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    reachable: {
      reachTen: { claim: 'n can reach 10', goal: (w) => w.n === 10 },
    },
    terminal: (w) => w.n === 1,
    faults: {
      negate: {
        swap: { 'counter.inc': () => -1 },
        breaks: ['nonNeg', 'reachTen'],
      },
    },
  });

  const zeroRes = check(zeroGoalModel);
  assert.equal(zeroRes.verdict, 'counterexample');
  const zeroFailure = zeroRes.failures.find((f) => f.kind === 'reachable' && f.property === 'reachTen');
  assert.ok(zeroFailure !== undefined, JSON.stringify(zeroRes.failures, null, 2));
  assert.equal(
    zeroFailure.message,
    '"reachTen" violated: n can reach 10 (no explored state satisfied goal())',
  );
  const zeroViol = zeroRes.violations.find((v) => v.property === 'reachTen');
  assert.ok(zeroViol !== undefined);
  assert.equal(zeroViol.claim, 'n can reach 10');
  assert.equal(zeroViol.trace.steps.length, 0);
  const zeroReplay = replay(zeroGoalModel, zeroViol.trace);
  assert.equal(zeroReplay.status, 'violated');
  assert.ok(zeroReplay.violated.includes('reachTen'));

  const branchModel = model({
    subjects: { counter: prod },
    init: [{ n: 0, branch: 'start' }],
    actions: {
      goGood: {
        when: (w) => w.branch === 'start',
        next: (w) => ({ n: prod.inc(w.n), branch: 'good' }),
      },
      goBad: {
        when: (w) => w.branch === 'start',
        next: (w) => ({ n: prod.inc(w.n), branch: 'bad' }),
      },
    },
    invariants: {
      nonNeg: { claim: 'n >= 0', holds: (w) => w.n >= 0 },
    },
    reachable: {
      reachGood: { claim: 'every state can reach good', goal: (w) => w.branch === 'good' },
    },
    terminal: (w) => w.branch !== 'start',
    faults: {
      negate: {
        swap: { 'counter.inc': () => -1 },
        breaks: ['nonNeg', 'reachGood'],
      },
    },
  });

  const branchRes = check(branchModel);
  assert.equal(branchRes.verdict, 'counterexample');
  const branchFailure = branchRes.failures.find((f) => f.kind === 'reachable' && f.property === 'reachGood');
  assert.ok(branchFailure !== undefined, JSON.stringify(branchRes.failures, null, 2));
  assert.equal(
    branchFailure.message,
    '"reachGood" violated: every state can reach good',
  );
  const branchViol = branchRes.violations.find((v) => v.property === 'reachGood');
  assert.ok(branchViol !== undefined);
  assert.equal(branchViol.claim, 'every state can reach good');
  const branchReplay = replay(branchModel, branchViol.trace);
  assert.equal(branchReplay.status, 'violated');
  assert.ok(branchReplay.violated.includes('reachGood'));
});
