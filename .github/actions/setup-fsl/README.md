# Setup FSL

Install `fslc` and `fslc-lsp` using the official [FSL](https://gitlab.com/fsl-lang/fsl) installer script with `--no-skill`, cache the verified release payload with `actions/cache`, and add the binaries to `GITHUB_PATH`.

## Usage

### Install the latest FSL release

```yaml
- uses: totto2727-org/monorepo/.github/actions/setup-fsl@main
```

### Pin a specific FSL release

```yaml
- uses: totto2727-org/monorepo/.github/actions/setup-fsl@main
  with:
    version: v5.4.0
```

## Inputs

| Input                | Default                                                 | Purpose                                                                            |
| -------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `version`            | `latest`                                                | FSL release tag (`v5.4.0`, `5.4.0`, or `latest`).                                  |
| `install-script-url` | `https://gitlab.com/fsl-lang/fsl/-/raw/main/install.sh` | URL of the official FSL installer script.                                          |
| `release-api-url`    | Empty                                                   | Optional override for `FSL_RELEASE_API_URL` (mirrors or custom release endpoints). |
| `release-base-url`   | Empty                                                   | Optional override for `FSL_RELEASE_BASE_URL` (mirrors or custom asset hosts).      |
| `bin-dir`            | `$HOME/.local/share/fsl/bin`                            | Absolute directory for `fslc` and `fslc-lsp` command links (`FSL_BIN_DIR`).        |
| `data-dir`           | `$HOME/.local/share/fsl/data`                           | Absolute directory for FSL release payloads (`FSL_DATA_DIR`).                      |
| `cache`              | `'true'`                                                | Cache installed FSL binaries and release payloads with `actions/cache`.            |
| `prefix-key`         | `v0-fsl`                                                | Cache key prefix for manual invalidation.                                          |

## Outputs

| Output      | Purpose                                                |
| ----------- | ------------------------------------------------------ |
| `version`   | Resolved FSL release tag (for example `v5.4.0`).       |
| `bin-dir`   | Directory containing `fslc` and `fslc-lsp`.            |
| `data-dir`  | Directory containing FSL release payloads.             |
| `cache-hit` | Whether `actions/cache` restored an exact cache match. |
