---
name: feed-platform-local-runtime
description: Run and verify identity-provider, feed-platform-web, and feed-platform-backend locally with Wrangler and Vite. Use for production-like Wrangler verification, hot-reload dev setup, DB prep, OAuth seed data, and local auth-flow QA.
metadata:
  author: totto2727
  version: 2.0.0
---

# Feed Platform Local Runtime

Run all commands from the repository root using `vp run` / `vp exec` (never `npx` or `bunx`).
Port and URL defaults live in [LOCAL_PORTS.md](../../../LOCAL_PORTS.md) — never duplicate them here.

## Runtime & Env Rules

- **Separate DBs**: `identity-provider` and `feed-platform-web` use separate Turso/libSQL processes and ports, matching production isolation.
- **Vite Remix apps** (`identity-provider`, `feed-platform-web`): `vp dev` runs Vite hot reload (may branch on `import.meta.env.PROD` for local `devLayer`); `vp run --filter <app> start` runs built output on `wrangler dev`.
- **Direct Wrangler Worker** (`feed-platform-backend`): never branch on `import.meta.env.PROD`; build the Effect runtime from `ctx.env` once at the Hono boundary. Keep local-only URLs under `env.local.vars` (pass `--env local` only for local dev/typegen, never for deploy). Pass explicit bindings in unit tests.

## 1. Preflight Setup & DBs

```bash
vp run w:setup
vp exec just --justfile js/app/identity-provider/Justfile db-schema-apply
vp exec just --justfile js/app/identity-provider/Justfile seed-oauth
```

Start each DB server in its own terminal (keep alive):

```bash
vp exec just --justfile js/app/identity-provider/Justfile db-dev
vp exec just --justfile js/app/feed-platform-web/Justfile db-dev
```

Regenerate Kysely types after schema changes: `vp run --filter <app> setup:kysely`.

## 2. Start Services

**Production-like Wrangler mode** (build first):

```bash
vp run --filter identity-provider build && vp run --filter identity-provider start
vp run --filter feed-platform-web build && vp run --filter feed-platform-web start
vp run --filter feed-platform-backend dev:bff
# Optional health worker: vp run --filter feed-platform-backend dev:health
```

**Hot-reload dev mode**: replace `build && start` above with `vp run --filter <app> dev` for `identity-provider` and `feed-platform-web`. After editing `src/worker/bff/wrangler.jsonc`, run `vp run --filter feed-platform-backend setup:cloudflare:bff`.

## 3. Verify Endpoints & Auth Flow

Resolve URLs from [LOCAL_PORTS.md](../../../LOCAL_PORTS.md):

```bash
curl -i <idp-url>/login
curl -i <web-url>/app
curl -i <backend-bff-url>/health
curl -i <backend-bff-url>/api/v1/me   # expect 401 with WWW-Authenticate: Session error="invalid_session"
```

Run backend auth tests first when debugging session validation:

```bash
vp test run js/app/feed-platform-backend/src/feature/auth/middleware.test.ts js/app/feed-platform-backend/src/feature/health.test.ts
```

Browser QA flow: visit `<web-url>/app` -> redirect to `<idp-url>/login` -> complete Magic Link or Passkey login -> select account -> redirect back to `<web-url>/app` -> confirm `/api/v1/me` succeeds via shared Better Auth stateless JWE session cookie.

## Troubleshooting

- Missing `worker-configuration.d.ts` or `app/feature/db/generated.ts`: run `vp run w:setup`.
- OAuth client not found or redirect URI mismatch: re-run `seed-oauth`.
- Unexpected `401` on `/api/v1/me`: confirm `BETTER_AUTH_SECRET` and stateless JWE `cookieCache` settings match between `feed-platform-web` and `feed-platform-backend`.
