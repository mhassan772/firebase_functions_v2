# Reviews Worker

A Cloudflare Worker that stores and serves ratings and comments on Mantooq books, podcasts and podcast episodes. Data lives in Cloudflare D1 (`migrations/`); nothing about reviews is in Firestore. The app calls the `/v1` routes, the admin portal the `/admin` routes, and the account-deletion function `DELETE /service/users/{uid}`. The contract is `API.md`.

| | Production | Staging |
|---|---|---|
| Worker | `mantooq-reviews` | `mantooq-reviews-staging` |
| Domain | `reviews.good-storage.click` | `reviews-staging.good-storage.click` |
| D1 | `mantooq-reviews` | `mantooq-reviews-staging` |
| Cron | `41 3 * * *` UTC: drops old daily counters | same |

Both read Firestore (`mantooq-test`) with a service account and verify Firebase ID tokens with the keys cached in the `GOOGLE_KEYS` KV namespace shared with `get-urls`.

## Layout

- `src/router.ts`: route table, CORS, switches on public responses, error handling.
- `src/auth.ts`, `src/gate.ts`, `src/text.ts`: token and role checks, the listening gate, text cleaning and refusals.
- `src/handlers/`: one module per route group (`reads`, `me`, `reviews`, `votesFlags`, `admin`, `service`).
- `src/db/`: SQL. `stats.ts` recomputes an item's stats in SQL; `queries.ts` holds every list query.
- `src/upstream/`: Firestore reads and the podcast API.
- Token verification and Firestore access are imported from `../get-urls/src`. That code imports `jose`, which is installed here, not there; `wrangler.toml` (`[alias]`), `tsconfig.json` (`paths`) and `vitest.config.ts` (`resolve.alias`) all point `jose` at `./node_modules/jose`.

## Atomic writes

A review write, the reviewer's level update and the item's stats recompute are one `db.batch()`. Cloudflare's D1 documentation (https://developers.cloudflare.com/d1/worker-api/d1-database/, `batch()`) states that D1 runs the statements in order in one SQLite transaction, commits them together, and that if one fails none of the batch takes effect. The local D1 behaves the same: a batch whose last statement broke a primary key left no rows. Votes, flags, deletes and admin actions follow the same pattern. Two writes are split into several batches by design: a ban or unban recomputes every affected item's stats 50 items per batch, and the service delete runs one batch per reviewed item; each batch is consistent on its own, and repeating the call finishes the work.

## Local development

```
npm install
npm run db:migrate:local
npm run dev
```

`wrangler dev` needs a `.dev.vars` file (gitignored) with `GOOGLE_SERVICE_ACCOUNT` (the service account JSON on one line) and `SERVICE_KEY`. Without them the routes that read Firestore answer `upstream_unavailable`.

## Checks

```
npm run typecheck
npm test
npm run build
```

`npm test` runs vitest in Node against a real local D1 (SQLite in workerd) from wrangler's `getPlatformProxy`, with `migrations/0001_init.sql` applied before each test. Google token keys, App Check keys, Identity Toolkit, Firestore and the podcast API are faked at the `fetch` boundary. `test/queryPlans.test.ts` runs `EXPLAIN QUERY PLAN` on every list query and fails on a full scan of `reviews`, `votes`, `flags` or `item_stats`.

`npm run build` bundles both environments with `wrangler deploy --dry-run` into `dist/`; it touches nothing in Cloudflare.

## Seeding the word list

The word list is the owner's; none ships with this repo. Write it as a JSON array of `{ "word": "…", "kind": "word" }` or `"kind": "reserved_name"`, then turn it into SQL cleaned exactly as `PUT /admin/words` cleans it:

```
node seed/words-sql.ts words.json > seed/words.sql
```

`seed/*.sql` is gitignored. Apply it with step 6 below, or paste the entries into the portal, which calls `PUT /admin/words` (500 per request).

## Deploy runbook

Run from `workers/reviews`. Staging first; repeat with production once staging is checked. `--env staging` selects staging; leave it out for production.

1. Install and check: `npm ci && npm run typecheck && npm test && npm run build`.
2. Confirm the D1 databases exist: `npx wrangler d1 list` shows `mantooq-reviews` and `mantooq-reviews-staging` with the ids in `wrangler.toml`.
3. Apply the migrations:
   `npx wrangler d1 migrations apply DB --remote --env staging`
   `npx wrangler d1 migrations apply DB --remote`
4. Set the two secrets per environment (each command prompts for the value; never put it in a file that is tracked):
   `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT --env staging` (the service account JSON used by get-urls, on one line)
   `npx wrangler secret put SERVICE_KEY --env staging` (a new random value, e.g. `openssl rand -hex 32`; the account-deletion function sends it as `X-Service-Key`)
   Then the same two without `--env staging`, with a different `SERVICE_KEY`.
5. Deploy:
   `npx wrangler deploy --env staging`
   `npx wrangler deploy --env=""`
   The `custom_domain` routes in `wrangler.toml` create `reviews-staging.good-storage.click` and `reviews.good-storage.click` and their certificates on the first deploy. Check: `curl https://reviews-staging.good-storage.click/v1/summary` answers 401 `unauthenticated` with `switches` all off.
6. Seed the word list (optional, see above). Build the SQL first with `npm run seed:words`, which reads `seed/first-word-list.json`:
   `npx wrangler d1 execute DB --remote --env staging --file seed/words.sql`
   `npx wrangler d1 execute DB --remote --file seed/words.sql`
7. Turn the server switches on when the app is ready. The migration leaves posting and reading off. Either use the portal, which calls `PUT /admin/settings` with `{ "postingEnabled": true, "readingEnabled": true }`, or run:
   `npx wrangler d1 execute DB --remote --env staging --command "UPDATE settings SET value = 'true' WHERE key IN ('posting_enabled', 'reading_enabled')"`
   `holdMode` is set the same way (`hold_mode` holds a JSON string: `'"first"'`). The Worker reads settings on every request, so a change applies at once.
8. Point the app's Remote Config and the portal at the domain, and the account-deletion function at `DELETE /service/users/{uid}` with the `SERVICE_KEY` of that environment.

### Rollback

- Code: `npx wrangler deployments list [--env staging]`, then `npx wrangler rollback <version-id> [--env staging]`. D1 data is not touched.
- Stop the feature without a deploy: set `posting_enabled` and/or `reading_enabled` to `false` (step 7). Writes then answer `posting_off`; reads return empty data.
- Data: D1 Time Travel restores a database to a minute in the last 30 days: `npx wrangler d1 time-travel restore mantooq-reviews --timestamp <ISO time>`. It replaces everything written since, so use it only for data loss.
- Migrations are forward-only. A later schema change needs its own migration, never an edit to `0001_init.sql`.
