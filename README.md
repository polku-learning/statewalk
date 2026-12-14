# statewalk

Minimal, zero-runtime-dependency bounded state-space explorer for TypeScript (Node 22.18+ / 24+ and Cloudflare Workers pure ESM).

`statewalk` performs **bounded state-space exploration** over finite state models wired directly to your production modules. It guarantees mathematically shortest counterexample traces within the explored bound, and it never claims to prove unbounded properties outside the modeled state space or `bound` / `maxStates` limits.

## Installation

```bash
npm install --save-dev statewalk
```

## Quickstart

`check()` explores every reachable state within the model's explicit bounds (`init`, `params`, `bound`, and `maxStates`) and returns a shortest counterexample if a property fails—it does not prove unbounded properties outside those bounds.

1. Create a production module (`counter.ts`):

```ts counter.ts
export function increment(count: number): number {
  return count + 1;
}
```

2. Wire the ES module namespace into a bounded model with `uses()` and `model()` (`counter.model.ts`):

```ts counter.model.ts
import { model, uses } from 'statewalk';
import * as counterMod from './counter.ts';

const counter = uses(counterMod);
const LIMIT = 2;

export const counterModel = model({
  subjects: { counter },
  init: [{ count: 0 }],
  actions: {
    step: {
      when: (w) => w.count < LIMIT,
      next: (w) => ({ count: counter.increment(w.count) }),
    },
  },
  invariants: {
    withinLimit: {
      claim: 'count never exceeds 2',
      holds: (w) => w.count <= LIMIT,
    },
  },
  terminal: (w) => w.count === LIMIT,
  faults: {
    overshoot: {
      swap: { 'counter.increment': (count: number) => count + 5 },
      breaks: ['withinLimit'],
    },
  },
});
```

3. Run `check()` and `replay()` programmatically (`run.ts`):

```ts run.ts
import { check, replay } from 'statewalk';
import { counterModel } from './counter.model.ts';

const result = check(counterModel);
if (result.verdict !== 'verified') {
  throw new Error(`Expected verified, got ${result.verdict}`);
}

const replayed = replay(counterModel, {
  init: { count: 0 },
  steps: [{ action: 'step', kind: 'action' }],
});
if (replayed.status !== 'ok') {
  throw new Error(`Expected ok replay, got ${replayed.status}`);
}

console.log(JSON.stringify({ verdict: result.verdict, replay: replayed.status }));
```

4. Run the script or generate and verify the semantic approval lockfile with the CLI:

```bash
node run.ts
npx statewalk check --write counter.model.ts
npx statewalk check counter.model.ts
```

`statewalk check --write counter.model.ts` writes `counter.model.lock.json`:

```json counter.model.lock.json
{
  "verdict": "verified",
  "subjects": {
    "counter": [
      "increment"
    ]
  },
  "actions": [
    "step"
  ],
  "environment": [],
  "invariants": {
    "withinLimit": "count never exceeds 2"
  },
  "faults": {
    "overshoot": {
      "withinLimit": 1
    }
  }
}
```

## Public API

`statewalk` exports 4 functions from its entrypoint (`statewalk`), with zero runtime dependencies, zero global mutable state, zero `globalThis` patching, and zero `node:*` imports so it can be imported directly in Cloudflare Workers and Node 22.18+:

- `uses(prodModule)` — wraps a module object (`import * as prod from ...`) in a `Proxy` that tracks invoked functions and applies exploration-scoped function substitutions during fault verification (handling frozen module namespaces safely without Proxy invariant errors).
- `model(spec)` / `model<W>()(spec)` — defines a branded, bounded state machine with explicit `subjects` (bound `uses()` modules), `init`, `actions`, optional `environment`, `invariants`, optional 2-state `steps`, optional reverse-BFS `reachable`, `faults` (qualified `"subject.fn"` swap keys), optional `bound`, optional `terminal`, and optional `maxStates` (default `100_000`). Use `model(spec)` when `init` describes the world shape, or curried `model<W>()(spec)` to fix an explicit world type `W` (for unions, optional fields, or empty arrays) while preserving full inference for `subjects`, `actions`, `environment`, `steps`, `reachable`, and `faults`:

```ts explicit.model.ts
import { model, uses } from 'statewalk';
import * as counterMod from './counter.ts';

type World = {
  readonly count: number;
  readonly status: 'open' | 'closed';
  readonly note?: string;
};

const counter = uses(counterMod);

export const explicitModel = model<World>()({
  subjects: { counter },
  init: [{ count: 0, status: 'open' }],
  actions: {
    step: {
      when: (w) => w.status === 'open',
      next: (w) => ({
        count: counter.increment(w.count),
        status: w.count + 1 === 2 ? 'closed' : 'open',
        note: 'stepped',
      }),
    },
  },
  environment: {
    reopen: {
      when: (w) => w.status === 'closed',
      next: () => ({ count: 0, status: 'open' }),
    },
  },
  invariants: {
    withinLimit: {
      claim: 'count never exceeds 2',
      holds: (w) => w.count <= 2,
    },
  },
  faults: {
    overshoot: {
      swap: { 'counter.increment': (count: number) => count + 5 },
      breaks: ['withinLimit'],
    },
  },
});
```

