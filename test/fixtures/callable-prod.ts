export const advance = Object.assign((n: number) => n + 1, {
  delta: 1,
  from: (n: number) => n + 1,
});

export function Counter(this: { n: number }, n: number): void {
  this.n = n + 1;
}

export function AsyncConstruct(): Promise<number> {
  return Promise.resolve(1);
}

export function inc(n: number): number {
  return n + 1;
}
