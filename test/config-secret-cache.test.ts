import assert from 'node:assert/strict';
import test from 'node:test';
import { check, model, replay, uses } from '../dist/index.js';
import * as cacheProd from './fixtures/cache-prod.ts';
import type { CacheState } from './fixtures/cache-prod.ts';

type ReqState = 'idle' | 'waiting' | 'got_ok' | 'got_err';

type CacheWorld = {
  readonly secretsHealthy: boolean;
  readonly cacheState: CacheState;
  readonly cacheGen: number;
  readonly r1State: ReqState;
  readonly r1Gen: number;
  readonly r2State: ReqState;
  readonly r2Gen: number;
  readonly r2AfterRecovery: boolean;
};

function bothFinished(w: CacheWorld): boolean {
  return (w.r1State === 'got_ok' || w.r1State === 'got_err') && (w.r2State === 'got_ok' || w.r2State === 'got_err');
}

test('ConfigSecretCache models concurrent 2-request race with cacheGen + 1 and LatchOnError fault', () => {
  const prod = uses(cacheProd);

  const cacheModel = model<CacheWorld>({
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
  });

  const result = check(cacheModel);
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));

  const latchViol = result.faults['LatchOnError']?.violations['noPermanentFailureLatch'];
  assert.ok(latchViol !== undefined);
  const replayed = replay(cacheModel, latchViol.trace);
  assert.equal(replayed.ok, false);
  assert.equal(replayed.error, undefined);
  assert.ok(replayed.violated.includes('noPermanentFailureLatch'));
});
