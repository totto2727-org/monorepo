# Monorepo

TypeScript/JavaScript monorepo using Node.js, pnpm workspaces, and Vite+ (`vp`), plus reusable GitHub Actions.

## Structure

- `js/app/`: Application projects (`identity-provider`, `feed-platform-web`, `feed-platform-backend`, `mdts`, `mdts-example`, `rss-graphql`, `hono-remix-v3-cloudflare-example`)
- `js/package/`: Shared packages (`auth`, `effect-hono`, `fp`, `hono-remix-middleware`, `oxlint-plugin`, `remix-helper`, `vite-plugin-mdts`, `vite-plugin-remix`)
- `specs/`: Formal FSL specifications (`auth-session.fsl`, `magic-link.fsl`, `passkey.fsl`)
- `.github/actions/`: Shared reusable GitHub Actions

Machine-level Nix configurations live in [totto2727-dotfiles/nix](https://github.com/totto2727-dotfiles/nix); Pulumi infrastructure lives in [totto2727-org/infra](https://github.com/totto2727-org/infra).

## Setup

### Prerequisites

- [Vite+](https://vite.plus): `curl -fsSL https://vite.plus | bash`
- [Nix](https://nixos.org/download/) (for non-JavaScript tools via `flake.nix`)
- [Atlas](https://atlasgo.sh): `curl -sSf https://atlasgo.sh | sh` (for DB schema migrations)

### Installation

```bash
nix develop                # Enter dev shell for non-JS tools (or `direnv allow`)
vp env install             # Resolve Node.js and pnpm from project settings
vp install --frozen-lockfile
```

Vite+, Node.js, pnpm, Bun, and Deno are not installed or wrapped by Nix. CI uses `voidzero-dev/setup-vp` without version overrides.

## Shared GitHub Actions

- [setup-nix](.github/actions/setup-nix/README.md): Installs Nix with optional read-only Cloudflare Access binary-cache support through a local loopback proxy.
- [setup-rust](.github/actions/setup-rust/README.md): Installs a Rust toolchain via `rustup` with Cargo caching.
- [setup-fsl](.github/actions/setup-fsl/README.md): Installs `fslc` and `fslc-lsp` (`--no-skill`) onto `GITHUB_PATH`.
- [setup-fsl-testgen](.github/actions/setup-fsl-testgen/README.md): Installs `fsl-testgen` from `ymm-oss/fsl-testgen` with Cargo.
- [setup-fsl-testgen-tanstack-oracles](.github/actions/setup-fsl-testgen-tanstack-oracles/README.md): Installs `@totto2727/fsl-testgen-target-tanstack-oracles` globally with `vp`.
- [publish-nix-cache](.github/actions/publish-nix-cache/README.md): Builds a Nix target and uploads its closure to a Cloudflare Access-protected HTTPS binary cache through a local loopback proxy.
- [deploy-alchemy](.github/actions/deploy-alchemy/README.md): Deploys Alchemy stacks.

## Dependency Policy

- pnpm is the sole package manager (pinned in `package.json`, dispatched via `vp install`). Workspace catalogs, overrides, `allowBuilds`, and `minimumReleaseAgeStrict: true` (24-hour wait) live in `pnpm-workspace.yaml`.
- Use `vp install --frozen-lockfile` in local/CI installs and `vp install --no-frozen-lockfile` when intentionally refreshing `pnpm-lock.yaml` without weakening release-age safeguards.
- Only `vite@*` and `vitest@*` overrides exist per Vite+ requirements (and `@vitest/coverage-v8` matches the bundled Vitest version).
- `vite-plugin-mdts` uses the `compiler-api` catalog (`typescript@^6.0.3`) for `createSourceFile`; general type checking runs through `vp check`.
- Remix uses `^3.3.0` (`remix/component`); Better Auth uses `^1.7.27`.

## Development

See [AGENTS.md](./AGENTS.md) for commands, conventions, and verification steps, and [LOCAL_PORTS.md](./LOCAL_PORTS.md) for local service ports.

## License

Private repository (`@totto2727/monorepo` is MIT licensed)
