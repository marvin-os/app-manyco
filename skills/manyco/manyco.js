#!/usr/bin/env node
"use strict";

/**
 * manyco.js — minimal ManyCo Network API v1 CLI (api.manyco.ai).
 *
 * Zero npm dependencies; uses Node's global `fetch` (Node 18+). Inside the
 * MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route every request
 * through the mbx-proxy sidecar, which swaps the
 * `Authorization: Bearer proxy-internal` sentinel for the vaulted ManyCo API
 * key (mk_live_… or mk_test_…). This script never sees or stores a key — do
 * not add key handling here.
 *
 * API facts this script leans on (https://api.manyco.ai/docs):
 *   - JSON over HTTPS; errors are {error:{code,message,request_id}};
 *   - 429 (100 calls / 10 s per key) and 5xx are always safe to retry, so the
 *     client retries them with a Retry-After-aware, bounded backoff;
 *   - every write is idempotent on the partner's own ids (external_id,
 *     location code, brand external_id, fulfillment id);
 *   - GET /items is ordered by last change and paginated with a cursor —
 *     keep next_cursor to pick up only what changed since;
 *   - money is integer cents; times are ISO-8601 UTC.
 *
 * Usage: node manyco.js <resource> <action> [args] [--flags]   (see --help)
 */

const fs = require("fs");

const pkg = { name: "MarvinOS-ManyCo", version: "0.1.0" };

const API = "https://api.manyco.ai/v1";
const API_KEY_SENTINEL = "proxy-internal";

const ITEM_STATUSES = ["brand_window", "available", "reserved", "sold", "shipped", "delivered", "returned", "not_for_sale", "withdrawn"];
const FULFILLMENT_STATUSES = ["requested", "shipped", "cancelled"];
const GRADES = ["A", "B", "C"];
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 100;
const MAX_BATCH = 1000;
const LOCATION_CODE_RE = /^[a-z0-9][a-z0-9-]{1,59}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Retry policy for 429 / 5xx: bounded attempts, Retry-After honoured but capped.
const RETRY = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 20000 };

