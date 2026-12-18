# Setup fsl-testgen

Build and install [`fsl-testgen`](https://github.com/ymm-oss/fsl-testgen) from source using `dtolnay/rust-toolchain` and `cargo install --locked`, cache the compiled binary per resolved commit SHA with `actions/cache`, and add `fsl-testgen` to `GITHUB_PATH`.

## Usage

### Install from `main`

```yaml
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen@main
```

### Pin a specific commit SHA or tag

```yaml
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen@main
  with:
    ref: 0123456789abcdef0123456789abcdef01234567
```

## Inputs

| Input            | Default                                  | Purpose                                                                        |
| ---------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `repository`     | `https://github.com/ymm-oss/fsl-testgen` | Git repository URL for `fsl-testgen`.                                          |
| `ref`            | `main`                                   | Git branch, tag, or 40-character commit SHA to build and install.              |
| `rust-toolchain` | `stable`                                 | Rust toolchain specification passed to `dtolnay/rust-toolchain` on cache miss. |
| `cache`          | `'true'`                                 | Cache the compiled `fsl-testgen` binary with `actions/cache`.                  |
| `prefix-key`     | `v0-fsl-testgen`                         | Cache key prefix for manual invalidation.                                      |

## Outputs

| Output      | Purpose                                                |
| ----------- | ------------------------------------------------------ |
| `commit`    | Resolved 40-character Git commit SHA of `fsl-testgen`. |
| `version`   | Output of `fsl-testgen --version`.                     |
| `bin-dir`   | Directory containing `fsl-testgen`.                    |
| `cache-hit` | Whether `actions/cache` restored an exact cache match. |

## Notes

- On a cache hit, the action skips installing the Rust toolchain and rebuilding `fsl-testgen`, so non-Rust repositories pay only the cache restore cost.
- On a cache miss, it installs the requested Rust toolchain with `dtolnay/rust-toolchain` (the same pinned action used by `setup-rust`) and compiles with `cargo install --locked` into an isolated root directory without touching `$GITHUB_WORKSPACE`.
