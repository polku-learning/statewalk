import assert from 'node:assert/strict';
import test from 'node:test';
import { check, replay } from '../dist/index.js';
import { buildConfigSecretCache } from './fixtures/reference-models.ts';

test('ConfigSecretCache models concurrent 2-request race with cacheGen + 1 and LatchOnError fault', () => {
  const result = check(buildConfigSecretCache());
  assert.equal(result.verdict, 'verified', JSON.stringify(result.failures, null, 2));

  const latchViol = result.faults['LatchOnError']?.violations['noPermanentFailureLatch'];
  assert.ok(latchViol !== undefined);

  const replayed = replay(buildConfigSecretCache(), latchViol.trace);
  assert.equal(replayed.status, 'violated');
  assert.ok(replayed.violated.includes('noPermanentFailureLatch'));
});
