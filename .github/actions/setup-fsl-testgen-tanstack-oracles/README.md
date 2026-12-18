# Setup fsl-testgen-target-tanstack-oracles

Install [`@totto2727/fsl-testgen-target-tanstack-oracles`](https://github.com/totto2727-org/fsl-testgen-target-tanstack-oracles) globally with Vite+ (`vp`) so `fsl-testgen-target-tanstack-oracles` is available on `PATH` for automatic `fsl-testgen --target tanstack-oracles` discovery.

## Prerequisites

Set up the JavaScript toolchain (`vp` and Node.js `>= 24`) before calling this action, for example via `totto2727-org/monorepo/.github/actions/setup-typescript@main`.

## Usage

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-typescript@main
- uses: totto2727-org/monorepo/.github/actions/setup-fsl@main
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen@main
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen-tanstack-oracles@main
```

### Pin a specific version

```yaml
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen-tanstack-oracles@main
  with:
    version: 0.1.0
```

## Inputs

| Input     | Default  | Purpose                                                |
| --------- | -------- | ------------------------------------------------------ |
| `version` | `latest` | Package version or dist-tag (`0.1.0`, `latest`, etc.). |
