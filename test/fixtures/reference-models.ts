import { model, uses } from '../../dist/index.js';
import type { Model, ModelSpec } from '../../dist/index.js';
import * as cacheProd from './cache-prod.ts';
import type { CacheState } from './cache-prod.ts';
import * as grantProd from './grant-prod.ts';
import * as outboxProd from './outbox-prod.ts';
import type { OutboxPhase, RelayEffect, RelayOutcome } from './outbox-prod.ts';
import * as queueProd from './queue-prod.ts';
import type { Effect, Outcome } from './queue-prod.ts';

export type QueueWorld = {
  readonly phase: 'queued' | 'running' | 'applying' | 'dlq_queued' | 'dlq_running' | 'done' | 'lost';
  readonly attempt: number;
  readonly inQueue: boolean;
  readonly inFlight: boolean;
  readonly inDlq: boolean;
  readonly done: boolean;
  readonly effects: readonly Effect[];
};

export type GrantWorld = {
  readonly remaining: number;
  readonly frozen: boolean;
};

export type ReqState = 'idle' | 'waiting' | 'got_ok' | 'got_err';

export type CacheWorld = {
  readonly secretsHealthy: boolean;
  readonly cacheState: CacheState;
  readonly cacheGen: number;
  readonly r1State: ReqState;
  readonly r1Gen: number;
  readonly r2State: ReqState;
  readonly r2Gen: number;
  readonly r2AfterRecovery: boolean;
};

export type OutboxWorld = {
  readonly dbCommitted: boolean;
  readonly outboxPhase: OutboxPhase;
  readonly brokerDelivered: boolean;
  readonly attempts: number;
  readonly effects: readonly RelayEffect[];
};

const MAX_ENVELOPES = 2;

function bothFinished(w: CacheWorld): boolean {
  return (w.r1State === 'got_ok' || w.r1State === 'got_err') && (w.r2State === 'got_ok' || w.r2State === 'got_err');
}

