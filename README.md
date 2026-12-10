# statewalk

Minimal, zero-runtime-dependency bounded state-space explorer for TypeScript (Node 22.18+ / 24+ and Cloudflare Workers pure ESM).

`statewalk` performs **bounded state-space exploration** over finite state models wired directly to your production modules. It guarantees mathematically shortest counterexample traces within the explored bound, and it never claims to prove unbounded properties outside the modeled state space or `bound` / `maxStates` limits.

## Installation

```bash
npm install --save-dev statewalk
```

## Public API

`statewalk` exports 5 functions from its entrypoint (`statewalk`), with zero runtime dependencies, zero global mutable state, zero `globalThis` patching, and zero `node:*` imports so it can be imported directly in Cloudflare Workers and Node 22.18+:

- `uses(prodModule)` — wraps a module object (`import * as prod from ...`) in a `Proxy` that tracks invoked functions and applies exploration-scoped function substitutions during fault verification (handling frozen module namespaces safely without Proxy invariant errors).
- `model<W>(spec)` — defines a branded, bounded state machine with explicit `subjects` (bound `uses()` modules), `init`, `actions`, optional `environment`, `invariants`, optional 2-state `steps`, optional reverse-BFS `reachable`, `faults` (qualified `"subject.fn"` swap keys), optional `bound`, optional `terminal`, and optional `maxStates` (default `100_000`).
- `isModel(value)` — `WeakSet`-branded type guard identifying values constructed by `model()`.
- `check(m)` — runs BFS exploration and returns a discriminated union `CheckResult<W>` with 4-valued `verdict`: `"holds" | "holds_within_bound" | "violated" | "invalid_model"`, enforcing mandatory, non-disableable gates:
  - **Correctness**: `invariants`, 2-state `steps`, non-terminal deadlock detection (excluding self-loops and `bound`-truncated frontier states), `bound` validation on `init` and transitions, and strict reverse-BFS `reachable` checks over explored transitions (distinguishing `"holds"` when `truncatedByBound === 0` vs `"holds_within_bound"` when `truncatedByBound > 0`).
  - **Soundness**: JSON-value-only states (preserving own `__proto__` safely), `deepFreeze` purity enforcement, pre-exploration model validation (>= 1 action, >= 1 property, >= 1 bound `uses()` subject, reserved `"deadlock"` property rejection), and pure determinism checks via double-execution of `params()`, `when()`, `next()`, `bound()`, `terminal()`, and property predicates AND reversed-action-order re-exploration (catching observable non-determinism in states, params, and predicates as well as order-dependent shared mutable state, with zero `globalThis` patching).
  - **Vacuity**: every declared action/environment action fires a non-self-loop transition, every explicit `when` and `terminal` observes both `true` and `false`, terminal states have no non-self-loop outgoing transitions, every recursive leaf path in `init` (including objects nested inside arrays) changes value across reachable states, every bound `uses()` subject is invoked, every `params` returns at least 2 distinct values (deduplicated) at least once, every fault breaks all listed `breaks` properties via a called qualified `"subject.fn"` key, and every declared property is broken by at least one fault.
- `replay(m, trace)` — replays a JSON counterexample trace step-by-step against `m` (including `fault.swap` even on a brand-new never-`check()`ed model), sharing transition/deadlock/reachable evaluation with `check()`, and returns a discriminated union `ReplayResult<W>` (`status: "ok" | "violated" | "error"`).

## CLI

```bash
statewalk check [files...] [--write]
```

- Requires Node 22.18+ (native TypeScript type stripping) and installs a lightweight `node:module` resolve hook so bundler-style extensionless relative TypeScript imports (`import * as prod from './prod'`) load cleanly with zero runtime dependencies.
- With no file arguments, recursively discovers `**/*.model.ts` (ignoring `node_modules/`, `.git/`, and `dist/`) and fails if any orphan `*.model.lock.json` exists without its matching `*.model.ts`.
- Uses branded `isModel()` discovery (ignoring non-model helper exports) and rejects files that export 0 or more than 1 model.
- Generates a deterministic, 1-item-per-line approval summary lockfile (`<name>.model.lock.json`) containing sorted `subjects`, `actions`, `environment`, `invariants`, `steps`, `reachable`, `faults`, `hasBound`, `hasTerminal`, and `maxStates` (no numeric state or edge counts).
- Exit codes: `0` on pass, `1` on model/lock failures, `2` on CLI usage or module load errors.
- On pass, prints `PASS <file> (holds)` when no states are truncated or `PASS <file> (holds_within_bound, <N> states truncated by bound)` when `bound()` truncated transitions (appending `; wrote <lockfile>` under `--write`).
- On failure, prints `FAIL <file> (violated)` or `FAIL <file> (invalid_model)`, followed by a human-readable shortest counterexample trace and a JSON trace suitable for `replay()`.

## Scope & Limitations

`statewalk` explores only the finite, reachable states within your model's `init`, `params`, `bound`, and `maxStates` limits. Passing `check(m)` returns `"holds"` (or `"holds_within_bound"` when `bound()` truncates transitions), meaning no counterexample exists within those bounds under the modeled environment actions—not an unbounded formal proof over arbitrary inputs, real I/O, or unmodeled concurrency. Pure determinism checks detect observable non-determinism in returned states, params, and predicate outcomes via double-execution and reversed-action-order exploration without patching `globalThis`; non-deterministic calls whose results never affect observed state, params, or predicates are not intercepted via runtime global monkey-patching.

## License

MIT
