import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { check, model, replay, uses } from '../dist/index.js';
import * as callableProd from './fixtures/callable-prod.ts';

const CLI = resolve(import.meta.dirname, '../dist/cli.js');
function fakeModule<T extends Record<string, unknown>>(obj: T): T {
  const m = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) m[k] = v;
  Object.defineProperty(m, Symbol.toStringTag, { value: 'Module', configurable: false, enumerable: false, writable: false });
  Object.preventExtensions(m);
  return m as T;
}


function runCli(
  args: readonly string[],
  cwd: string,
): { readonly code: number; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

test('#78 initial-state dedup canonicalizes callback-visible key order', () => {
  const seen: string[] = [];
  const sub = uses(fakeModule({ inc: (n: number) => n + 1 }));
  const m = model({
    subjects: { sub },
    init: [{ a: 0, b: 0 } as Record<string, number>, { b: 0, a: 0 } as Record<string, number>],
    actions: {
      step: {
        when: (w: Record<string, number>) => {
          seen.push(Object.keys(w).join(','));
          return w['a'] === 0;
        },
        next: (w: Record<string, number>) => ({ a: sub.inc(w['a']!), b: sub.inc(w['b']!) }),
      },
    },
    invariants: {
      shape: { claim: 'keys canonical and a small', holds: (w: Record<string, number>) => Object.keys(w).join(',') === 'a,b' && (w['a'] ?? 99) <= 1 },
    },
    terminal: (w: Record<string, number>) => (w['a'] ?? 0) >= 1,
    faults: {
      wrong: { swap: { 'sub.inc': (n: number) => n + 2 }, breaks: ['shape'] },
    },
  });
  const result = check(m);
  assert.equal(result.verdict, 'verified');
  assert.deepEqual([...new Set(seen)], ['a,b']);
  const replayed = replay(m, { init: { b: 0, a: 0 } as Record<string, number>, steps: [] });
  assert.notEqual(replayed.status, 'error');
});

test('#95 null-prototype dictionaries keep null prototype in callbacks', () => {
  const init = Object.assign(Object.create(null), { n: 0 }) as { n: number };
  const seen: unknown[] = [];
  const sub = uses(fakeModule({ inc: (n: number) => n + 1 }));
  const m = model({
    subjects: { sub },
    init: [init],
    actions: {
      step: {
        when: (w: { n: number }) => {
          seen.push(Object.getPrototypeOf(w));
          return w.n < 1;
        },
        next: (w: { n: number }) => Object.assign(Object.create(null), { n: sub.inc(w.n) }) as { n: number },
      },
    },
    invariants: {
      noProtoLeak: { claim: 'no inherited props', holds: (w: { n: number }) => !('toString' in (w as object)) && w.n <= 1 },
    },
    terminal: (w: { n: number }) => w.n >= 1,
    faults: {
      wrong: { swap: { 'sub.inc': (n: number) => n + 2 }, breaks: ['noProtoLeak'] },
    },
  });
  const result = check(m);
  assert.equal(result.verdict, 'verified');
  assert.ok(seen.length > 0);
  assert.ok(seen.every((p) => p === null));
});

test('#105 uses() retains typed callable metadata and helper fields without changing call faults', () => {
  const sub = uses(callableProd);
  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w: { n: number }) => w.n < 2,
        next: (w: { n: number }) => ({
          n: sub.advance(w.n) + sub.advance.delta - 1 + sub.advance.from(0) - 1,
        }),
      },
    },
    invariants: {
      bounded: { claim: 'n bounded', holds: (w: { n: number }) => w.n <= 2 },
    },
    terminal: (w: { n: number }) => w.n >= 2,
    faults: {
      badAdvance: {
        swap: {
          'sub.advance': Object.assign((n: number) => n + 5, {
            delta: 1,
            from: (n: number) => n + 1,
          }),
        },
        breaks: ['bounded'],
      },
    },
  });

  const result = check(m);
  assert.equal(result.verdict, 'verified');
  assert.equal(sub.advance, sub.advance);
  assert.equal(sub.advance.delta, 1);
  assert.equal(sub.advance.from(0), 1);
  assert.equal(sub.advance(0), 1);
});

