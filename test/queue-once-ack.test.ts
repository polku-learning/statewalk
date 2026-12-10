import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';

type Effect =
  | { readonly type: 'send'; readonly attempt: number }
  | { readonly type: 'ack' }
  | { readonly type: 'dlq' };

type Outcome = 'ok' | 'temp_fail' | 'perm_fail';

type QueueWorld = {
  readonly phase: 'queued' | 'running' | 'applying' | 'dlq_queued' | 'dlq_running' | 'done' | 'lost';
  readonly attempt: number;
  readonly inQueue: boolean;
  readonly inFlight: boolean;
  readonly inDlq: boolean;
  readonly done: boolean;
  readonly effects: readonly Effect[];
};

const MAX_ENVELOPES = 2;

const queueProd = {
  onResult(outcome: Outcome, attempt: number, maxEnvelopes: number): readonly Effect[] {
    if (outcome === 'ok') {
      return [{ type: 'ack' }];
    }
    if (outcome === 'perm_fail' || attempt >= maxEnvelopes) {
      return [{ type: 'dlq' }, { type: 'ack' }];
    }
    return [{ type: 'send', attempt: attempt + 1 }, { type: 'ack' }];
  },
};

test('QueueOnceAck passes clean, ackBeforeSend yields exact 4-step shortest counterexample, replay reproduces it', () => {
  const prod = uses(queueProd);

  const queueModel = model<QueueWorld>({
    init: [
      {
        phase: 'queued',
        attempt: 1,
        inQueue: true,
        inFlight: false,
        inDlq: false,
        done: false,
        effects: [],
      },
    ],
    actions: {
      deliver: {
        when: (w) => w.phase === 'queued' && w.inQueue,
        next: (w) => ({ ...w, phase: 'running', inFlight: true }),
      },
      handle: {
        params: () => ['ok', 'temp_fail', 'perm_fail'] as const,
        when: (w) => w.phase === 'running' && w.inFlight,
        next: (w, outcome: Outcome) => ({
          ...w,
          phase: 'applying',
          effects: prod.onResult(outcome, w.attempt, MAX_ENVELOPES),
        }),
      },
      applyEffect: {
        when: (w) => w.phase === 'applying' && w.effects.length > 0,
        next: (w) => {
          const head = w.effects[0]!;
          const rest = w.effects.slice(1);
          if (head.type === 'send') {
            return { ...w, attempt: head.attempt, inQueue: true, effects: rest };
          }
          if (head.type === 'dlq') {
            return { ...w, inDlq: true, effects: rest };
          }
          if (w.inDlq) {
            return { ...w, phase: 'dlq_queued', inQueue: false, inFlight: false, effects: rest };
          }
          if (rest.length === 0 && w.attempt === 1) {
            return { ...w, phase: 'done', inQueue: false, inFlight: false, done: true, effects: rest };
          }
          if (rest.length === 0 && w.attempt > 1) {
            return { ...w, phase: 'queued', inQueue: true, inFlight: false, effects: rest };
          }
          return { ...w, inQueue: false, effects: rest };
        },
      },
      dlqDeliver: {
        when: (w) => w.phase === 'dlq_queued' && w.inDlq,
        next: (w) => ({ ...w, phase: 'dlq_running', inFlight: true }),
      },
      dlqFinalize: {
        when: (w) => w.phase === 'dlq_running' && w.inFlight,
        next: (w) => ({ ...w, phase: 'done', inDlq: false, inFlight: false, done: true }),
      },
    },
    environment: {
      crash: {
        when: (w) => w.inFlight && (w.phase === 'running' || w.phase === 'applying' || w.phase === 'dlq_running'),
        next: (w) => {
          if (w.inDlq) {
            return { ...w, phase: 'dlq_queued', inFlight: false, effects: [] };
          }
          if (w.inQueue) {
            return { ...w, phase: 'queued', inFlight: false, effects: [] };
          }
          return { ...w, phase: 'lost', inFlight: false, effects: [] };
        },
      },
      sendFails: {
        when: (w) => w.phase === 'applying' && w.effects[0]?.type === 'send',
        next: (w) => {
          if (w.inQueue) {
            return { ...w, phase: 'dlq_queued', inQueue: false, inFlight: false, inDlq: true, effects: [] };
          }
          return { ...w, phase: 'lost', inFlight: false, effects: [] };
        },
      },
    },
    invariants: {
      noSilentJobLoss: {
        claim: 'A job is always done, queued, in DLQ, or in flight',
        holds: (w) => w.done || w.inQueue || w.inDlq || w.inFlight,
      },
    },
    reachable: {
      canFinish: {
        claim: 'Every reachable state can eventually complete',
        goal: (w) => w.done,
      },
    },
    terminal: (w) => w.done,
    faults: {
      ackBeforeSend: {
        swap: {
          onResult(outcome: Outcome, attempt: number, maxEnvelopes: number): readonly Effect[] {
            if (outcome === 'ok') {
              return [{ type: 'ack' }];
            }
            if (outcome === 'perm_fail' || attempt >= maxEnvelopes) {
              return [{ type: 'dlq' }, { type: 'ack' }];
            }
            return [{ type: 'ack' }, { type: 'send', attempt: attempt + 1 }];
          },
        },
        breaks: ['noSilentJobLoss', 'canFinish'],
      },
    },
  });

  const result = check(queueModel);
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  assert.ok(result.states > 0);
  assert.ok(result.edges > 0);

  const faultReport = result.faults['ackBeforeSend'];
  assert.ok(faultReport !== undefined);
  assert.deepEqual(faultReport.broken, ['canFinish', 'noSilentJobLoss']);

  const lossViolation = faultReport.violations['noSilentJobLoss'];
  assert.ok(lossViolation !== undefined);
  assert.equal(lossViolation.trace.steps.length, 4);
  assert.equal(lossViolation.trace.steps[0]?.action, 'deliver');
  assert.equal(lossViolation.trace.steps[1]?.action, 'handle');
  assert.equal(lossViolation.trace.steps[1]?.param, 'temp_fail');
  assert.equal(lossViolation.trace.steps[2]?.action, 'applyEffect');
  assert.equal(lossViolation.trace.steps[3]?.kind, 'environment');

  const replayed = replay(queueModel, lossViolation.trace);
  assert.equal(replayed.ok, true, replayed.error);
  assert.ok(replayed.violated.includes('noSilentJobLoss'));
  assert.equal(replayed.finalState.phase, 'lost');
});