export function buildQueueOnceAckSpec(
  subjectMod: typeof queueProd = queueProd,
): ModelSpec<QueueWorld> {
  const prod = uses(subjectMod);
  const init: readonly QueueWorld[] = [
    {
      phase: 'queued',
      attempt: 1,
      inQueue: true,
      inFlight: false,
      inDlq: false,
      done: false,
      effects: [],
    },
  ];
  return model({
    subjects: { queue: prod },
    init,
    actions: {
      deliver: {
        when: (w) => w.phase === 'queued' && w.inQueue,
        next: (w) => ({ ...w, phase: 'running', inFlight: true }),
      },
      handle: {
        params: () => ['ok', 'temp_fail', 'perm_fail'] as const,
        when: (w) => w.phase === 'running' && w.inFlight,
        next: (w, outcome) => ({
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
          'queue.onResult'(outcome: Outcome, attempt: number, maxEnvelopes: number): readonly Effect[] {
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
  }).spec;
}

export function buildQueueOnceAck(): Model<QueueWorld> {
  return model(buildQueueOnceAckSpec());
}

export function buildCoverageGrantSpec(
  subjectMod: typeof grantProd = grantProd,
): ModelSpec<GrantWorld> {
  const prod = uses(subjectMod);
  const init: readonly GrantWorld[] = [{ remaining: 2, frozen: false }];
  return model({
    subjects: { grant: prod },
    init,
    actions: {
      apply: {
        params: () => [1, 2] as const,
        when: (w, amount) => prod.canApply(w.remaining, w.frozen, amount),
        next: (w, amount) => ({ ...w, remaining: prod.applyGrant(w.remaining, amount) }),
      },
      freeze: {
        when: (w) => !w.frozen && w.remaining > 0,
        next: (w) => ({ ...w, frozen: true }),
      },
      unfreeze: {
        when: (w) => w.frozen,
        next: (w) => ({ ...w, frozen: false }),
      },
    },
    invariants: {
      nonNegative: {
        claim: 'Remaining grant count is never negative',
        holds: (w) => w.remaining >= 0,
      },
    },
    steps: {
      neverApplyWhileFrozen: {
        claim: 'A frozen grant never has remaining coverage applied',
        holds: (prev, step, next) => !(prev.frozen && step.action === 'apply' && next.remaining < prev.remaining),
      },
    },
    reachable: {
      canExhaust: {
        claim: 'Every reachable state can eventually exhaust remaining coverage',
        goal: (w) => w.remaining === 0,
      },
    },
    terminal: (w) => w.remaining === 0 && !w.frozen,
    faults: {
      skipFrozenCheck: {
        swap: {
          'grant.canApply'(remaining: number, _frozen: boolean, amount: number): boolean {
            return remaining >= amount;
          },
        },
        breaks: ['neverApplyWhileFrozen'],
      },
      allowOverdraw: {
        swap: {
          'grant.canApply'(remaining: number, frozen: boolean, _amount: number): boolean {
            return !frozen && remaining > 0;
          },
        },
        breaks: ['nonNegative', 'canExhaust'],
      },
    },
  }).spec;
}

export function buildCoverageGrant(): Model<GrantWorld> {
  return model(buildCoverageGrantSpec());
}

export function buildConfigSecretCacheSpec(
  subjectMod: typeof cacheProd = cacheProd,
): ModelSpec<CacheWorld> {
  const prod = uses(subjectMod);
  return {
    subjects: { cache: prod },
    init: [
      {
        secretsHealthy: false,
        cacheState: 'empty',
        cacheGen: 0,
        r1State: 'idle',
        r1Gen: 0,
        r2State: 'idle',
        r2Gen: 0,
        r2AfterRecovery: false,
      },
    ],
    actions: {
      r1StartMiss: {
        when: (w) => w.r1State === 'idle' && w.cacheState === 'empty' && w.cacheGen < 2,
        next: (w) => ({
          ...w,
          cacheState: 'pending',
          cacheGen: w.cacheGen + 1,
          r1State: 'waiting',
          r1Gen: w.cacheGen + 1,
        }),
      },
      r1JoinOrHit: {
        when: (w) => w.r1State === 'idle' && w.cacheState !== 'empty',
        next: (w) => ({
          ...w,
          r1State: 'waiting',
          r1Gen: w.cacheGen,
        }),
      },
      r2JoinOrHit: {
        when: (w) => w.r2State === 'idle' && w.cacheState !== 'empty',
        next: (w) => ({
          ...w,
          r2State: 'waiting',
          r2Gen: w.cacheGen,
          r2AfterRecovery: w.secretsHealthy && w.r1State === 'got_err',
        }),
      },
      r2StartMiss: {
        when: (w) => w.r2State === 'idle' && w.cacheState === 'empty' && w.cacheGen < 2,
        next: (w) => ({
          ...w,
          cacheState: 'pending',
          cacheGen: w.cacheGen + 1,
          r2State: 'waiting',
          r2Gen: w.cacheGen + 1,
          r2AfterRecovery: w.secretsHealthy && w.r1State === 'got_err',
        }),
      },
      r1CompleteOk: {
        when: (w) => w.r1State === 'waiting' && w.cacheState === 'resolved_ok' && w.cacheGen === w.r1Gen,
        next: (w) => ({ ...w, r1State: 'got_ok' }),
      },
      r1CompleteErr: {
        when: (w) =>
          w.r1State === 'waiting' &&
          (w.cacheState === 'resolved_err' || w.r1Gen < w.cacheGen || (w.cacheState === 'empty' && w.r1Gen === w.cacheGen)),
        next: (w) => ({
          ...w,
          r1State: 'got_err',
          cacheState: prod.nextCacheOnError(w.cacheState, w.cacheGen === w.r1Gen),
        }),
      },
      r2CompleteOk: {
        when: (w) => w.r2State === 'waiting' && w.cacheState === 'resolved_ok' && w.cacheGen === w.r2Gen,
        next: (w) => ({ ...w, r2State: 'got_ok' }),
      },
      r2CompleteErr: {
        when: (w) =>
          w.r2State === 'waiting' &&
          (w.cacheState === 'resolved_err' || w.r2Gen < w.cacheGen || (w.cacheState === 'empty' && w.r2Gen === w.cacheGen)),
        next: (w) => ({
          ...w,
          r2State: 'got_err',
          cacheState: prod.nextCacheOnError(w.cacheState, w.cacheGen === w.r2Gen),
        }),
      },
    },
    environment: {
      secretsRecover: {
        when: (w) => !w.secretsHealthy && !bothFinished(w),
        next: (w) => ({ ...w, secretsHealthy: true }),
      },
      resolveOk: {
        when: (w) => w.cacheState === 'pending' && w.secretsHealthy,
        next: (w) => ({ ...w, cacheState: 'resolved_ok' }),
      },
      resolveErr: {
        when: (w) => w.cacheState === 'pending' && !w.secretsHealthy,
        next: (w) => ({ ...w, cacheState: 'resolved_err' }),
      },
    },
    invariants: {
      noPermanentFailureLatch: {
        claim: 'Failed first request does not leave cache latched in resolved_err for idle second request',
        holds: (w) => !(w.r1State === 'got_err' && w.r2State === 'idle') || w.cacheState !== 'resolved_err',
      },
      postRecoveryRequestSucceeds: {
        claim: 'A second request arriving after recovery never receives got_err',
        holds: (w) => !w.r2AfterRecovery || w.r2State !== 'got_err',
      },
    },
    terminal: (w) => bothFinished(w),
    faults: {
      LatchOnError: {
        swap: {
          'cache.nextCacheOnError'(cacheState: CacheState): CacheState {
            return cacheState;
          },
        },
        breaks: ['noPermanentFailureLatch', 'postRecoveryRequestSucceeds'],
      },
    },
  };
}

export function buildConfigSecretCache(): Model<CacheWorld> {
  return model(buildConfigSecretCacheSpec());
}

export function buildOutboxSpec(
  subjectMod: typeof outboxProd = outboxProd,
): ModelSpec<OutboxWorld> {
  const prod = uses(subjectMod);
  const init: readonly OutboxWorld[] = [
    {
      dbCommitted: false,
      outboxPhase: 'empty',
      brokerDelivered: false,
      attempts: 0,
      effects: [],
    },
  ];
  return model({
    subjects: { outbox: prod },
    init,
    actions: {
      commitTx: {
        when: (w) => !w.dbCommitted && w.outboxPhase === 'empty',
        next: (w) => {
          const plan = prod.planCommit();
          return { ...w, dbCommitted: plan.dbCommitted, outboxPhase: plan.outboxPhase };
        },
      },
      claimOutbox: {
        when: (w) => w.outboxPhase === 'pending',
        next: (w) => ({
          ...w,
          outboxPhase: 'publishing',
          attempts: Math.min(w.attempts + 1, 2),
        }),
      },
      relayResult: {
        params: () => ['ack', 'retry'] as const,
        when: (w) => w.outboxPhase === 'publishing' && w.effects.length === 0,
        next: (w, outcome) => ({
          ...w,
          effects: prod.onRelayOutcome(outcome),
        }),
      },
      applyRelayEffect: {
        when: (w) => w.outboxPhase === 'publishing' && w.effects.length > 0,
        next: (w) => {
          const head = w.effects[0]!;
          const rest = w.effects.slice(1);
          if (head.type === 'deliver') {
            return { ...w, brokerDelivered: true, effects: rest };
          }
          if (head.type === 'mark_published') {
            return { ...w, outboxPhase: 'published', effects: rest };
          }
          return { ...w, outboxPhase: 'pending', effects: rest };
        },
      },
    },
    environment: {
      relayCrash: {
        when: (w) => w.outboxPhase === 'publishing',
        next: (w) => ({ ...w, outboxPhase: 'pending', effects: [] }),
      },
    },
    invariants: {
      committedHasOutbox: {
        claim: 'A committed transaction always has an outbox entry or published status',
        holds: (w) => !w.dbCommitted || w.outboxPhase !== 'empty',
      },
      publishedImpliesDelivered: {
        claim: 'An outbox entry is only marked published after broker delivery',
        holds: (w) => w.outboxPhase !== 'published' || w.brokerDelivered,
      },
    },
    steps: {
      markPublishedRequiresDelivery: {
        claim: 'Transitioning outboxPhase to published requires brokerDelivered to already be true',
        holds: (prev, _step, next) =>
          !(prev.outboxPhase !== 'published' && next.outboxPhase === 'published' && !prev.brokerDelivered),
      },
    },
    reachable: {
      canFinish: {
        claim: 'Every reachable state can eventually deliver and mark the outbox published',
        goal: (w) => w.dbCommitted && w.outboxPhase === 'published' && w.brokerDelivered,
      },
    },
    terminal: (w) => w.dbCommitted && w.outboxPhase === 'published' && w.brokerDelivered,
    faults: {
      skipOutboxOnCommit: {
        swap: {
          'outbox.planCommit'() {
            return { dbCommitted: true, outboxPhase: 'empty' as const };
          },
        },
        breaks: ['committedHasOutbox', 'canFinish'],
      },
      markBeforeDeliver: {
        swap: {
          'outbox.onRelayOutcome'(outcome: RelayOutcome): readonly RelayEffect[] {
            if (outcome === 'ack') {
              return [{ type: 'mark_published' }, { type: 'deliver' }];
            }
            return [{ type: 'requeue' }];
          },
        },
        breaks: ['publishedImpliesDelivered', 'markPublishedRequiresDelivery', 'canFinish'],
      },
    },
  }).spec;
}

export function buildOutbox(): Model<OutboxWorld> {
  return model(buildOutboxSpec());
}
