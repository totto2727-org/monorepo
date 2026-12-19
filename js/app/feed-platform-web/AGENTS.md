# feed-platform-web

Read `../identity-provider/docs/auth-flow.md` and `specs/auth-session.fsl` before editing auth code.

- Sign-in uses Better Auth `genericOAuth` with `requireIdTokenVerification: true` and stateless JWE session cookies (`app/feature/auth/better-auth.ts`, `app/feature/auth/middleware.ts`), forwarding the session cookie to `feed-platform-backend` (`app/feature/api/client.ts`).
- Do not add custom OAuth state, PKCE, nonce, refresh-token, access-token, or JWT verification code unless `docs/auth-flow.md` and `specs/auth-session.fsl` are updated first.
