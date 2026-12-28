# ManyCo App for MarvinOS

[ManyCo](https://manyco.ai) (api.manyco.ai) — the network partners use to send
graded returns to ManyCo, ship what sells and get paid — in MarvinOS. Bundles
the `manyco` skill (a dependency-free Node CLI,
`skills/manyco/manyco.js`, over every endpoint of the
[ManyCo Network API v1](https://api.manyco.ai/docs); reads fully documented,
writes confirm-first) and the `manyco` **read-only data source** declaration
(`sources/manyco/marvinos-source.json`: items, locations, brands,
fulfillments, payouts, payout statement lines → `t_<org>_manyco`).

## What it covers

- **Items:** send graded items (create / update by your `external_id`, up to
  1,000 per call, per-item results and warnings); list items in the order
  they last changed with a cursor (keep it to fetch only what changed since);
  one item with its `history[]`; withdraw items.
- **Locations & brands:** list / upsert hubs and 3PL locations by code; list /
  record brands and their agreement (every brand is sold discreetly).
- **Fulfillments:** what to ship (`requested`, oldest first, with shelf, box
  grouping and ship-to while waiting), `shipped` / `cancelled` history; mark
  one shipped with carrier + tracking (+ optional label cost).
- **Payouts:** list payouts (each carries its statement totals: `brands[]`
  with `pay_brand_cents`, `your_fees`, `your_shipping`); one payout's full
  statement with its per-item `lines[]`.
- **Writes (gated behind `--allow-write`, `--dry-run` to preview):**
  `items send`, `items withdraw`, `locations put`, `brands put`,
  `fulfillments shipped`. Every write is idempotent on your own ids.

## Credential (entered once on the ManyCo App page)

- **ManyCo partner API key** — from the ManyCo portal → Developers → API keys.
  `mk_live_…` acts on the live account; `mk_test_…` reaches the sandbox
  account only, so the key itself picks the environment (there is no separate
  setting). Vaulted as the `manyco` Connection (`label` + `apiKey`), shared
  org-wide by default or per user. It is injected on the wire by `mbx-proxy`
  as `Authorization: Bearer <key>`; the CLI sends the
  `Authorization: Bearer proxy-internal` sentinel and never handles the key.
  The connection test is `GET https://api.manyco.ai/v1/locations`.

Rate limit 100 calls / 10 s per key; errors `{error:{code,message,request_id}}`;
429 and 5xx are retried by the CLI with bounded backoff honouring `Retry-After`
(exit 6 when it gives up). 401 → reconnect (exit 4); 403 → the key lacks a
scope (`items:write`, `fulfillment`).

## Skill

`skills/manyco/` — one route group, host-only `baseUrl` `https://api.manyco.ai`
(every path carries `/v1`), `auth.type: "apiKey"` with header `Authorization`
and template `Bearer {{secret}}`. All 14 API endpoints are routed:

| Read | Write (confirm with the user first) |
|---|---|
| `GET /v1/health` | `POST /v1/items` (send graded items) |
| `GET /v1/items`, `GET /v1/items/{id}` | `POST /v1/items/withdraw` |
| `GET /v1/locations` | `PUT /v1/locations/{code}` |
| `GET /v1/brands` | `PUT /v1/brands/{external_id}` |
| `GET /v1/fulfillments` (requested \| shipped \| cancelled; `cursor` / `next_cursor` / `has_more`) | `POST /v1/fulfillments/{id}/shipped` |
| `GET /v1/payouts`, `GET /v1/payouts/{id}` | |

CLI: `health` · `items list|get|send|withdraw` · `locations list|put` ·
`brands list|put` · `fulfillments list|shipped` · `payouts list|get`
(`node skills/manyco/manyco.js --help`).

## Data source

`app-manifest.json` declares
`dataSources: [{ source: "manyco", connectionProviderKey: "manyco", engine: "declared" }]`
and `sources/manyco/marvinos-source.json` is the whole sync definition: the
platform's generic declared-source engine (no ManyCo code in the core repo)
reads it with the connection's `apiKey` as `Authorization: Bearer`. One run
per connection (= per API key), dataset `t_<org>_manyco`, one scheduled
snapshot per run:

| Table | Endpoint | Publication |
|---|---|---|
| `items` | `GET /v1/items?limit=500` walked by `cursor` / `next_cursor` until `has_more` is false | snapshot by `id` (the whole catalog every run) |
| `locations` | `GET /v1/locations` | snapshot by `code` |
| `brands` | `GET /v1/brands` | snapshot by `external_id` |
| `fulfillments` | `GET /v1/fulfillments?limit=500` walked by `cursor` / `next_cursor` until `has_more` is false (every status, oldest first — ManyCo API 2026-12-28) | snapshot by `id`; `status` (`requested` \| `shipped` \| `cancelled`) is a column on each row |
| `payouts` | `GET /v1/payouts` — since 2026-12-28 every payout carries its statement totals (`brands[]`, `your_fees`, `your_shipping`) | snapshot by `id` |
| `payout_statement_lines` | `GET /v1/payouts/{id}` per payout, `lines[]`; the engine stamps each line with its parent's id as `payout_id` (`parentKey`) | snapshot by (`payout_id`, `item_id`) — one row per statement line |

Not synced: `health`, `GET /v1/items/{id}` (per-item history; the current
state of every item is in `items`) and every write. The engine paces itself
at 8 requests/s (ManyCo allows 100 per 10 s per key), retries 429/5xx with
backoff, and a `403` on `/fulfillments` (key without the fulfillment scope)
marks that table unavailable without failing the rest of the run. A
`mk_test_` connection syncs the sandbox account — label it so sandbox numbers
are not read as live.

### Warehouse contract

- **Dataset:** `t_<org_uuid_with_underscores>_manyco` (the org's UUID with
  `-` replaced by `_`).
- **Tables:** `<orgslug>_manyco_<resource>` for `items`, `locations`,
  `brands`, `fulfillments`, `payouts`, `payout_statement_lines`.
- **Row shape (every table):** `source_key` (the resource's primary key —
  for `payout_statement_lines` the composite `payout_id` + `item_id`),
  `source_record` (the API record as a JSON string, exactly as ManyCo
  returned it — plus `payout_id` on statement lines), `connection_id`,
  `extracted_at`, `published_at`, `publication_id`.
- **Reading fields:** pull scalars out of the JSON with `JSON_VALUE`, arrays
  with `JSON_QUERY_ARRAY` + `UNNEST`. Payout totals:

  ```sql
  SELECT
    JSON_VALUE(source_record, '$.id')                        AS payout_id,
    JSON_VALUE(source_record, '$.date')                      AS payout_date,
    CAST(JSON_VALUE(source_record, '$.amount_cents') AS INT64)          AS amount_cents,
    CAST(JSON_VALUE(source_record, '$.your_fees.net_cents') AS INT64)   AS your_fees_net_cents,
    CAST(JSON_VALUE(source_record, '$.your_shipping.labels_cents') AS INT64) AS labels_cents
  FROM `t_<org>_manyco.<orgslug>_manyco_payouts`;

  -- one row per brand per payout
  SELECT
    JSON_VALUE(p.source_record, '$.id')          AS payout_id,
    JSON_VALUE(b, '$.external_id')               AS brand_external_id,
    CAST(JSON_VALUE(b, '$.pay_brand_cents') AS INT64) AS pay_brand_cents
  FROM `t_<org>_manyco.<orgslug>_manyco_payouts` p,
       UNNEST(JSON_QUERY_ARRAY(p.source_record, '$.brands')) AS b;
  ```

- **Statement lines join to payouts on `payout_id`:**

  ```sql
  SELECT
    JSON_VALUE(p.source_record, '$.date')     AS payout_date,
    JSON_VALUE(l.source_record, '$.item_id')  AS item_id,
    l.source_record                           AS line
  FROM `t_<org>_manyco.<orgslug>_manyco_payout_statement_lines` l
  JOIN `t_<org>_manyco.<orgslug>_manyco_payouts` p
    ON JSON_VALUE(p.source_record, '$.id') = JSON_VALUE(l.source_record, '$.payout_id');
  ```

`node scripts/validate.js` checks the declaration against the same rules as
the platform validator (`source-declaration-schema.js` in `marvin-os/marvin`);
`node --test` pins the read contract above.

### Webhooks (informational)

ManyCo also pushes `fulfillment.requested`, `fulfillment.cancelled`,
`item.sold`, `item.shipped`, `sale.refunded`, `payout.sent` and `ping` events
to a partner URL, signed with `ManyCo-Signature: t=…,v1=<HMAC-SHA256>`.
**This app does not host a webhook receiver**; cursor polling and the synced
tables cover the same data. See https://api.manyco.ai/docs.

## Hosts

`api.manyco.ai` only (OpenAPI `servers[]`: `https://api.manyco.ai/v1`,
live and test keys alike). `requires.apis: ["api.manyco.ai"]`.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata + API_KEY authentication method + dataSources
skills/manyco/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.secrets + routes[] (14 endpoints) + requiredConnections
└── manyco.js                              # the CLI
connections/manyco/
└── marvinos-connection.json               # connection recipe (api_key method, test call, guidance)
```

Everything else (`scripts/`, `tests/`, `.github/`, `package.json`, this
README, `LICENSE`) is repo tooling and is not part of the app bundle.

## GitHub-registered app

Like [`app-tempstick`](https://github.com/marvin-os/app-tempstick) and
[`app-postpilot`](https://github.com/marvin-os/app-postpilot), this repository
lives **outside** the core monorepo and is registered with MarvinOS from
GitHub: Admin → `/apps` → **Register from repository…** → paste
`https://github.com/marvin-os/app-manyco` and pick the branch for the
environment. It contains no registry envelope — just the normal in-tree
layout.

### Branches

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit) until the registry
supports per-environment refs. Promote by fast-forwarding:
`git checkout staging && git merge --ff-only development`.

## Local development loop

Symlink this checkout into a core `marvin` checkout so the existing linters,
aggregate builders and seeders see it as a normal app:

```bash
cd /path/to/marvin
ln -s ../../app-manyco apps/manyco        # adjust the relative path to where this repo lives
node scripts/connections/check-recipes.js   # recipe coverage
node scripts/build-apps-aggregate.js        # or whatever the current aggregate step is
```

Standalone checks (no core checkout needed):

```bash
npm run validate     # node scripts/validate.js — manifest + cross-file consistency
npm test             # node --test — input builders, retry policy, failure classification, CLI dry runs
node skills/manyco/manyco.js --help
```

## License

MIT — see [LICENSE](LICENSE).
