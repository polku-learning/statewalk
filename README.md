# statewalk

Minimal, zero-runtime-dependency bounded state-space explorer for TypeScript (Node 22.18+ / 24+ and Cloudflare Workers pure ESM).

`statewalk` performs **bounded state-space exploration** over finite state models wired directly to your production modules. It guarantees mathematically shortest counterexample traces within the explored bound, and it never claims to prove unbounded properties outside the modeled state space or `bound` / `maxStates` limits.

## Installation

```bash
npm install --save-dev statewalk
```

## Public API

`statewalk` exports 4 functions from its entrypoint (`statewalk`), with zero runtime dependencies and zero `node:*` imports so it can be imported directly in Cloudflare Workers and Node 22.18+:

- `uses(prodModule)` — wraps an ES module namespace (`import * as prod from ...`) in a `Proxy` that tracks invoked functions and enables clean function substitution during fault verification (handling frozen module namespaces safely without Proxy invariant errors).
- `model<W>(spec)` — defines a bounded state machine with explicit `subjects` (bound `uses()` modules), `init`, `actions`, optional `environment`, `invariants`, optional 2-state `steps`, optional reverse-BFS `reachable`, `faults` (supporting qualified `"subject.fn"` or unambiguous `"fn"` swap keys), optional `bound`, optional `terminal`, and optional `maxStates` (default `100_000`).
- `check(m)` — runs BFS exploration with mandatory, non-disableable gates:
  - **Correctness**: `invariants`, 2-state `steps`, non-terminal deadlock detection (excluding self-loops and `bound`-truncated frontier states), `bound` validation on `init` and transitions, and strict reverse-BFS `reachable` checks over explored transitions (reporting `truncatedByBound` count in `CheckResult`).
  - **Soundness**: JSON-value-only states (preserving own `__proto__` safely), `deepFreeze` purity enforcement, non-empty model validation (>= 1 action, >= 1 property, >= 1 bound `uses()` subject), reserved `"deadlock"` property rejection, wall-clock/RNG traps (`Date.now`, `Math.random`, `performance.now`), and double-execution determinism checks across `params`, `when`, `next`, `invariants`, `steps`, `bound`, `terminal`, and `reachable.goal`.
  - **Vacuity**: every declared action/environment action fires a non-self-loop transition, every explicit `when` and `terminal` observes both `true` and `false`, terminal states have no non-self-loop outgoing transitions, every recursive leaf path in `init` changes value across reachable states, every bound `uses()` subject is invoked, every `params` returns at least 2 distinct values (deduplicated) at least once, every fault breaks all listed `breaks` properties via a called `uses()` key, and every declared property is broken by at least one fault.
- `replay(m, trace)` — replays a JSON counterexample trace step-by-step against `m` (including `fault.swap` even before `check(m)` has run), verifies each step and final-state deadlock, and returns `ok: true` only when zero violations and zero errors occur.

## CLI

```bash
statewalk check [files...] [--write]
```

- Requires Node 22.18+ (native TypeScript type stripping) and installs a lightweight `node:module` resolve hook so bundler-style extensionless relative TypeScript imports (`import * as prod from './prod'`) load cleanly with zero runtime dependencies.
- With no file arguments, recursively discovers `**/*.model.ts` (ignoring `node_modules/`, `.git/`, and `dist/`) and fails if any orphan `*.model.lock.json` exists without its matching `*.model.ts`.
- Rejects files that export 0 or more than 1 model.
- Generates a deterministic, 1-item-per-line approval summary lockfile (`<name>.model.lock.json`) containing sorted `subjects`, `actions`, `environment`, `invariants`, `steps`, `reachable`, `faults`, `hasBound`, `hasTerminal`, and `maxStates` (no numeric state or edge counts).
- Exit codes: `0` on pass, `1` on model/lock check failures (including orphan/missing/stale lockfiles), `2` on CLI usage or module load errors.
- On failure, prints a human-readable shortest counterexample trace and a JSON trace suitable for `replay()`.

## Scope & Limitations

`statewalk` explores only the finite, reachable states within your model's `init`, `params`, `bound`, and `maxStates` limits. Passing `check(m)` means no counterexample exists within those bounds under the modeled environment actions—not an unbounded formal proof over arbitrary inputs, real I/O, or unmodeled concurrency.

## License

MIT
