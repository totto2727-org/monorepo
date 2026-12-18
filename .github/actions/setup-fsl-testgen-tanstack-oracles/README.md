# Setup fsl-testgen-target-tanstack-oracles

Install [`@totto2727/fsl-testgen-target-tanstack-oracles`](https://github.com/totto2727-org/fsl-testgen-target-tanstack-oracles) into an isolated prefix using the official Vite+ (`vp`) toolchain via `voidzero-dev/setup-vp`, cache it with `actions/cache`, and add `fsl-testgen-target-tanstack-oracles` to `GITHUB_PATH` for automatic `fsl-testgen --target tanstack-oracles` discovery.

## Usage

### Install with `setup-fsl` and `setup-fsl-testgen`

```yaml
- uses: actions/checkout@v7.0.1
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

| Input        | Default                                          | Purpose                                                                |
| ------------ | ------------------------------------------------ | ---------------------------------------------------------------------- |
| `version`    | `latest`                                         | Package version or dist-tag (`0.1.0`, `latest`, etc.).                 |
| `package`    | `@totto2727/fsl-testgen-target-tanstack-oracles` | Registry package name providing `fsl-testgen-target-tanstack-oracles`. |
| `registry`   | `https://registry.npmjs.org/`                    | Package registry URL used to resolve and install the package.          |
| `cache`      | `'true'`                                         | Cache the installed package prefix with `actions/cache`.               |
| `prefix-key` | `v0-fsl-testgen-tanstack-oracles`                | Cache key prefix for manual invalidation.                              |

## Outputs

| Output      | Purpose                                                     |
| ----------- | ----------------------------------------------------------- |
| `version`   | Resolved exact package version installed.                   |
| `bin-dir`   | Directory containing `fsl-testgen-target-tanstack-oracles`. |
| `cache-hit` | Whether `actions/cache` restored an exact cache match.      |

## Notes

- Uses `voidzero-dev/setup-vp` with `run-install: false` (consistent with `setup-typescript`) and verifies Node.js `>= 24` as required by `@totto2727/fsl-testgen-target-tanstack-oracles`.
- Installs into an isolated directory under `$HOME/.local/share/fsl-testgen-target-tanstack-oracles/<version>` with `vp -C ... add --ignore-scripts --no-lockfile` so the caller's workspace and lockfile are never modified.
