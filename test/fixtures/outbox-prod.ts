export type OutboxPhase = 'empty' | 'pending' | 'publishing' | 'published';

export type CommitPlan = {
  readonly dbCommitted: boolean;
  readonly outboxPhase: OutboxPhase;
};

export type RelayOutcome = 'ack' | 'retry';

export type RelayEffect =
  | { readonly type: 'deliver' }
  | { readonly type: 'mark_published' }
  | { readonly type: 'requeue' };

export function planCommit(): CommitPlan {
  return { dbCommitted: true, outboxPhase: 'pending' };
}

export function onRelayOutcome(outcome: RelayOutcome): readonly RelayEffect[] {
  if (outcome === 'ack') {
    return [{ type: 'deliver' }, { type: 'mark_published' }];
  }
  return [{ type: 'requeue' }];
}
