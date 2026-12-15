# Setup Rust

Install a Rust toolchain through `dtolnay/rust-toolchain` and configure Cargo build caching through `Swatinem/rust-cache`.
GitHub-hosted Linux, macOS, and Windows runners provide Python 3.11+ (`tomllib`) used to read `rust-toolchain.toml`.

## Usage

### Single crate or workspace at repository root

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-rust@main
```

When `toolchain` is omitted, the action reads `rust-toolchain.toml` (or legacy `rust-toolchain`) in the repository root if present and falls back to `stable`.

### Multiple Cargo workspaces (for example `rust/` and `unkernel/`)

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-nix@main
  with:
    dev-shell: ci
- uses: totto2727-org/monorepo/.github/actions/setup-typescript@main
- uses: totto2727-org/monorepo/.github/actions/setup-rust@main
  with:
    toolchain-file: unkernel/rust-toolchain.toml
    workspaces: |
      rust
      unkernel
```

## Inputs

| Input                    | Default   | Purpose                                                                                                                                        |
| ------------------------ | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolchain`              | Empty     | Rust toolchain specification (`stable`, `nightly`, `1.88.0`, etc.). Falls back to `toolchain-file`, root `rust-toolchain(.toml)`, or `stable`. |
| `components`             | Empty     | Comma-separated rustup components (`clippy, rustfmt`). Inherits `toolchain.components` from the resolved toolchain file when empty.            |
| `targets`                | Empty     | Comma-separated target triples (`wasm32-unknown-unknown`). Inherits `toolchain.targets` from the resolved toolchain file when empty.           |
| `toolchain-file`         | Empty     | Path to a `rust-toolchain.toml` or `rust-toolchain` file in a subdirectory. Fails if the file does not exist.                                  |
| `cache`                  | `'true'`  | Enable `Swatinem/rust-cache`. Must be `'true'` or `'false'`.                                                                                   |
| `workspaces`             | Empty     | Newline-separated Cargo workspace paths (optionally `path -> target_dir`) passed to `Swatinem/rust-cache`.                                     |
| `prefix-key`             | `v0-rust` | Cache key prefix for manual invalidation.                                                                                                      |
| `shared-key`             | Empty     | Cache key shared across jobs instead of the automatic job-based key.                                                                           |
| `key`                    | Empty     | Additional cache key appended to the automatic job-based key.                                                                                  |
| `cache-on-failure`       | `'false'` | Save the cache even if the job fails. Must be `'true'` or `'false'`.                                                                           |
| `cache-targets`          | `'true'`  | Cache workspace `target` directories. Set to `'false'` to cache only Cargo registry and git.                                                   |
| `cache-all-crates`       | `'false'` | Cache all crates instead of only dependency crates.                                                                                            |
| `cache-workspace-crates` | `'false'` | Cache workspace crates in addition to dependency crates.                                                                                       |
| `cache-directories`      | Empty     | Additional non-workspace directories to cache, separated by newlines.                                                                          |
| `save-if`                | `'true'`  | Whether to save the cache on post-step. Set to `'false'` for restore-only jobs.                                                                |

## Outputs

| Output      | Purpose                                                       |
| ----------- | ------------------------------------------------------------- |
| `toolchain` | Resolved rustup toolchain name from `dtolnay/rust-toolchain`. |
| `cachekey`  | Short `rustc` version hash from `dtolnay/rust-toolchain`.     |
| `cache-hit` | Whether `Swatinem/rust-cache` restored an exact cache match.  |

## Interaction with `setup-nix`

`setup-nix` prepares a Nix development shell without modifying `GITHUB_PATH`; jobs enter the shell inside `run:` steps via `eval "$(nix print-dev-env ...)"`.
`setup-rust` installs the toolchain into `RUSTUP_HOME` (default `$HOME/.rustup`) and configures `CARGO_HOME` (default `$HOME/.cargo`) and Cargo cache directories.

When combining `setup-nix` and `setup-rust`:

- Provide `pkgs.rustup` in the Nix devShell (or omit Rust from the Nix devShell). Both Nix's `rustup` shims and `$CARGO_HOME/bin` read the same `RUSTUP_HOME` and `CARGO_HOME`, so `eval "$(nix print-dev-env ...)"` uses the toolchain and caches prepared by `setup-rust`.
- Avoid putting standalone `pkgs.rustc` or `pkgs.cargo` in the Nix devShell alongside `setup-rust`, because `nix print-dev-env` prepends Nix store paths to `PATH` and would shadow the `rustup`-managed toolchain that `Swatinem/rust-cache` hashed.
