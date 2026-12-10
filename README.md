# statewalk

Minimal, zero-runtime-dependency bounded state-space explorer for TypeScript (Node 22+ and Cloudflare Workers pure ESM).

`statewalk` performs **bounded state-space exploration** over finite state models wired directly to your production functions. It guarantees mathematically shortest counterexample traces within the explored bound, and it never claims to prove unbounded properties outside the modeled state space or `bound` / `maxStates` limits.

## Installation

```bash
npm install --save-dev statewalk
```

## Public API

`statewalk` exports 4 functions from its entrypoint (`statewalk`), with zero runtime dependencies and zero `node:*` imports so it can be imported directly in Cloudflare Workers and Node 22+:

- `uses(prodModule)` — wraps a production module object in a `Proxy` that tracks invoked functions and enables clean function substitution during fault verification.
- `model<W>(spec)` — defines a bounded state machine with `init`, `actions`, optional `environment`, `invariants`, optional 2-state `steps`, optional reverse-BFS `reachable`, `faults`, optional `bound`, optional `terminal`, and optional `maxStates` (default `100_000`).
- `check(m)` — runs BFS exploration with mandatory, non-disableable gates:
  - **Correctness**: `invariants`, 2-state `steps`, non-terminal deadlock detection (excluding `bound`-truncated frontier states), and reverse-BFS `reachable` checks.
  - **Soundness**: JSON-value-only states, `deepFreeze` purity enforcement, and double-execution determinism checks.
  - **Vacuity**: every declared action/environment action fires, every explicit `when` observes both `true` and `false`, every `init` state field changes value, every `uses()` module is invoked, every `params` returns at least 2 distinct values at least once, every fault breaks all listed `breaks` properties via a called `uses()` key, and every declared property is broken by at least one fault.
- `replay(m, trace)` — replays a JSON counterexample trace step-by-step against `m`, verifying each step is enabled and returning the violated properties and final state.

## CLI

```bash
statewalk check [files...] [--write]
```

- With no file arguments, recursively discovers `**/*.model.ts` (ignoring `node_modules/`, `.git/`, and `dist/`).
- Generates a deterministic, 1-item-per-line approval summary lockfile (`<name>.model.lock.json`) containing only sorted action names, environment names, property `claim` strings, and `fault -> broken properties` mappings (no numeric state or edge counts).
- Without `--write`, exits non-zero if the lockfile is missing or differs.
- With `--write`, writes the lockfile only when `check(m)` passes completely.
- On failure, prints a human-readable shortest counterexample trace and a JSON trace suitable for `replay()`.

## Scope & Limitations

`statewalk` explores only the finite, reachable states within your model's `init`, `params`, `bound`, and `maxStates` limits. Passing `check(m)` means no counterexample exists within those bounds under the modeled environment actions—not an unbounded formal proof over arbitrary inputs, real I/O, or unmodeled concurrency.

## License

MIT
