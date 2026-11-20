# Run doc — Aligoo MockUp preview

pnpm monorepo: `web` (Next.js 16 app) + `sanity` (Sanity Studio). The preview serves the `web` frontend.

## Reproduce the artifacts a fresh checkout needs

1. Copy the env file from the main checkout (gitignored, holds Sanity/Upstash/other secrets — never commit):
   ```
   cp "<MAIN_CHECKOUT>/web/.env" web/.env
   ```
   (If the port needs to differ per worktree, adjust any `PORT`/`URL` values in the copy.)
2. Install dependencies with pnpm (node >= 20, pnpm 10):
   ```
   pnpm install
   ```
   (Root `node_modules` and `web/node_modules` are the ones required to run the web app.)

Note: the root `package.json` `dev:*` scripts reference a stale `frontend`/`studio` layout; the real workspace is `web`/`sanity`. Ignore them.

## Run the server

Frontend (Next.js dev server, default port 3000):

```
cd web && pnpm dev
```

- Port: 3000 by default; if taken, pass `-p <port>` (e.g. `pnpm dev -p 3100`).
- For a detached preview run (macOS):
  ```
  { nohup pnpm dev > "<log>" 2>&1 < /dev/null & echo "pid=$!"; disown; }
  ```
- Sanity Studio (optional, separate preview): `cd sanity && pnpm dev` (port 3333).

The Next.js server answers at http://localhost:<port> once ready (may take ~10–30s to compile on first hit).
