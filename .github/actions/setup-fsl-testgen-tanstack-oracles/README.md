# Setup fsl-testgen-target-tanstack-oracles

Install [`@totto2727/fsl-testgen-target-tanstack-oracles`](https://github.com/totto2727-org/fsl-testgen-target-tanstack-oracles) into an isolated npm prefix, cache it with `actions/cache`, and add `fsl-testgen-target-tanstack-oracles` to `GITHUB_PATH` for automatic `fsl-testgen --target tanstack-oracles` discovery.

## Prerequisites

- Node.js `>= 24` and `npm` must be available on `PATH` before invoking this action (for example via `totto2727-org/monorepo/.github/actions/setup-typescript@main`).

## Usage

### Install with `setup-fsl` and `setup-fsl-testgen`

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-typescript@main
- uses: totto2727-org/monorepo/.github/actions/setup-fsl@main
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen@main
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen-tanstack-oracles@main
```

### Pin a specific package version

```yaml
- uses: totto2727-org/monorepo/.github/actions/setup-fsl-testgen-tanstack-oracles@main
  with:
    version: 0.1.0
```

## Inputs

| Input        | Default                                          | Purpose                                                                      |
| ------------ | ------------------------------------------------ | ---------------------------------------------------------------------------- |
| `version`    | `latest`                                         | npm version or dist-tag (`0.1.0`, `latest`, etc.).                           |
| `package`    | `@totto2727/fsl-testgen-target-tanstack-oracles` | npm package name providing the `fsl-testgen-target-tanstack-oracles` binary. |
| `registry`   | `https://registry.npmjs.org/`                    | npm registry URL used to resolve and install the package.                    |
| `cache`      | `'true'`                                         | Cache the installed package prefix with `actions/cache`.                     |
| `prefix-key` | `v0-fsl-testgen-tanstack-oracles`                | Cache key prefix for manual invalidation.                                    |

## Outputs

| Output      | Purpose                                                     |
| ----------- | ----------------------------------------------------------- |
| `version`   | Resolved exact npm package version installed.               |
| `bin-dir`   | Directory containing `fsl-testgen-target-tanstack-oracles`. |
| `cache-hit` | Whether `actions/cache` restored an exact cache match.      |
