---
name: manyco
description: "ManyCo Network API — for partners that send graded returns to ManyCo, ship what sells and get paid. List items by last change (cursor) and one item's history, send or withdraw graded items, list / upsert locations (hubs, 3PLs) and brands, list fulfillments (what to ship) and mark one shipped, read payouts and per-brand / per-item statements. Use when the user asks what sold, what needs shipping, what ManyCo owes or paid, or wants items / locations / brands pushed to ManyCo. Writes are confirm-first. Auth is injected by the proxy — no key handling needed."
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "🔁",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> ManyCo connection: the vaulted `manyco-api-key`. `manyco.js` sends
> `Authorization: Bearer proxy-internal` — a non-secret sentinel — and the
> proxy swaps in the real key (`mk_live_…` or `mk_test_…`) on outbound HTTPS
> to `api.manyco.ai`. The real key never reaches the sandbox, by design.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste their API key into chat, and never put a key
>   in a header, env var or file yourself — just run the commands below.
> - If there is no connection the proxy fails the request with HTTP **407**
>   whose JSON body has `errorCode: "missing_secret"` and a `remedy` carrying
>   the Connect link — that is the only real evidence of a missing connection.
>   The key lives in the ManyCo partner portal → Developers → API keys; the
>   user pastes it on the **ManyCo App page** in MarvinOS (Connect).
>   `manyco.js` prints the `X-MarvinOS-Proxy-Hint` header as `proxyHint`.
> - The key encodes the environment: `mk_live_` acts on the real account,
>   `mk_test_` only on the sandbox. If results look empty or unexpected, ask
>   which key was connected (the connection label usually says).
> - ManyCo errors are `{error:{code,message,request_id}}` with a real HTTP
>   status. **401** = key wrong / regenerated (exit 4 → reconnect). **403** =
>   the key lacks a scope (`items:write` for sending items, `fulfillment` for
>   fulfillments) — the user grants it in the portal. **429** / **5xx** are
>   retried automatically by the CLI (bounded, honouring `Retry-After`); exit 6
>   means it gave up — wait, don't loop. Quote `request_id` to ManyCo support
>   when something looks wrong on their side.
> - To find out whether it works: **just run the command.**

# manyco

Read and manage a partner's ManyCo account from the sandbox. The CLI is
dependency-free and runs with `node` from this skill's directory (the `dir:`
that `marvin-caps skills` prints for `manyco`):

```bash
node manyco.js <resource> <action> [args] [--flags]
node manyco.js --help
```

## When to use

✅ "What sold this week?", "what's waiting to ship from the Edison hub?",
"mark order X shipped with this UPS tracking", "how much did ManyCo pay us
last payout and how much goes to each brand?", "what's the status of item
NW-000123?", "push this batch of graded returns to ManyCo", "add our new
3PL location", "withdraw these items — the brand sold them itself".

❌ Building a webhook receiver (the app does not host one — see Webhooks),
anything about the ManyCo shopper storefront, brand-side contracts beyond
`public_listing`, or paying brands (the statement tells you *what* to pay;
paying is done elsewhere).

## Workflow

1. **Orient.** `locations list` and `brands list` are small and tell you the
   codes / external ids everything else uses. `health` separates a ManyCo
   outage from a key problem.
2. **Items.** `items list` returns items **in the order they last changed**
   with `next_cursor` / `has_more`. For "what changed since …" reuse the
   cursor from the previous run; `--all` follows `has_more` (bounded by
   `--max-pages`, default 20 × up to 500). `--status sold` filters client-side.
   `items get <id|external_id>` adds `history[]` (`received`, `sold`,
   `shipped`, `refunded`, …) — use it for "where is item X now".
3. **Fulfillments.** `fulfillments list` (default `--status requested`) is
   the pick list, oldest first: `item.shelf` says where to pick, `box.ref`
   groups items that ship in one package, `ship_to` is present only while
   the order is waiting. `--status shipped` / `cancelled` for history.
4. **Money.** `payouts list` → pick an id → `payouts get <id>`: `brands[]`
   with `pay_brand_cents` per brand, `your_fees`, `your_shipping`, and
   `lines[]` per item. The lines add up to `amount_cents`. All money is
   **integer cents** — divide by 100 when you quote it.
5. **Writes** (see Safety): `items send`, `items withdraw`, `locations put`,
   `brands put`, `fulfillments shipped`. Preview with `--dry-run`, confirm
   with the user, then run with `--allow-write`.

## Commands

```bash
# Health
node manyco.js health

# Items
node manyco.js items list [--cursor <next_cursor>] [--limit 100] [--all] [--max-pages 20] [--status sold]
node manyco.js items get <id|external_id>
node manyco.js items send <file.json|-> --dry-run            # preview (array, {items:[…]}, object or NDJSON)
node manyco.js items send <file.json|-> --allow-write        # WRITE: ≤ 1,000 items per call
node manyco.js items withdraw <external_id>... [--file ids.json] [--reason "..."] --allow-write

# Locations
node manyco.js locations list
node manyco.js locations put <code> --name "Northwind hub, Edison NJ" [--operator "Acme 3PL"] \
       [--line1 "1 Main St"] --city Edison --region NJ --postal-code 08817 [--country US] --allow-write
node manyco.js locations put <code> --file location.json --allow-write

# Brands
node manyco.js brands list
node manyco.js brands put <external_id> --name "Acme Apparel" [--public-listing false] --allow-write

# Fulfillments
node manyco.js fulfillments list [--status requested|shipped|cancelled] [--limit 100]
node manyco.js fulfillments shipped <uuid> --carrier UPS --tracking 1Z999AA10123456784 [--label-cents 850] --allow-write

# Payouts
node manyco.js payouts list
node manyco.js payouts get <uuid>
```

