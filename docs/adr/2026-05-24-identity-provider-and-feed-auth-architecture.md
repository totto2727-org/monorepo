# ADR: Identity Provider and Feed Platform Auth Architecture

- **Date:** 2026-05-24 (updated to reflect Better Auth 1.7 stateless session architecture)
- **Status:** Accepted

## Context

`identity-provider`, `feed-platform-web`, and `feed-platform-backend` run as separate Cloudflare Workers. We need a self-hosted, Edge-compatible authentication architecture supporting passwordless login (Passkey + Magic Link), OAuth 2.1 / OIDC federation, and stateless session verification across Workers without external auth SaaS or shared application databases.

## Decision

1. **Reusable Identity Provider (`js/app/identity-provider`)**: Keep `identity-provider` decoupled from `feed-platform-*` domain logic so future apps can reuse it. Store IdP users, sessions, passkeys, and OAuth tables in its own Turso/LibSQL database (managed with Atlas + `atlas-to-kysely`), separate from `feed-platform-web`'s database.
2. **Better Auth on Cloudflare Workers**: Use Better Auth (`^1.7`) with `passkey`, `magicLink`, `oauthProvider`, and `jwt` (ES256 JWKS at `/api/v1/auth/jwks`) plugins.
   - **Magic Link**: Use Better Auth's built-in single-use, 10-minute default expiry tokens. Send mail via Cloudflare Email Workers in production (`app/feature/email/cloudflare.ts`) and console mock in development (`mock.ts`). Coexist with Passkey (Magic Link serves initial signup and account recovery).
   - **Passkey**: Use WebAuthn registration (behind active IdP session on `/app/passkey/register`) and authentication (`/login/passkey`), both converging on `/login/callback` for return-to redirection.
3. **Cross-app Relying-Party Session (`feed-platform-web` + `feed-platform-backend`)**:
   - `feed-platform-web` authenticates against `identity-provider` via Better Auth `genericOAuth` (`signInSocial`, PKCE, OIDC discovery, `requireIdTokenVerification: true`, callback `/api/v1/auth/callback/identity-provider`).
   - `feed-platform-web` and `feed-platform-backend` share Better Auth stateless JWE session cookie configuration (`cookieCache: { enabled: true, maxAge: 300, strategy: 'jwe' }`, shared `BETTER_AUTH_SECRET`) and validate requests via `auth.api.getSession({ headers })`. Neither app implements custom OAuth state, PKCE, or JWKS verification.

## Consequences

- No per-request round-trip to `identity-provider` is required for authenticated API calls to `feed-platform-backend`.
- `BETTER_AUTH_SECRET` and stateless JWE cookie settings must stay aligned between `feed-platform-web` and `feed-platform-backend`.
- Behavioral invariants for cross-app sessions, Magic Link, and Passkey flows are formalized in `specs/auth-session.fsl`, `specs/magic-link.fsl`, and `specs/passkey.fsl`, with operational details in `js/app/identity-provider/docs/auth-flow.md`.