```json explicit.model.lock.json
{
  "verdict": "verified",
  "subjects": {
    "counter": [
      "increment"
    ]
  },
  "actions": [
    "step"
  ],
  "environment": [
    "reopen"
  ],
  "invariants": {
    "withinLimit": "count never exceeds 2"
  },
  "faults": {
    "overshoot": {
      "withinLimit": 1
    }
  }
}
```
- `check(m)` — runs BFS exploration and returns a discriminated union `CheckResult<W>` with 4-valued `verdict`: `"verified" | "verified_within_bound" | "counterexample" | "invalid_model"`, enforcing mandatory, non-disableable gates:
  - **Correctness**: `invariants`, 2-state `steps`, non-terminal deadlock detection (excluding self-loops and `bound`-truncated frontier states), `bound` validation on `init` and transitions, and strict reverse-BFS `reachable` checks over explored transitions (distinguishing `"verified"` vs `"verified_within_bound"`).
  - **Soundness**: JSON-value-only states (preserving own `__proto__` safely), `deepFreeze` purity enforcement, pre-exploration model validation (>= 1 action, >= 1 property, >= 1 bound `uses()` subject, reserved `"deadlock"` property rejection), and pure determinism checks via double-execution AND reversed-action-order re-exploration (catching observable output drift and order-dependent shared mutable state with zero `globalThis` patching or global side effects; inject clocks through `uses()` for coarse-clock coverage outside the CLI).
  - **Vacuity**: every declared action/environment action fires a non-self-loop transition, every explicit `when` and `terminal` observes both `true` and `false`, terminal states have no non-self-loop outgoing transitions, every recursive leaf path in `init` (including objects nested inside arrays) changes value across reachable states, every bound `uses()` subject is invoked, every `params` returns at least 2 distinct values (deduplicated) at least once, every fault breaks all listed `breaks` properties via a called qualified `"subject.fn"` key, and every declared property is broken by at least one fault.
- `replay(m, trace)` — replays a JSON counterexample trace step-by-step against `m` (including `fault.swap` even on a brand-new never-`check()`ed model), sharing transition/deadlock/reachable evaluation with `check()`, and returns a discriminated union `ReplayResult<W>` (`status: "ok" | "violated" | "error"`).

## CLI

```bash
statewalk check [files...] [--write]
```

- Requires Node 22.18+ (native TypeScript type stripping) and installs a lightweight `node:module` resolve hook so bundler-style extensionless relative TypeScript imports (`import * as prod from './prod'`) load cleanly with zero runtime dependencies.
- Installs a fail-closed ambient clock and RNG guard (`globalThis.Date`, `Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, and `crypto.getRandomValues`) around model exploration in Node, rejecting ambient clock or RNG reads (including coarse clocks) and failing closed with exit code `1` if any guarded descriptor is locked.
- With no file arguments, recursively discovers `**/*.model.ts` (ignoring `node_modules/`, `.git/`, and `dist/`) and fails if any orphan `*.model.lock.json` exists without its matching `*.model.ts`.
- Uses internal `WeakSet`-branded model discovery (ignoring non-model helper exports and duck-typed objects) and rejects files that export 0 or more than 1 model.
- Generates a deterministic, 1-item-per-line semantic approval summary lockfile (`<name>.model.lock.json`) containing `verdict` (`verified` or `verified_within_bound`), sorted `subjects`, `actions`, an always-present `environment` list (`[]` when the model has no environment transitions), `invariants`, non-empty optional `steps` and `reachable` sections, and `faults` mapping each fault to the shortest counterexample step count for every property it breaks (omitting exploration knobs like `bound`, `terminal`, and `maxStates`, and numeric state or edge counts); prints a line-level `-` / `+` diff to `stderr` on lockfile drift.
- Exit codes: `0` on pass, `1` on model/lock failures, `2` on CLI usage or module load errors.
- On failure, prints a human-readable shortest counterexample trace and a JSON trace suitable for `replay()`.

## Scope & Limitations

`statewalk` explores only the finite, reachable states within your model's `init`, `params`, `bound`, and `maxStates` limits. Passing `check(m)` means no counterexample exists within those bounds under the modeled environment actions—not an unbounded formal proof over arbitrary inputs, real I/O, or unmodeled concurrency. Direct library calls to `check()` and `replay()` perform zero `globalThis` patching and therefore do not intercept discarded or slow-ticking wall-clock calls unless clocks are injected through `uses()` or models are checked via `statewalk check`.

## License

MIT
