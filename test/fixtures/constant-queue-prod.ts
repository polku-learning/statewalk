import type { Effect, Outcome } from './queue-prod.ts';

export function onResult(_outcome: Outcome, _attempt: number, _maxEnvelopes: number): readonly Effect[] {
  return [{ type: 'ack' }];
}
