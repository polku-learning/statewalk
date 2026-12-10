import type { CommitPlan, RelayEffect, RelayOutcome } from './outbox-prod.ts';

export function planCommit(): CommitPlan {
  return { dbCommitted: false, outboxPhase: 'empty' };
}

export function onRelayOutcome(_outcome: RelayOutcome): readonly RelayEffect[] {
  return [{ type: 'requeue' }];
}
