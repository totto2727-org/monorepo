# monorepo

TypeScript/JavaScript monorepo under `js/` using Node.js, pnpm workspaces, Vite+ (`vp`), and shared GitHub Actions under `.github/actions/`.

## Commands

Run all commands from the repository root unless noted otherwise. Never use `npx` or `bunx`; use `vp run`, `vp exec`, or `vpx`.

| Command                                               | Scope                                                                |
| ----------------------------------------------------- | -------------------------------------------------------------------- |
| `vp install --frozen-lockfile`                        | Install workspace dependencies                                       |
| `vp run check` / `vp run fix` / `vp run test`         | Root JS format/lint/typecheck, auto-fix, unit tests                  |
| `vp run test:e2e`                                     | On-demand `.github/actions` and `js/` E2E tests (excluded from CI)   |
| `vp run w:setup`                                      | Generate Wrangler/Kysely artifacts across packages                   |
| `vp run w:check` / `vp run w:build` / `vp run w:test` | Run package-level tasks across workspace                             |
| `vp run ci`                                           | Full CI (`w:setup` -> `w:check`, `w:test`, `w:build`)                |
| `vp run --filter <pkg> <task>`                        | Run a single package task (`setup`, `fix`, `check`, `build`, `test`) |
| `vp test run <file>` / `vp test related <src>`        | Targeted Vitest runs                                                 |

## Rules

- **Task definitions**: Declare package tasks in each package's `vite.config.ts` under `run.tasks` (do not duplicate a task name in `package.json` scripts). Use `@totto2727/fp/vite`'s `defineTaskInputFromOutput` for cache input exclusions. Put operational multi-step workflows (e.g. DB commands) in each app's `Justfile`.
- **Toolchain & dependencies**: Vite+ manages Node.js and pnpm (`pnpm-workspace.yaml` owns catalogs, overrides, `allowBuilds`, and `minimumReleaseAgeStrict: true`). Do not wrap JS runtimes in Nix or bypass release-age safeguards. CI uses `voidzero-dev/setup-vp` (`run-install: false`) without `actions/setup-node`.
- **Path aliases**: Use `#@/` for app-internal imports configured via each package's `imports` field.
- **Formal specifications**: Auth, session, magic-link, and passkey contracts live in `specs/*.fsl` and must pass `fslc fmt --check`, `fslc check`, and `fslc verify`.
- **Skills**: Keep repository-owned skills under `.agents/skills/` (`feed-platform-local-runtime`). Do not commit installer-managed skill copies, agent-specific symlinks, or `skills-lock.json`.
- **Language**: Use English for all committed files, docs, and commit messages. Use Japanese for human-facing collaboration (PRs, issues, review comments, handoffs).
- **External repositories**: Machine Nix configs live in `totto2727-dotfiles/nix`; Pulumi infra lives in `totto2727-org/infra`. Keep root `flake.nix` and `.github/actions/` for this repo's dev shell and shared CI actions.