const HELP = `manyco — ManyCo Network API v1 CLI (auth injected by mbx-proxy)

Usage: node manyco.js <resource> <action> [args] [--flags]

Health
  health                                     GET /health — is the API up (unauthenticated)

Items
  items list [--cursor <c>] [--limit 100] [--all] [--max-pages 20] [--status sold]
                                             Your items in the order they last changed. Prints
                                             next_cursor / has_more; keep the cursor to fetch only
                                             what changed since. --all follows has_more (bounded by
                                             --max-pages). --status filters client-side.
  items get <id|external_id>                 One item and its history[]
  items send <file.json|-> --allow-write      WRITE: send graded items (create/update, ≤ 1,000 per
                                             call). Input: a JSON array of ItemInput, {items:[…]},
                                             one object, or NDJSON; "-" reads stdin.
  items withdraw <external_id>... [--file ids.json] [--reason "..."] --allow-write
                                             WRITE: take items back (≤ 1,000 external_ids per call)

Locations
  locations list                             Your locations (hubs and 3PLs)
  locations put <code> --name "..." [--operator "..."] --city X --region X --postal-code X
                [--line1 "..."] [--country US] | --body '{json}' | --file loc.json  --allow-write
                                             WRITE: create or update a location by your code
                                             (^[a-z0-9][a-z0-9-]{1,59}$)

Brands
  brands list                                Your brands and what each lets ManyCo do
  brands put <external_id> [--name "..."] [--public-listing false] --allow-write
                                             WRITE: record a brand and its agreement (name is
                                             required the first time; public_listing true is
                                             refused for now — every brand is sold discreetly)

Fulfillments
  fulfillments list [--status requested|shipped|cancelled] [--limit 100]
                                             What to ship, oldest first (default: requested).
                                             ship_to is included only while waiting to ship.
  fulfillments shipped <id> --carrier UPS --tracking 1Z... [--label-cents 850] --allow-write
                                             WRITE: mark a fulfillment shipped (safe to send twice)

Payouts
  payouts list                               Your payouts (status pending|held|sent|failed|carried)
  payouts get <id>                           One payout's statement by brand and by item

Conventions
  --allow-write  required for every write; only pass it when the user explicitly asked
  --dry-run      print the request that would be sent (method, url, body) and exit without calling
  --json         print the raw API response (lists are already raw; this disables the small
                 summaries the CLI adds, such as counts)
  --compact      single-line JSON (default is pretty-printed)
  --body <json> / --file <path>   raw JSON body for the put / send / withdraw commands

Exit codes
  0 ok · 1 API error (incl. 403 missing scope, 404, 409) · 2 usage error · 3 network error ·
  4 auth (401/407: connect the API key on the ManyCo App page) · 5 refused write (re-run with
  --allow-write only when the user explicitly asked) · 6 rate limited / ManyCo unavailable after
  ${RETRY.maxAttempts} attempts (429 / 5xx are retried automatically, honouring Retry-After)

Examples
  node manyco.js health
  node manyco.js items list --limit 50
  node manyco.js items list --all --max-pages 5 --compact
  node manyco.js items get NW-000123
  node manyco.js items send ./graded-batch.json --dry-run
  node manyco.js items send ./graded-batch.json --allow-write
  node manyco.js items withdraw NW-000123 NW-000124 --reason "brand sold it" --allow-write
  node manyco.js locations put northwind-nj-1 --name "Northwind hub, Edison NJ" --operator "Acme 3PL" \\
       --line1 "1 Main St" --city Edison --region NJ --postal-code 08817 --allow-write
  node manyco.js brands put acme --name "Acme Apparel" --public-listing false --allow-write
  node manyco.js fulfillments list --status requested
  node manyco.js fulfillments shipped 2f6b…-uuid --carrier UPS --tracking 1Z999AA10123456784 --allow-write
  node manyco.js payouts get 7c1e…-uuid
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["allow-write", "dry-run", "json", "compact", "all", "help", "h"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      flags[key] = m[2];
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

class UsageError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 2;
  }
}

function fail(msg, code = 2) {
  process.stderr.write(`manyco: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`manyco: ${msg}\n`);
}

function str(v) {
  return v === undefined || v === true ? undefined : String(v);
}

function int(v, label, fallback) {
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new UsageError(`${label} must be an integer`);
  return n;
}

function requireArg(v, label) {
  if (v === undefined || v === true || String(v).trim() === "") throw new UsageError(`missing <${label}>`);
  return String(v).trim();
}

function enc(s) {
  return encodeURIComponent(String(s));
}