test('#105 uses() tracks conventional constructor calls, their swaps and prototype identity', () => {
  const sub = uses(callableProd);
  const first = Reflect.construct(sub.Counter, [0]);
  assert.equal(Object.getPrototypeOf(first), callableProd.Counter.prototype);
  assert.equal(first.n, 1);
  function Derived(): void {}
  const derived = Reflect.construct(sub.Counter, [1], Derived);
  assert.equal(Object.getPrototypeOf(derived), Derived.prototype);
  assert.equal(derived.n, 2);
  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w: { n: number }) => w.n < 1,
        next: (w: { n: number }) => {
          const result = Reflect.construct(sub.Counter, [w.n]) as { n: number };
          return { n: result.n };
        },
      },
    },
    invariants: { bounded: { claim: 'n bounded', holds: (w: { n: number }) => w.n <= 1 } },
    terminal: (w: { n: number }) => w.n >= 1,
    faults: {
      badCounter: {
        swap: { 'sub.Counter': function (this: { n: number }, n: number): void { this.n = n + 5; } },
        breaks: ['bounded'],
      },
    },
  });
  const result = check(m);
  assert.equal(result.verdict, 'verified');
  assert.deepEqual(result.subjects['sub'], ['Counter']);
  assert.deepEqual(result.faults['badCounter']?.broken, ['bounded']);
  const witness = result.faults['badCounter']?.violations['bounded']?.trace;
  assert.ok(witness);
  assert.equal(replay(m, witness).status, 'violated');
});

test('#105 uses() refuses ignored thenables returned from conventional constructors', () => {
  const sub = uses(callableProd);
  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w: { n: number }) => w.n < 1,
        next: (w: { n: number }) => {
          void Reflect.construct(sub.AsyncConstruct, []);
          return { n: sub.inc(w.n) };
        },
      },
    },
    invariants: { bounded: { claim: 'n bounded', holds: (w: { n: number }) => w.n <= 1 } },
    terminal: (w: { n: number }) => w.n >= 1,
    faults: { badInc: { swap: { 'sub.inc': (n: number) => n + 5 }, breaks: ['bounded'] } },
  });
  const result = check(m);
  assert.equal(result.verdict, 'invalid_model');
  assert.ok(result.failures.some((failure) => failure.message.includes('thenable/Promise')));
});

test('#94 uses() preserves class exports and explicit this', () => {
  class Counter {
    value: number;
    constructor(value: number) {
      this.value = value;
    }
    static from(value: number): Counter {
      return new Counter(value);
    }
  }
  function inc(n: number): number {
    return n + 1;
  }
  function addWithThis(this: { delta: number }, n: number): number {
    return n + this.delta;
  }
  const sub = uses(fakeModule({ Counter, inc, addWithThis } as unknown as Record<string, unknown>) as unknown as { Counter: typeof Counter; inc: typeof inc; addWithThis: typeof addWithThis });

  assert.equal(sub.Counter, Counter);
  assert.equal(sub.Counter.from(3).value, 3);
  assert.deepEqual({ n: new sub.Counter(sub.inc(0)).value }, { n: 1 });

  const m = model({
    subjects: { sub },
    init: [{ n: 0, viaThis: 0 }],
    actions: {
      step: {
        when: (w: { n: number; viaThis: number }) => w.n < 1,
        next: (w: { n: number; viaThis: number }) => ({
          n: new sub.Counter(sub.inc(w.n)).value,
          viaThis: sub.addWithThis.call({ delta: 1 }, w.viaThis),
        }),
      },
      stepStatic: {
        when: (w: { n: number; viaThis: number }) => w.n === 1,
        next: (w: { n: number; viaThis: number }) => ({
          n: sub.Counter.from(sub.inc(w.n)).value,
          viaThis: sub.addWithThis.call({ delta: 1 }, w.viaThis),
        }),
      },
    },
    invariants: {
      ok: { claim: 'n bounded', holds: (w: { n: number; viaThis: number }) => w.n <= 2 && w.viaThis <= 2 },
    },
    terminal: (w: { n: number; viaThis: number }) => w.n >= 2,
    faults: {
      badInc: { swap: { 'sub.inc': (n: number) => n + 5 }, breaks: ['ok'] },
    },
  });

  const result = check(m);
  assert.equal(result.verdict, 'verified');
});

