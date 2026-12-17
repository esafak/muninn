# Agent notes

## Project

- Upstream repository: https://github.com/anomalyco/opencode
- OpenCode GUI plugin documentation: https://opencode.ai/docs/build/plugins/gui/
- This project targets OpenCode v2.

## Commands

- `bun run check` — canonical verification (`tsc --noEmit`). Never run `tsc` with other flags.
- `bun test` — tests are colocated (`*.test.ts` beside sources), pure logic only: no network, no mocks.
- `bun run build` / `bun run watch` — the Psychoscript GUI bundle (`gui/init.js`, committed;
  `./gui-experimental` exports `gui/plugin.toml`). The server part is loaded as TypeScript
  source; it is never built.

## Architecture rules

- `src/model.ts`, `src/rpc.ts`, `src/associate.ts`, `src/extract.ts` (core), and everything in `src/gui/`
  and `src/gui-psy/` must stay provider-agnostic: generic kinds (`issue | pr | run`), statuses, repo slugs,
  and provider ids/marks resolved through registries. Never import a provider's network module from the GUI.
- Provider-specific code lives only in `src/providers/<name>/` (server: auth, hydration, merge settings,
  branch runs) and its lexicon (pure, bundled into windows).
- The RPC contract (`src/rpc.ts`) is the only shared runtime token between the two runtimes. Zod schemas
  there define the shapes; keep `src/model.ts` types aligned with them (zod infers mutable arrays).
- Validation is split by runtime: zod validates the RPC contract (Standard Schema); GUI stores are
  plain-data shapes in `src/gui-psy/stores.ts` (the host persists them unvalidated), aligned with
  `src/rpc.ts`. The window half loads through the host's CommonJS `require` (see `src/gui-psy/host.ts`).

## Style

- `const` over `let`; early returns over `else`; no `try`/`catch` except at genuine environment
  boundaries (git subprocess, network, integration APIs).
- No `any`. Type inference over annotations; annotate only exports and literal-widening spots.
- Tests: one `describe` per function, table-ish cases, assert exact shapes.
- Commits: conventional (`feat:`, `fix:`, `docs:`, `chore:`…), no scope unless clarifying.
- Never rewrite published history to fix mistakes: no manual rebase or force-push on `main` or any branch with an open PR — use revert commits on top. The only exception is integrating base-branch updates, which prefers rebase over merge via `gh`.