function parseBool(v, label) {
  if (v === undefined) return undefined;
  if (v === true) return true;
  const s = String(v).trim().toLowerCase();
  if (["true", "1", "yes"].includes(s)) return true;
  if (["false", "0", "no"].includes(s)) return false;
  throw new UsageError(`${label} must be true or false`);
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Parse a JSON object from text; arrays and scalars are rejected. */
function parseJsonObject(text, label) {
  let v;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${label}: invalid JSON (${e.message})`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new UsageError(`${label}: expected a JSON object`);
  return v;
}

/**
 * Parse the input for `items send`: a JSON array of ItemInput, {items:[…]},
 * a single ItemInput object, or NDJSON (one object per line). Returns the
 * array of items; validates the obvious required fields client-side so a
 * malformed batch fails before any call is made.
 */
function parseItemsInput(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) throw new UsageError("items send: empty input");
  let rows;
  try {
    const v = JSON.parse(trimmed);
    if (Array.isArray(v)) rows = v;
    else if (v && typeof v === "object" && Array.isArray(v.items)) rows = v.items;
    else if (v && typeof v === "object") rows = [v];
    else throw new UsageError("items send: expected an array, {items:[…]} or an object");
  } catch (e) {
    if (e instanceof UsageError) throw e;
    // NDJSON
    rows = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l, i) => {
        try {
          return JSON.parse(l);
        } catch (err) {
          throw new UsageError(`items send: line ${i + 1} is not valid JSON (${err.message})`);
        }
      });
  }
  if (!rows.length) throw new UsageError("items send: no items in input");
  if (rows.length > MAX_BATCH) throw new UsageError(`items send: ${rows.length} items — the API accepts at most ${MAX_BATCH} per call; split the batch`);
  const REQUIRED = ["external_id", "brand", "node", "title", "msrp_cents", "grade", "graded_at", "photos"];
  rows.forEach((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new UsageError(`items send: item ${i} is not an object`);
    const missing = REQUIRED.filter((k) => r[k] === undefined || r[k] === null || r[k] === "");
    if (missing.length) throw new UsageError(`items send: item ${i} (${r.external_id || "?"}) is missing ${missing.join(", ")}`);
    if (!GRADES.includes(r.grade)) throw new UsageError(`items send: item ${i} (${r.external_id}) grade must be A, B or C`);
    if (!Array.isArray(r.photos) || !r.photos.length || !r.photos.every((p) => typeof p === "string" && p.startsWith("https://"))) {
      throw new UsageError(`items send: item ${i} (${r.external_id}) photos must be a non-empty array of https:// URLs`);
    }
    if (!r.brand || typeof r.brand !== "object" || !r.brand.external_id || !r.brand.name) throw new UsageError(`items send: item ${i} (${r.external_id}) brand needs external_id and name`);
    if (!Number.isInteger(r.msrp_cents) || r.msrp_cents < 1) throw new UsageError(`items send: item ${i} (${r.external_id}) msrp_cents must be a positive integer (cents)`);
  });
  return rows;
}

/** Parse the ids for `items withdraw`: positionals and/or a JSON file ({external_ids:[…]} or an array). */
function parseWithdrawIds(positionals, fileText) {
  const ids = [...(positionals || [])].map((s) => String(s).trim()).filter(Boolean);
  if (fileText !== undefined) {
    let v;
    try {
      v = JSON.parse(fileText);
    } catch (e) {
      throw new UsageError(`items withdraw: --file is not valid JSON (${e.message})`);
    }
    const arr = Array.isArray(v) ? v : v && Array.isArray(v.external_ids) ? v.external_ids : null;
    if (!arr) throw new UsageError("items withdraw: --file must be a JSON array of external_ids or {external_ids:[…]}");
    for (const x of arr) {
      if (typeof x !== "string" || !x.trim()) throw new UsageError("items withdraw: every external_id must be a non-empty string");
      ids.push(x.trim());
    }
  }
  const unique = [...new Set(ids)];
  if (!unique.length) throw new UsageError("items withdraw: pass at least one <external_id> (or --file)");
  if (unique.length > MAX_BATCH) throw new UsageError(`items withdraw: ${unique.length} ids — the API accepts at most ${MAX_BATCH} per call`);
  return unique;
}