Flags: `--json` prints the raw API response where the CLI otherwise adds a
small summary (counts, errors[]); `--compact` single-line JSON; `--dry-run`
prints the exact request (method, url, headers with the sentinel, body)
without sending; `--body '<json>'` / `--file <path>` give a raw body for the
put / send / withdraw commands (flags override fields in it).

Exit codes: `0` ok · `1` API error (403 scope, 404, 409, 400) · `2` usage ·
`3` network · `4` auth (401/407 → Connect on the App page) · `5` refused
write · `6` rate limited / ManyCo unavailable after retries.

## Safety — writes are confirm-first

Every write is **idempotent on your own ids** (ManyCo's guarantee), so
re-sending after a timeout is safe. That is not a licence to write without
asking:

1. **Never run `items send`, `items withdraw`, `locations put`, `brands put`
   or `fulfillments shipped` without the user's explicit ask.** The CLI
   refuses them (exit 5) unless `--allow-write` is given; only add it when
   the user asked for exactly that change. Use `--dry-run` first and echo the
   payload (or its summary — "312 items, 3 brands, grades A/B") so there is a
   record.
2. **`items send`** creates or updates by `external_id` — it never
   duplicates, and updates stop once an item is reserved or sold. The CLI
   validates the obvious required fields client-side (`external_id`, `brand`,
   `node`, `title`, `msrp_cents`, `grade` A|B|C, `graded_at`, ≥ 1 `https://`
   photo) before calling. One bad item never stops the others: read
   `errors[]` and `warnings[]` (`location_needs_address`,
   `location_not_saved`) in the result and report them. Needs the
   `items:write` scope.
3. **`items withdraw`** takes items off sale (e.g. the brand sold it itself).
   Confirm the list of ids with the user.
4. **`locations put`** codes are `^[a-z0-9][a-z0-9-]{1,59}$` and account-wide
   unique on ManyCo (409 `code_taken` → prefix your name). Changing the
   address moves every unit there.
5. **`brands put`** — every brand is sold discreetly; `public_listing: true`
   is refused (409 `discreet_only`). `name` is required the first time.
6. **`fulfillments shipped`** makes the sale payable in the next morning's
   payout; `already: true` means it was already marked. Add `--label-cents`
   once per package only when shipping from your own location (ManyCo repays
   it). 409 means the order was cancelled — do not ship it.
7. **Rate limit: 100 calls per 10 s per key.** The CLI retries 429 / 5xx with
   bounded backoff honouring `Retry-After`; on exit 6, wait rather than loop.
   Prefer one `items list --all` over many `items get` calls.

## Data source

The ManyCo app is also a **read-only data source**. When an org admin turns
on sync for a ManyCo connection, the platform's declared-source engine reads
`sources/manyco/marvinos-source.json` (this repo) and copies the account into
the warehouse dataset `t_<org>_manyco` on every scheduled run:

| Table | Source | Publication |
|---|---|---|
| `items` | `GET /v1/items` (cursor walk, limit 500, until `has_more` is false) | snapshot by `id` — the whole catalog, every run |
| `locations` | `GET /v1/locations` | snapshot by `code` |
| `brands` | `GET /v1/brands` | snapshot by `external_id` |
| `fulfillments` | `GET /v1/fulfillments` (cursor walk, limit 500, until `has_more` is false; every status, oldest first) | snapshot by `id`; `status` is a column on each row |
| `payouts` | `GET /v1/payouts` (each payout carries its statement totals: `brands[]`, `your_fees`, `your_shipping`) | snapshot by `id` |
| `payout_statement_lines` | `GET /v1/payouts/{id}` per payout → `lines[]`, each stamped with its `payout_id` | snapshot by (`payout_id`, `item_id`) — one row per statement line; join to `payouts` on `payout_id` |

Tables are `<orgslug>_manyco_<resource>`; each row is `source_key`,
`source_record` (the API record as a JSON string — read it with `JSON_VALUE`
/ `JSON_QUERY_ARRAY`), `connection_id`, `extracted_at`, `published_at`,
`publication_id`. Prefer the warehouse tables for history, joins and "last 90 days" questions;
use this CLI for *now* (what is waiting to ship this minute) and for writes.
Test-key (`mk_test_`) connections sync the sandbox account — label them so
nobody reads sandbox numbers as real.

## Webhooks (informational)

ManyCo can push events to a partner endpoint: `fulfillment.requested`,
`fulfillment.cancelled`, `item.sold`, `item.shipped`, `sale.refunded`,
`payout.sent`, `ping`. Each delivery carries `ManyCo-Event`, `ManyCo-Delivery`
(an id; a delivery can arrive twice) and `ManyCo-Signature:
t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.<raw body>" with the signing
secret>`; the receiver must answer 2xx within 10 s, and ManyCo retries up to
12 times over about a day. **This app does not host a webhook receiver** —
polling via `items list --cursor` / `fulfillments list` and the synced
tables cover the same ground. If the user wants push, point them at the
ManyCo docs (https://api.manyco.ai/docs) rather than improvising a listener.

## Notes

- `items get` accepts ManyCo's uuid **or** your `external_id`.
- Item statuses: `brand_window` (grade A, first 90 days reserved for the
  brand — `brand_window_ends_at`), `available`, `reserved`, `sold`,
  `shipped`, `delivered`, `returned`, `not_for_sale` (grade C), `withdrawn`.
- Grades: A new with tags (on sale right away); B imperfect, shown as such;
  C kept off sale.
- Times are ISO-8601 UTC; money is integer cents; `node` is the location
  code holding the unit.
- Output is JSON by default so it can be piped into further processing.
