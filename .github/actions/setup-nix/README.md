# Setup Nix

Install Determinate Nix, optionally enable Magic Nix Cache, configure an optional read-only Cloudflare Access binary cache, and prepare a development shell.
This guide serves action users who maintain GitHub workflows.
The cache helper and loopback proxy use Python 3 and its standard library only.
They do not need Node.js, Vite+, workspace dependencies, or a development shell.
GitHub-hosted Linux and macOS runners provide Python 3.

## Usage

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-nix@<commit-sha>
  with:
    cf-access-client-id: ${{ secrets.NIX_CACHE_READ_CF_ACCESS_CLIENT_ID }}
    cf-access-client-secret: ${{ secrets.NIX_CACHE_READ_CF_ACCESS_CLIENT_SECRET }}
    prepare-dev-shell: 'false'
```

Pin the action to a reviewed commit SHA.
Set `magic-nix-cache: 'false'` to skip `DeterminateSystems/magic-nix-cache-action` (for example, in repositories that exceed GitHub Actions' 10 GiB cache limit and encounter HTTP 418 errors) and rely on the read-only Cloudflare Access binary cache:

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-nix@<commit-sha>
  with:
    magic-nix-cache: 'false'
    cf-access-client-id: ${{ secrets.NIX_CACHE_READ_CF_ACCESS_CLIENT_ID }}
    cf-access-client-secret: ${{ secrets.NIX_CACHE_READ_CF_ACCESS_CLIENT_SECRET }}
    prepare-dev-shell: 'false'
```

Leave `cf-access-client-id` and `cf-access-client-secret` empty to skip private cache configuration and keep the default Magic Nix Cache behavior.
On untrusted fork pull requests where repository secrets evaluate to empty strings, the helper performs a clean no-op without starting a proxy or editing `nix.conf`.

| Input                     | Default                                                                      | Purpose                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `magic-nix-cache`         | `'true'`                                                                     | Enable Magic Nix Cache using GitHub Actions cache. Set to `'false'` to skip.             |
| `cf-access-client-id`     | Empty                                                                        | Read-only Cloudflare Access service token client ID. Requires `cf-access-client-secret`. |
| `cf-access-client-secret` | Empty                                                                        | Read-only Cloudflare Access service token client secret. Pass a GitHub secret.           |
| `cache-url`               | `https://nix-cache-ci-read.totto2727.dev`                                    | HTTPS read-only binary cache URL protected by Cloudflare Access.                         |
| `cache-public-key`        | `nix-cache-api.totto2727.dev-1:bco+oOXwgurv+5TXGTPIav32rzxlDYyr6Xa5tCUurJM=` | Nix signing public key in `name:base64` format.                                          |
| `prepare-dev-shell`       | `'true'`                                                                     | Run `nix develop` after cache configuration.                                             |
| `dev-shell`               | `default`                                                                    | Development shell attribute to prepare.                                                  |

## Security and validation

Setting only one of `cf-access-client-id` or `cf-access-client-secret` fails closed before starting a proxy or editing `nix.conf`.
When both credentials are provided, the helper validates:

- `cache-url` uses `https://` with a non-empty host, optional valid port, and no userinfo, query string, fragment, whitespace, or control characters.
- `cache-public-key` uses `name:base64` with valid ASCII base64 bytes and no whitespace or control characters.
- Credentials contain no control characters.

Credentials are passed strictly through environment variables (`set +x`) and kept only in the proxy process memory.
They are never passed as command-line arguments, never written to disk, and never logged.
Errors emit a generic `::error::` message without echoing input values or exception details.

The local proxy (`proxy.py`) binds to `127.0.0.1:0` and allows only `GET` and `HEAD`.
Write and other methods (including `PUT`, `POST`, `DELETE`, `PATCH`, and `OPTIONS`) return `405 Method Not Allowed` with `Allow: GET, HEAD` without contacting the upstream cache.
Client `Authorization`, `CF-Access-*`, `Host`, `Expect`, `Content-Length`, and hop-by-hop headers are stripped before injecting the configured `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers.
Upstream `Authorization`, `CF-Access-*`, `Set-Cookie`, and hop-by-hop response headers are stripped, and upstream error bodies (`>= 400`) are drained and discarded so reflected secrets cannot leak.

## Configuration and runtime requirements

The action runs cache configuration **after Magic Nix Cache (when enabled) and before development-shell preparation**.
Setting `magic-nix-cache: 'false'` skips `DeterminateSystems/magic-nix-cache-action`.
It appends:

- `extra-substituters = http://127.0.0.1:<port>`
- `extra-trusted-public-keys = <cache-public-key>`

to the user's `nix.conf` without replacing system settings, Magic Nix Cache (`127.0.0.1:37515`), public caches, trusted keys, or signature requirements.
The default path is `$XDG_CONFIG_HOME/nix/nix.conf`, or `$HOME/.config/nix/nix.conf` when `XDG_CONFIG_HOME` is empty or unset.
When `NIX_USER_CONF_FILES` is set, the helper appends to the last non-empty entry in its colon-separated list instead.
Do not override these settings later through `NIX_CONFIG`, command-line options, or replacement configuration files.

`configure-cache.py` launches `proxy.py` detached (`start_new_session=True`, closed stdio FDs) so the action step exits immediately while the proxy continues serving subsequent steps.
`RUNNER_TRACKING_ID` is intentionally preserved so GitHub Actions terminates the proxy cleanly during job finalization (`SIGTERM`).
Only the process ID is written to `proxy.pid` (mode `0600`) inside a unique mode-`0700` directory under `RUNNER_TEMP`; no credentials are stored on disk.
If startup or configuration fails, the helper terminates any spawned proxy process and removes its temporary directory.

For a multi-user Nix installation, the runner must be a **trusted daemon client**.
The pinned Determinate installer defaults to `trust-runner-user: true` for a fresh installation.
Because `nix-daemon` connects over plain HTTP to `127.0.0.1:<port>`, no root-readable credential file is required.
The action never edits `/etc/nix` or restarts a daemon.

On Linux and macOS, the proxy uses `SSL_CERT_FILE`, then `NIX_SSL_CERT_FILE`, then Python's default OpenSSL trust store.
If the default store contains no CA certificates (as on some macOS framework Python builds), it falls back to `/etc/ssl/cert.pem` without disabling TLS verification.

Nix sends modified client settings through `RemoteStore::setOptions` and applies them for trusted clients in the daemon.
See the [Nix 2.33.3 remote store implementation](https://github.com/NixOS/nix/blob/2.33.3/src/libstore/remote-store.cc) and [daemon implementation](https://github.com/NixOS/nix/blob/2.33.3/src/libstore/daemon.cc).
See also the [Nix configuration reference](https://nix.dev/manual/nix/2.33/command-ref/conf-file) and the [pinned Determinate action](https://github.com/DeterminateSystems/determinate-nix-action/blob/2a0be2498974c2b6327e19780488744384637d88/action.yml).
