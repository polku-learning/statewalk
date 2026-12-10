import type { CacheState } from './cache-prod.ts';

export function nextCacheOnError(): CacheState {
  return 'resolved_err';
}
