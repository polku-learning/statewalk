export type Effect =
  | { readonly type: 'send'; readonly attempt: number }
  | { readonly type: 'ack' }
  | { readonly type: 'dlq' };

export type Outcome = 'ok' | 'temp_fail' | 'perm_fail';

export function onResult(outcome: Outcome, attempt: number, maxEnvelopes: number): readonly Effect[] {
  if (outcome === 'ok') {
    return [{ type: 'ack' }];
  }
  if (outcome === 'perm_fail' || attempt >= maxEnvelopes) {
    return [{ type: 'dlq' }, { type: 'ack' }];
  }
  return [{ type: 'send', attempt: attempt + 1 }, { type: 'ack' }];
}