/** Body for PUT /locations/{code} from flags (or a raw --body / --file object merged under flags). */
function buildLocationBody(flags, base) {
  const body = { ...(base || {}) };
  const address = { ...((base && base.address) || {}) };
  if (flags.name !== undefined) body.name = str(flags.name);
  if (flags.operator !== undefined) body.operator = str(flags.operator);
  const addrFlags = { line1: "line1", city: "city", region: "region", "postal-code": "postal_code", country: "country" };
  for (const [flag, key] of Object.entries(addrFlags)) if (flags[flag] !== undefined) address[key] = str(flags[flag]);
  if (Object.keys(address).length) body.address = address;
  if (!body.name) throw new UsageError("locations put: --name is required");
  if (!body.address) throw new UsageError("locations put: an address is required (--city, --region, --postal-code; --line1 / --country optional)");
  for (const k of ["city", "region", "postal_code"]) if (!body.address[k]) throw new UsageError(`locations put: address.${k} is required (--${k.replace("_", "-")})`);
  if (body.address.country !== undefined && !/^[A-Z]{2}$/.test(String(body.address.country))) throw new UsageError("locations put: --country must be a 2-letter upper-case code (e.g. US)");
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

/** Body for PUT /brands/{external_id}. public_listing defaults to false (the only value ManyCo accepts today). */
function buildBrandBody(flags, base) {
  const body = { ...(base || {}) };
  if (flags.name !== undefined) body.name = str(flags.name);
  const pl = parseBool(flags["public-listing"], "--public-listing");
  if (pl !== undefined) body.public_listing = pl;
  if (body.public_listing === undefined) body.public_listing = false;
  if (typeof body.public_listing !== "boolean") throw new UsageError("brands put: public_listing must be a boolean");
  if (body.public_listing === true) note("warning: public_listing true is refused by ManyCo for now (409 discreet_only) — every brand is sold discreetly");
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

/** Body for POST /fulfillments/{id}/shipped. */
function buildShippedBody(flags, base) {
  const body = { ...(base || {}) };
  if (flags.carrier !== undefined) body.carrier = str(flags.carrier);
  if (flags.tracking !== undefined) body.tracking = str(flags.tracking);
  if (flags["label-cents"] !== undefined) body.label_cents = int(flags["label-cents"], "--label-cents");
  if (!body.carrier) throw new UsageError("fulfillments shipped: --carrier is required (e.g. UPS)");
  if (!body.tracking) throw new UsageError("fulfillments shipped: --tracking is required");
  if (String(body.carrier).length > 40) throw new UsageError("fulfillments shipped: carrier must be ≤ 40 characters");
  if (String(body.tracking).length > 100) throw new UsageError("fulfillments shipped: tracking must be ≤ 100 characters");
  if (body.label_cents !== undefined && (!Number.isInteger(body.label_cents) || body.label_cents < 0 || body.label_cents > 10000)) {
    throw new UsageError("fulfillments shipped: --label-cents must be an integer 0-10000");
  }
  return body;
}

/**
 * Delay before retry `attempt` (1-based) of a 429 / 5xx. Honours a numeric
 * or HTTP-date Retry-After header, otherwise exponential backoff; always
 * bounded by RETRY.maxDelayMs.
 */
function retryDelayMs(attempt, retryAfter, policy = RETRY, now = Date.now()) {
  let ms;
  if (retryAfter !== undefined && retryAfter !== null && String(retryAfter).trim() !== "") {
    const s = String(retryAfter).trim();
    if (/^\d+$/.test(s)) ms = Number(s) * 1000;
    else {
      const t = Date.parse(s);
      if (!Number.isNaN(t)) ms = t - now;
    }
  }
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) ms = policy.baseDelayMs * 2 ** (attempt - 1);
  return Math.min(policy.maxDelayMs, Math.max(0, Math.round(ms)));
}

/** Is this response worth retrying (the API says 429 and 5xx always are)? */
function isRetryable(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Map a failed call to an exit code + guidance. 401/407 → 4 (connect the
 * key), exhausted 429/5xx → 6, everything else → 1.
 */
function classifyFailure(result) {
  const status = result && result.status;
  const code = result && result.body && result.body.error && result.body.error.code;
  if (status === 407 || status === 401) {
    return { code: 4, note: "401/407 — no ManyCo API key is connected (or it was rejected / regenerated). Ask the user to connect their key on the ManyCo App page in MarvinOS (portal → Developers → API keys). Never ask for the key in chat." };
  }
  if (status === 429) return { code: 6, note: "429 — still rate limited after retries (100 calls per 10 s per key). Wait before retrying; do not loop." };
  if (status >= 500) return { code: 6, note: `${status} — ManyCo is unavailable after ${RETRY.maxAttempts} attempts. Check \`health\`, then retry later; writes are idempotent so resending is safe.` };
  if (status === 403) return { code: 1, note: `403 ${code || "forbidden"} — the connected key lacks the scope for this call (items:write for sending items, fulfillment for fulfillments). The user must grant it in the ManyCo portal → Developers → API keys.` };
  if (status === 404) return { code: 1, note: "404 not_found — no such id on the connected account (remember mk_test_ keys see only the sandbox)." };
  if (status === 409) return { code: 1, note: `409 ${code || "conflict"} — code_taken: prefix the location code with your name; discreet_only: public_listing must be false; or the fulfillment was cancelled.` };
  if (status === 413) return { code: 1, note: "413 — batch too large; send at most 1,000 items / ids per call." };
  return { code: 1 };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function baseHeaders() {
  return {
    Authorization: `Bearer ${API_KEY_SENTINEL}`,
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
  };
}

function withQuery(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One API call with bounded retries on 429 / 5xx. Resolves to
 * {ok, status, url, body, proxyHint?, attempts}; never throws on HTTP
 * errors. Throws {code: 3} on a network failure. `fetchImpl` / `sleep` are
 * injectable for tests.
 */
async function request(method, path, { query, body, fetchImpl = fetch, sleep = sleepMs, policy = RETRY, onRetry } = {}) {
  const url = withQuery(`${API}${path}`, query);
  const init = { method, headers: baseHeaders() };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let attempt = 0;
  for (;;) {
    attempt++;
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (e) {
      const err = new Error(`network error calling ${url}: ${e.message}`);
      err.code = 3;
      throw err;
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    const hint = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-marvinos-proxy-hint") : null;
    const result = { ok: res.ok, status: res.status, url, body: data, attempts: attempt, ...(hint ? { proxyHint: hint } : {}) };
    if (res.ok || !isRetryable(res.status) || attempt >= policy.maxAttempts) return result;
    const retryAfter = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
    const delay = retryDelayMs(attempt, retryAfter, policy);
    if (onRetry) onRetry({ status: res.status, attempt, delay, retryAfter });
    await sleep(delay);
  }
}

/** CLI wrapper: run the request, print + exit on failure, return the body on success. */
async function call(method, path, opts = {}) {
  let result;
  try {
    result = await request(method, path, {
      ...opts,
      onRetry: ({ status, attempt, delay }) => note(`${status} on attempt ${attempt} — retrying in ${delay} ms`),
    });
  } catch (e) {
    if (e.code === 3) fail(e.message, 3);
    throw e;
  }
  if (!result.ok) {
    const { ok, attempts, ...err } = result;
    process.stderr.write(JSON.stringify(err, null, 2) + "\n");
    const c = classifyFailure(result);
    if (c.note) note(c.note);
    process.exit(c.code);
  }
  return result.body;
}

// ---------------------------------------------------------------------------
// output + input
// ---------------------------------------------------------------------------

function print(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

function readInput(spec) {
  if (spec === "-") return fs.readFileSync(0, "utf8");
  try {
    return fs.readFileSync(spec, "utf8");
  } catch (e) {
    throw new UsageError(`cannot read ${spec}: ${e.message}`);
  }
}

/** Raw body from --body '<json>' or --file <path>, or undefined. */
function rawBodyFromFlags(flags, label) {
  if (flags.body !== undefined && flags.file !== undefined) throw new UsageError(`${label}: pass either --body or --file, not both`);
  if (flags.body !== undefined) return parseJsonObject(requireArg(flags.body, "--body"), `${label}: --body`);
  if (flags.file !== undefined) return parseJsonObject(readInput(requireArg(flags.file, "--file")), `${label}: --file`);
  return undefined;
}

function requireWrite(flags, what) {
  if (flags["dry-run"]) return;
  if (!flags["allow-write"]) {
    fail(`${what} changes the ManyCo account — re-run with --allow-write only if the user explicitly asked for this change (or --dry-run to preview)`, 5);
  }
}

function dryRun(method, path, body, flags) {
  print({ dryRun: true, method, url: `${API}${path}`, headers: { ...baseHeaders(), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, ...(body !== undefined ? { body } : {}) }, flags);
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

async function cmdHealth(pos, flags) {
  print(await call("GET", "/health"), flags);
}

async function cmdItemsList(pos, flags) {
  const limit = int(flags.limit, "--limit", DEFAULT_LIMIT);
  if (limit < 1 || limit > MAX_LIMIT) throw new UsageError(`--limit must be 1-${MAX_LIMIT}`);
  const status = str(flags.status);
  if (status && !ITEM_STATUSES.includes(status)) throw new UsageError(`--status must be one of ${ITEM_STATUSES.join(", ")}`);
  const maxPages = int(flags["max-pages"], "--max-pages", 20);
  let cursor = str(flags.cursor);
  const startCursor = cursor;
  const items = [];
  let pages = 0;
  let last;
  do {
    last = await call("GET", "/items", { query: { cursor, limit } });
    pages++;
    items.push(...(last.items || []));
    cursor = last.next_cursor || undefined;
    if (!flags.all) break;
    if (last.has_more && pages >= maxPages) {
      note(`stopped after ${maxPages} page(s) with has_more still true — resume with --cursor ${cursor}`);
      break;
    }
  } while (last.has_more && cursor);
  if (flags.json && !flags.all) return print(last, flags);
  const filtered = status ? items.filter((i) => i.status === status) : items;
  print({ ...(startCursor ? { cursor: startCursor } : {}), ...(status ? { status } : {}), pages, count: filtered.length, items: filtered, next_cursor: last.next_cursor ?? null, has_more: !!last.has_more }, flags);
}

async function cmdItemsGet(pos, flags) {
  const id = requireArg(pos[2], "id|external_id");
  print(await call("GET", `/items/${enc(id)}`), flags);
}

async function cmdItemsSend(pos, flags) {
  const spec = requireArg(pos[2], "file.json|-");
  const items = parseItemsInput(readInput(spec));
  requireWrite(flags, "items send");
  const body = { items };
  if (flags["dry-run"]) return dryRun("POST", "/items", body, flags);
  const raw = await call("POST", "/items", { body });
  if (flags.json) return print(raw, flags);
  const results = raw.results || [];
  const errors = results.filter((r) => r.status === "error");
  const warnings = results.filter((r) => Array.isArray(r.warnings) && r.warnings.length);
  print({ sent: items.length, counts: raw.counts, errors, warnings, results }, flags);
  if (errors.length) note(`${errors.length} of ${items.length} item(s) were rejected — see errors[]; the rest were taken`);
}

async function cmdItemsWithdraw(pos, flags) {
  const fileText = flags.file !== undefined ? readInput(requireArg(flags.file, "--file")) : undefined;
  const external_ids = parseWithdrawIds(pos.slice(2), fileText);
  requireWrite(flags, "items withdraw");
  const body = { external_ids };
  const reason = str(flags.reason);
  if (reason) {
    if (reason.length > 300) throw new UsageError("--reason must be ≤ 300 characters");
    body.reason = reason;
  }
  if (flags["dry-run"]) return dryRun("POST", "/items/withdraw", body, flags);
  const raw = await call("POST", "/items/withdraw", { body });
  if (flags.json) return print(raw, flags);
  const results = raw.results || [];
  const errors = results.filter((r) => r.status === "error");
  print({ requested: external_ids.length, withdrawn: results.filter((r) => r.status === "withdrawn").length, errors, results }, flags);
}

async function cmdLocationsList(pos, flags) {
  print(await call("GET", "/locations"), flags);
}

async function cmdLocationsPut(pos, flags) {
  const code = requireArg(pos[2], "code");
  if (!LOCATION_CODE_RE.test(code)) throw new UsageError(`location code "${code}" must match ^[a-z0-9][a-z0-9-]{1,59}$ (lower-case letters, digits, dashes)`);
  const body = buildLocationBody(flags, rawBodyFromFlags(flags, "locations put"));
  requireWrite(flags, "locations put");
  if (flags["dry-run"]) return dryRun("PUT", `/locations/${enc(code)}`, body, flags);
  print(await call("PUT", `/locations/${enc(code)}`, { body }), flags);
}

async function cmdBrandsList(pos, flags) {
  print(await call("GET", "/brands"), flags);
}

async function cmdBrandsPut(pos, flags) {
  const id = requireArg(pos[2], "external_id");
  if (id.length > 100) throw new UsageError("brand external_id must be ≤ 100 characters");
  const body = buildBrandBody(flags, rawBodyFromFlags(flags, "brands put"));
  requireWrite(flags, "brands put");
  if (flags["dry-run"]) return dryRun("PUT", `/brands/${enc(id)}`, body, flags);
  print(await call("PUT", `/brands/${enc(id)}`, { body }), flags);
}

async function cmdFulfillmentsList(pos, flags) {
  const status = str(flags.status) || "requested";
  if (!FULFILLMENT_STATUSES.includes(status)) throw new UsageError(`--status must be one of ${FULFILLMENT_STATUSES.join(", ")}`);
  const limit = int(flags.limit, "--limit", DEFAULT_LIMIT);
  if (limit < 1 || limit > MAX_LIMIT) throw new UsageError(`--limit must be 1-${MAX_LIMIT}`);
  const raw = await call("GET", "/fulfillments", { query: { status, limit } });
  if (flags.json) return print(raw, flags);
  const fulfillments = raw.fulfillments || [];
  print({ status, count: fulfillments.length, fulfillments }, flags);
}

async function cmdFulfillmentsShipped(pos, flags) {
  const id = requireArg(pos[2], "fulfillment id");
  if (!UUID_RE.test(id)) throw new UsageError(`fulfillment id "${id}" is not a uuid (use the id from fulfillments list)`);
  const body = buildShippedBody(flags, rawBodyFromFlags(flags, "fulfillments shipped"));
  requireWrite(flags, "fulfillments shipped");
  if (flags["dry-run"]) return dryRun("POST", `/fulfillments/${enc(id)}/shipped`, body, flags);
  const raw = await call("POST", `/fulfillments/${enc(id)}/shipped`, { body });
  print(raw, flags);
  if (raw && raw.already) note("this fulfillment was already marked shipped — nothing changed");
}

async function cmdPayoutsList(pos, flags) {
  print(await call("GET", "/payouts"), flags);
}

async function cmdPayoutsGet(pos, flags) {
  const id = requireArg(pos[2], "payout id");
  print(await call("GET", `/payouts/${enc(id)}`), flags);
}

const COMMANDS = {
  health: { "": cmdHealth },
  items: { list: cmdItemsList, get: cmdItemsGet, send: cmdItemsSend, withdraw: cmdItemsWithdraw },
  locations: { list: cmdLocationsList, put: cmdLocationsPut },
  brands: { list: cmdBrandsList, put: cmdBrandsPut },
  fulfillments: { list: cmdFulfillmentsList, shipped: cmdFulfillmentsShipped },
  payouts: { list: cmdPayoutsList, get: cmdPayoutsGet },
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const resource = positional[0];
  if (!resource || flags.help || flags.h || resource === "help") {
    process.stdout.write(HELP);
    return;
  }
  const group = COMMANDS[resource];
  if (!group) fail(`unknown command "${resource}" (see --help)`);
  const action = group[""] ? "" : positional[1];
  const fn = group[action];
  if (!fn) fail(`unknown action "${action || ""}" for ${resource} — expected one of ${Object.keys(group).join(", ")} (see --help)`);
  try {
    await fn(positional, flags);
  } catch (e) {
    if (e instanceof UsageError) fail(e.message, 2);
    throw e;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  API,
  API_KEY_SENTINEL,
  RETRY,
  ITEM_STATUSES,
  FULFILLMENT_STATUSES,
  GRADES,
  UsageError,
  parseArgs,
  parseJsonObject,
  parseItemsInput,
  parseWithdrawIds,
  buildLocationBody,
  buildBrandBody,
  buildShippedBody,
  retryDelayMs,
  isRetryable,
  classifyFailure,
  baseHeaders,
  withQuery,
  request,
};
