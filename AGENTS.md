# Working on Retcon

Retcon is an overnight crew of agents, built on the Omega framework, that finds configuration drift between a GitOps repository and a live Kubernetes cluster, decides which side is right, and lands the changes it keeps only through pull requests that pass SonarQube Cloud.

## Runtime and language
- Node.js 22.18 or later. TypeScript runs directly through Node's type stripping: `node src/cli.ts`. There is no build step.
- ESM only. Import local files with their `.ts` extension.
- Only erasable TypeScript syntax: no `enum`, no parameter properties, no `namespace`, no decorators. Use union types and plain classes.
- `tsc --noEmit` must pass (`npm run typecheck`).

## Dependencies
- `@future-agi/omega-core` pinned to exactly `1.8.3`. Never install anything from the `@omega/*` scope.
- `yaml` for YAML. Prefer Node built-ins (`node:crypto`, `node:fs/promises`, `node:child_process`, global `fetch`) over new packages.

## Architecture rules
- Every call to the outside world (kubectl, git, gh, the SonarQube Cloud API, the coding agent, the clock) goes through a port in `src/ports/` and an adapter in `src/adapters/`. Domain code in `src/domain/` is pure. Crew code in `src/crew/` takes its ports as arguments.
- Every action with an external effect has a stable idempotency key and checks for an existing result before acting (see `src/durability/effects.ts`).
- Library code never writes to stdout. Use the run log.

## Tests and quality
- Vitest. Write the test first. Keep tests next to the domain they cover under `test/`.
- `npm test` runs the suite with coverage (lcov). New code needs at least 80% line coverage.
- Keep functions small: cognitive complexity at most 15. No empty `catch` blocks. No commented-out code.
- Use fake ports in tests; never call a real cluster, GitHub or SonarQube from a unit test.

## Commands
- `npm test` · `npm run typecheck` · `node src/cli.ts --help`
- On Windows PowerShell, run `npm.cmd` and `npx.cmd` (the `.ps1` shims are blocked by the execution policy).
