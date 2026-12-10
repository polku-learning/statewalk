export function canApply(remaining: number, frozen: boolean, amount: number): boolean {
  return !frozen && remaining >= amount;
}

export function applyGrant(remaining: number, amount: number): number {
  return remaining - amount;
}
