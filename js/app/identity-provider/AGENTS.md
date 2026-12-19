# identity-provider

Read `docs/auth-flow.md` and `specs/{auth-session,magic-link,passkey}.fsl` before changing IdP login, consent, OAuth/OIDC, Magic Link, or Passkey behavior.

- Keep Better Auth model/field mappings in `app/feature/auth/better-auth.ts` aligned with `db/schema.hcl`.
- Local seeded client secrets and the identity `storeClientSecret` override are development-only; do not copy them into production config without hashing/encryption.
- Keep `identity-provider` DB separate from `feed-platform-web` DB (see `LOCAL_PORTS.md`).
