# Publish Nix cache

Build one Nix installable, exclude store paths already signed by `cache.nixos.org-1:`, and upload the remaining paths with `nix copy --no-recursive` to a Cloudflare Access-protected HTTPS binary cache.
An existing build is reused when its store paths are available.
When any uncached paths remain, the action starts a local loopback proxy on `127.0.0.1` that injects Cloudflare Access service token headers, runs batched `nix copy --no-recursive` calls through it, and terminates the proxy on exit.
Install Nix and check out the target repository before calling this action.

## Usage

```yaml
- uses: actions/checkout@v7.0.1
- uses: totto2727-org/monorepo/.github/actions/setup-nix@<commit-sha>
  with:
    prepare-dev-shell: 'false'
- uses: totto2727-org/monorepo/.github/actions/publish-nix-cache@<commit-sha>
  with:
    installable: .#my-tool
    cf-access-client-id: ${{ secrets.CF_ACCESS_CLIENT_ID }}
    cf-access-client-secret: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
```

Pin each action to a reviewed commit SHA.
Only run publishing in trusted jobs that have access to the write credentials, not on untrusted pull-request code.
The required `installable` input accepts one target such as `.#my-tool`, a development shell such as `.#devShells.x86_64-linux.default`, or an existing `/nix/store/...` path.
Build platform-specific targets on a runner that can build that platform, or configure a remote builder separately.

## Inputs

| Input                     | Required | Default                              | Purpose                                                                  |
| ------------------------- | -------- | ------------------------------------ | ------------------------------------------------------------------------ |
| `installable`             | Yes      | —                                    | Nix build target or store path to build and copy.                        |
| `cache-url`               | No       | `https://nix-cache-ci.totto2727.dev` | HTTPS binary cache URL protected by Cloudflare Access.                   |
| `cf-access-client-id`     | Yes      | —                                    | Cloudflare Access service token client ID. Pass a GitHub secret.         |
| `cf-access-client-secret` | Yes      | —                                    | Cloudflare Access service token client secret. Pass a GitHub secret.     |
| `compression`             | No       | `zstd`                               | NAR compression method passed to `nix copy` (e.g. `zstd`, `xz`, `none`). |

`cache-url` must use `https://` with a non-empty host and no userinfo, query string, or fragment.
Signing is handled server-side by the cache endpoint; the action does not sign store paths locally.
Credentials are read strictly from environment variables inside the loopback proxy and are never passed as command-line arguments or logged.

## Closure filtering

After `nix build --no-link`, the action inspects the runtime closure with `nix path-info --recursive --json` and filters it through `closure.py`.
Every store path with a signature starting with `cache.nixos.org-1:` is skipped so upstream NixOS cache paths are never uploaded to the private cache; this filtering is always enabled with no toggle input.
Paths with no signatures or only non-`cache.nixos.org-1:` signatures are deduplicated, sorted, and uploaded in batches of 200 using `nix copy --no-recursive`.
If every store path in the closure is already signed by `cache.nixos.org-1:`, the action logs the closure count and exits `0` without starting `proxy.py` or invoking `nix copy`.
Malformed JSON, missing or `null` entries, invalid entries, or non-`/nix/store/...` paths fail closed before starting the proxy.

See the Nix reference for [`nix copy`](https://nix.dev/manual/nix/stable/command-ref/new-cli/nix3-copy).
