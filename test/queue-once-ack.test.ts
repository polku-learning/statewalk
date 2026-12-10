import assert from 'node:assert/strict';
import test from 'node:test';
import { check, replay } from '../dist/index.js';
import { buildQueueOnceAck } from './fixtures/reference-models.ts';

test('QueueOnceAck passes clean, ackBeforeSend yields exact 4-step shortest counterexample, replay reproduces it', () => {
  const result = check(buildQueueOnceAck());
  assert.equal(result.verdict, 'verified', JSON.stringify(result.failures, null, 2));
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

  const replayed = replay(buildQueueOnceAck(), lossViolation.trace);
  assert.equal(replayed.status, 'violated');
  assert.ok(replayed.violated.includes('noSilentJobLoss'));
  assert.equal(replayed.finalState.phase, 'lost');
});
