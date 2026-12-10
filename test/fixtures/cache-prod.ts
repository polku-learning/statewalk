export type CacheState = 'empty' | 'pending' | 'resolved_ok' | 'resolved_err';

export function nextCacheOnError(cacheState: CacheState, sameGen: boolean): CacheState {
  if (sameGen && cacheState === 'resolved_err') {
    return 'empty';
  }
  return cacheState;
}
