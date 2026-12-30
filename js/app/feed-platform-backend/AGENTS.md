# feed-platform-backend

Read `../identity-provider/docs/auth-flow.md` and `specs/auth-session.fsl` before editing auth code.

- Session validation uses Better Auth stateless JWE cookies (`src/feature/auth/better-auth.ts`, `src/feature/auth/middleware.ts`, `auth.api.getSession({ headers })`) shared with `feed-platform-web`.
- Do not reintroduce custom JWKS, bearer JWT, issuer, audience, or `token_use` verification unless `docs/auth-flow.md` and `specs/auth-session.fsl` are updated first.
- This app runs directly on Wrangler (`dev:bff`, `dev:health`); do not branch on `import.meta.env.PROD`, and keep local URLs under `env.local.vars` (never pass `--env local` when deploying).