test('#97 uses() rejects thenable-returning subject calls', () => {
  const sub = uses(fakeModule({
    record: async () => {
      await Promise.resolve();
      return 1;
    },
    inc: (n: number) => n + 1,
  }));
  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: {
        when: (w: { n: number }) => w.n < 1,
        next: (w: { n: number }) => {
          void sub.record();
          return { n: sub.inc(w.n) };
        },
      },
    },
    invariants: { ok: { claim: 'n bounded', holds: (w: { n: number }) => w.n <= 1 } },
    terminal: (w: { n: number }) => w.n >= 1,
    faults: { bad: { swap: { 'sub.inc': (n: number) => n + 2 }, breaks: ['ok'] } },
  });
  const result = check(m);
  assert.notEqual(result.verdict, 'verified');
  assert.ok(result.failures.some((f) => /thenable|Promise/i.test(f.message)));
});

test('#89 replay validates terminal soundness at goal-satisfying state', () => {
  const sub = uses(fakeModule({ inc: (n: number) => n + 1 }));
  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      step: { when: (w: { n: number }) => w.n < 2, next: (w: { n: number }) => ({ n: sub.inc(w.n) }) },
    },
    invariants: { ok: { claim: 'bounded', holds: (w: { n: number }) => w.n <= 2 } },
    terminal: (w: { n: number }) => w.n === 1,
    reachable: { done: { claim: 'reaches 1', goal: (w: { n: number }) => w.n === 1 } },
    faults: { bad: { swap: { 'sub.inc': (n: number) => 5 }, breaks: ['ok'] } },
  });
  const result = check(m);
  assert.equal(result.verdict, 'invalid_model');
  const r = replay(m, { init: { n: 0 }, steps: [] });
  assert.notEqual(r.status, 'ok');
});

test('#80 when() exceptions include failing parameter', () => {
  const sub = uses(fakeModule({ id: (n: number) => n }));
  const m = model({
    subjects: { sub },
    init: [{ n: 0 }],
    actions: {
      pick: {
        params: () => [1, 2],
        when: (_w: { n: number }, p: number) => {
          if (p === 2) throw new Error('boom');
          return true;
        },
        next: (_w: { n: number }, p: number) => ({ n: sub.id(p) }),
      },
    },
    invariants: { ok: { claim: 'bounded', holds: (w: { n: number }) => w.n <= 2 } },
    terminal: (w: { n: number }) => w.n >= 1,
    faults: { bad: { swap: { 'sub.id': (n: number) => n + 10 }, breaks: ['ok'] } },
  });
  const result = check(m);
  assert.equal(result.verdict, 'invalid_model');
  assert.ok(result.failures.some((f) => f.message.includes('param') && f.message.includes('2')));
});

test('#84 fault swap-call coverage is not order-dependent when exploration stops early', () => {
  const sub = uses(fakeModule({
    a: (n: number) => n + 1,
    b: (n: number) => n + 1,
  }));
  const mk = (actionOrder: 'ab' | 'ba') => {
    const actions = {
      a: { when: (w: { a: number; b: number }) => w.a < 1, next: (w: { a: number; b: number }) => ({ ...w, a: sub.a(w.a) }) },
      b: { when: (w: { a: number; b: number }) => w.b < 1, next: (w: { a: number; b: number }) => ({ ...w, b: sub.b(w.b) }) },
    } as const;
    const ordered = actionOrder === 'ab' ? { a: actions.a, b: actions.b } : { b: actions.b, a: actions.a };
    return model({
      subjects: { sub },
      init: [{ a: 0, b: 0 }],
      actions: ordered,
      invariants: { safe: { claim: 'safe', holds: (w: { a: number; b: number }) => w.a <= 1 && w.b <= 2 } },
      terminal: (w: { a: number; b: number }) => w.a === 1 && w.b === 1,
      faults: {
        broken: {
          swap: { 'sub.a': (n: number) => n + 5, 'sub.b': (n: number) => n + 5 },
          breaks: ['safe'],
        },
      },
    });
  };
  const r1 = check(mk('ab'));
  const r2 = check(mk('ba'));
  assert.notEqual(r1.verdict, 'invalid_model');
  assert.notEqual(r2.verdict, 'invalid_model');
});

