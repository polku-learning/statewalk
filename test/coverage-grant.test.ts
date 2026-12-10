import assert from 'node:assert/strict';
import test from 'node:test';
import { check, replay } from '../dist/index.js';
import { buildCoverageGrant } from './fixtures/reference-models.ts';

test('CoverageGrant enforces 2-state steps.neverApplyWhileFrozen with zero ghost variables', () => {
  const result = check(buildCoverageGrant());
  assert.equal(result.verdict, 'verified', JSON.stringify(result.failures, null, 2));

  const frozenViol = result.faults['skipFrozenCheck']?.violations['neverApplyWhileFrozen'];
  assert.ok(frozenViol !== undefined);
  assert.equal(frozenViol.kind, 'step');
  assert.equal(frozenViol.trace.steps.length, 2);
  assert.equal(frozenViol.trace.steps[0]?.action, 'freeze');
  assert.equal(frozenViol.trace.steps[1]?.action, 'apply');

  const replayed = replay(buildCoverageGrant(), frozenViol.trace);
  assert.equal(replayed.status, 'violated');
  assert.ok(replayed.violated.includes('neverApplyWhileFrozen'));
});
