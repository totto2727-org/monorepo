# hono-remix-v3-cloudflare-example

Cloudflare Workers + Hono + Remix v3 (`remix/component` SSR) example bundled with Vite (`@cloudflare/vite-plugin`).

- Routing is Hono (`app/app.ts`) and bundling is Vite (`app/assets/entry.ts`); do **not** use `remix/fetch-router` or `remix/assets`. Follow the [official Remix rendering guide](https://github.com/remix-run/remix/blob/main/packages/remix/guides/04-rendering-ui.md).
- Map each route to the narrowest owner: keep simple pages in flat files under `app/controllers/`, promote to a folder with `controller.tsx` only when nested routes/actions appear, and put shared UI in `app/ui/` (avoid generic `app/lib/` or `app/components/`).
- `build` is a Vite+ task; `dev`, `start`, and `deploy` are `package.json` scripts (`vp run --filter hono-remix-v3-cloudflare-example <script>`).
