let stateCursor: unknown = null;
let firstCaller: 'a' | 'b' | null = null;

export function resetOrderSwap(): void {
  stateCursor = null;
  firstCaller = null;
}

export function routeA(stateRef: unknown): number {
  if (stateRef !== stateCursor) {
    stateCursor = stateRef;
    firstCaller = 'a';
  }
  return firstCaller === 'a' ? 1 : 2;
}

export function routeB(stateRef: unknown): number {
  if (stateRef !== stateCursor) {
    stateCursor = stateRef;
    firstCaller = 'b';
  }
  return firstCaller === 'b' ? 1 : 2;
}
