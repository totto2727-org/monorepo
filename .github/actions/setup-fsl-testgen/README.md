# Setup fsl-testgen

Install [`fsl-testgen`](https://github.com/ymm-oss/fsl-testgen) with `cargo install --locked` and add it to `GITHUB_PATH`.

## Prerequisites

Set up the Rust toolchain (`cargo`) before calling this action, for example via `totto2727-org/monorepo/.github/actions/setup-rust@main`.

## Usage

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-rust@main
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen@main
```

### Pin a specific Git revision

```yaml
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen@main
  with:
    rev: 0123456789abcdef0123456789abcdef01234567
```

## Inputs

| Input | Default | Purpose                                                                      |
| ----- | ------- | ---------------------------------------------------------------------------- |
| `rev` | Empty   | Optional Git revision (commit SHA, tag, or branch) in `ymm-oss/fsl-testgen`. |
