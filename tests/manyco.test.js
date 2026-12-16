"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const CLI = path.join(__dirname, "..", "skills", "manyco", "manyco.js");
const mc = require(CLI);

function run(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", HTTPS_PROXY: "", HTTP_PROXY: "" }, ...opts });
}

function fakeResponse(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(String(k).toLowerCase()) ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

const VALID_ITEM = {
  external_id: "NW-1",
  brand: { external_id: "acme", name: "Acme" },
  node: "northwind-nj-1",
  title: "Acme Jacket",
  msrp_cents: 12000,
  grade: "A",
  graded_at: "2026-01-01T00:00:00Z",
  photos: ["https://cdn.example.com/a.jpg"],
};

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

test("parseArgs: positional, --flag value, --flag=value, boolean flags, trailing --", () => {
  const { positional, flags } = mc.parseArgs(["items", "list", "--cursor", "abc", "--limit=50", "--all", "--json", "--", "--not-a-flag"]);
  assert.deepEqual(positional, ["items", "list", "--not-a-flag"]);
  assert.equal(flags.cursor, "abc");
  assert.equal(flags.limit, "50");
  assert.equal(flags.all, true);
  assert.equal(flags.json, true);
});

test("parseArgs: a value flag given last without a value becomes true", () => {
  const { flags } = mc.parseArgs(["fulfillments", "shipped", "x", "--carrier"]);
  assert.equal(flags.carrier, true);
});

// ---------------------------------------------------------------------------
// headers / url — the sentinel is the only credential ever sent
// ---------------------------------------------------------------------------

test("baseHeaders: Bearer proxy-internal sentinel, JSON accept, descriptive User-Agent", () => {
  const h = mc.baseHeaders();
  assert.equal(h.Authorization, "Bearer proxy-internal");
  assert.equal(h.Accept, "application/json");
  assert.match(h["User-Agent"], /MarvinOS-ManyCo/);
  assert.equal(mc.API, "https://api.manyco.ai/v1");
});

test("withQuery: drops empty / undefined / false params", () => {
  assert.equal(mc.withQuery("https://api.manyco.ai/v1/items", { cursor: undefined, limit: 100, x: "", y: false }), "https://api.manyco.ai/v1/items?limit=100");
});

// ---------------------------------------------------------------------------
// input builders
// ---------------------------------------------------------------------------

test("parseItemsInput: array, {items}, single object, NDJSON", () => {
  assert.equal(mc.parseItemsInput(JSON.stringify([VALID_ITEM])).length, 1);
  assert.equal(mc.parseItemsInput(JSON.stringify({ items: [VALID_ITEM, { ...VALID_ITEM, external_id: "NW-2" }] })).length, 2);
  assert.equal(mc.parseItemsInput(JSON.stringify(VALID_ITEM)).length, 1);
  const nd = `${JSON.stringify(VALID_ITEM)}\n\n${JSON.stringify({ ...VALID_ITEM, external_id: "NW-2" })}\n`;
  assert.deepEqual(
    mc.parseItemsInput(nd).map((i) => i.external_id),
    ["NW-1", "NW-2"]
  );
});

test("parseItemsInput: validates required fields, grade, photos, brand, msrp and batch size", () => {
  assert.throws(() => mc.parseItemsInput(""), /empty input/);
  assert.throws(() => mc.parseItemsInput("[]"), /no items/);
  assert.throws(() => mc.parseItemsInput(JSON.stringify([{ ...VALID_ITEM, title: undefined }])), /missing title/);
  assert.throws(() => mc.parseItemsInput(JSON.stringify([{ ...VALID_ITEM, grade: "D" }])), /grade must be A, B or C/);
  assert.throws(() => mc.parseItemsInput(JSON.stringify([{ ...VALID_ITEM, photos: ["http://x"] }])), /https:\/\//);
  assert.throws(() => mc.parseItemsInput(JSON.stringify([{ ...VALID_ITEM, brand: { name: "x" } }])), /brand needs external_id and name/);
  assert.throws(() => mc.parseItemsInput(JSON.stringify([{ ...VALID_ITEM, msrp_cents: 0 }])), /msrp_cents/);
  assert.throws(() => mc.parseItemsInput("{not json"), /line 1 is not valid JSON/);
  const big = JSON.stringify(Array.from({ length: 1001 }, (_, i) => ({ ...VALID_ITEM, external_id: `NW-${i}` })));
  assert.throws(() => mc.parseItemsInput(big), /at most 1000/);
});

test("parseWithdrawIds: positionals + file, de-duplicated, bounded", () => {
  assert.deepEqual(mc.parseWithdrawIds(["a", "b", "a"]), ["a", "b"]);
  assert.deepEqual(mc.parseWithdrawIds(["a"], JSON.stringify({ external_ids: ["b", "c"] })), ["a", "b", "c"]);
  assert.deepEqual(mc.parseWithdrawIds([], JSON.stringify(["x"])), ["x"]);
  assert.throws(() => mc.parseWithdrawIds([]), /at least one/);
  assert.throws(() => mc.parseWithdrawIds([], "{}"), /JSON array of external_ids/);
  assert.throws(() => mc.parseWithdrawIds([], JSON.stringify([1])), /non-empty string/);
});

test("buildLocationBody: flags → {name, operator, address}, base merged, validation", () => {
  const body = mc.buildLocationBody({ name: "Northwind hub", operator: "Acme 3PL", line1: "1 Main St", city: "Edison", region: "NJ", "postal-code": "08817" });
  assert.deepEqual(body, { name: "Northwind hub", operator: "Acme 3PL", address: { line1: "1 Main St", city: "Edison", region: "NJ", postal_code: "08817" } });
  const merged = mc.buildLocationBody({ city: "Newark" }, { name: "X", address: { city: "Edison", region: "NJ", postal_code: "07101" } });
  assert.equal(merged.address.city, "Newark");
  assert.throws(() => mc.buildLocationBody({ city: "a", region: "b", "postal-code": "c" }), /--name is required/);
  assert.throws(() => mc.buildLocationBody({ name: "X" }), /address is required/);
  assert.throws(() => mc.buildLocationBody({ name: "X", city: "a", region: "b" }), /postal_code is required/);
  assert.throws(() => mc.buildLocationBody({ name: "X", city: "a", region: "b", "postal-code": "c", country: "usa" }), /2-letter/);
});

test("buildBrandBody: public_listing defaults to false; booleans parsed", () => {
  assert.deepEqual(mc.buildBrandBody({ name: "Acme" }), { name: "Acme", public_listing: false });
  assert.deepEqual(mc.buildBrandBody({ "public-listing": "false" }, { name: "Z" }), { name: "Z", public_listing: false });
  assert.throws(() => mc.buildBrandBody({ "public-listing": "maybe" }), /true or false/);
});

test("buildShippedBody: carrier + tracking required, label_cents bounded", () => {
  assert.deepEqual(mc.buildShippedBody({ carrier: "UPS", tracking: "1Z1", "label-cents": "850" }), { carrier: "UPS", tracking: "1Z1", label_cents: 850 });
  assert.throws(() => mc.buildShippedBody({ tracking: "1Z1" }), /--carrier is required/);
  assert.throws(() => mc.buildShippedBody({ carrier: "UPS" }), /--tracking is required/);
  assert.throws(() => mc.buildShippedBody({ carrier: "UPS", tracking: "1Z1", "label-cents": "20000" }), /0-10000/);
});

// ---------------------------------------------------------------------------
// retry policy
// ---------------------------------------------------------------------------

test("retryDelayMs: Retry-After seconds / HTTP-date honoured, bounded; exponential fallback", () => {
  const policy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 20000 };
  assert.equal(mc.retryDelayMs(1, "3", policy), 3000);
  assert.equal(mc.retryDelayMs(1, "120", policy), 20000); // capped
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(mc.retryDelayMs(1, "Thu, 01 Jan 2026 00:00:05 GMT", policy, now), 5000);
  assert.equal(mc.retryDelayMs(1, undefined, policy), 1000);
  assert.equal(mc.retryDelayMs(2, null, policy), 2000);
  assert.equal(mc.retryDelayMs(3, "", policy), 4000);
  assert.equal(mc.retryDelayMs(1, "garbage", policy), 1000);
  assert.equal(mc.isRetryable(429), true);
  assert.equal(mc.isRetryable(503), true);
  assert.equal(mc.isRetryable(404), false);
});

test("request: retries 429 then succeeds, honouring Retry-After via injected sleep", async () => {
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) return fakeResponse(429, { error: { code: "rate_limited", message: "slow down" } }, { "Retry-After": "2" });
    return fakeResponse(200, { locations: [] });
  };
  const res = await mc.request("GET", "/locations", { fetchImpl, sleep: async (ms) => sleeps.push(ms) });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.deepEqual(res.body, { locations: [] });
  assert.deepEqual(sleeps, [2000]);
  assert.equal(calls[0].url, "https://api.manyco.ai/v1/locations");
  assert.equal(calls[0].init.headers.Authorization, "Bearer proxy-internal");
});

test("request: gives up after maxAttempts on 5xx and returns the last failure", async () => {
  let n = 0;
  const fetchImpl = async () => (n++, fakeResponse(503, { error: { code: "unavailable", message: "x" } }));
  const res = await mc.request("GET", "/payouts", { fetchImpl, sleep: async () => {}, policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 } });
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.equal(res.attempts, 3);
  assert.equal(n, 3);
});

test("request: 4xx is not retried; JSON body sent with Content-Type; proxy hint surfaces; network errors throw code 3", async () => {
  let n = 0;
  const fetchImpl = async (url, init) => {
    n++;
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body), { external_ids: ["a"] });
    return fakeResponse(407, "not json", { "X-MarvinOS-Proxy-Hint": "missing_secret" });
  };
  const res = await mc.request("POST", "/items/withdraw", { body: { external_ids: ["a"] }, fetchImpl, sleep: async () => {} });
  assert.equal(n, 1);
  assert.equal(res.status, 407);
  assert.equal(res.proxyHint, "missing_secret");
  assert.deepEqual(res.body, { raw: "not json" });
  await assert.rejects(
    mc.request("GET", "/health", {
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    }),
    (e) => e.code === 3 && /ECONNRESET/.test(e.message)
  );
});

test("classifyFailure: 401/407 → 4, 429/5xx → 6, 403/404/409 → 1 with guidance", () => {
  assert.equal(mc.classifyFailure({ status: 407 }).code, 4);
  assert.equal(mc.classifyFailure({ status: 401 }).code, 4);
  assert.equal(mc.classifyFailure({ status: 429 }).code, 6);
  assert.equal(mc.classifyFailure({ status: 502 }).code, 6);
  const f = mc.classifyFailure({ status: 403, body: { error: { code: "forbidden" } } });
  assert.equal(f.code, 1);
  assert.match(f.note, /scope/);
  assert.equal(mc.classifyFailure({ status: 404 }).code, 1);
  assert.match(mc.classifyFailure({ status: 409, body: { error: { code: "code_taken" } } }).note, /code_taken/);
  assert.equal(mc.classifyFailure({ status: 400 }).code, 1);
});

// ---------------------------------------------------------------------------
// CLI end-to-end (offline: --help, --dry-run, usage errors, refused writes)
// ---------------------------------------------------------------------------

test("cli: --help exits 0 and documents every command", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  for (const s of ["health", "items list", "items get", "items send", "items withdraw", "locations list", "locations put", "brands list", "brands put", "fulfillments list", "fulfillments shipped", "payouts list", "payouts get", "--allow-write", "--dry-run"]) {
    assert.ok(r.stdout.includes(s), `help mentions ${s}`);
  }
});

test("cli: writes are refused without --allow-write (exit 5); --dry-run previews without sending", () => {
  const refused = run(["brands", "put", "acme", "--name", "Acme"]);
  assert.equal(refused.status, 5);
  assert.match(refused.stderr, /--allow-write/);
  const dry = run(["fulfillments", "shipped", "2f6b1c3e-0000-4000-8000-000000000001", "--carrier", "UPS", "--tracking", "1Z1", "--label-cents", "850", "--dry-run", "--compact"]);
  assert.equal(dry.status, 0, dry.stderr);
  const out = JSON.parse(dry.stdout);
  assert.equal(out.dryRun, true);
  assert.equal(out.method, "POST");
  assert.equal(out.url, "https://api.manyco.ai/v1/fulfillments/2f6b1c3e-0000-4000-8000-000000000001/shipped");
  assert.equal(out.headers.Authorization, "Bearer proxy-internal");
  assert.deepEqual(out.body, { carrier: "UPS", tracking: "1Z1", label_cents: 850 });
});

test("cli: items send validates the file before any call; withdraw dry-run builds the body", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manyco-"));
  const good = path.join(dir, "good.json");
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(good, JSON.stringify({ items: [VALID_ITEM] }));
  fs.writeFileSync(bad, JSON.stringify([{ ...VALID_ITEM, grade: "Z" }]));
  const r1 = run(["items", "send", good, "--dry-run", "--compact"]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.deepEqual(JSON.parse(r1.stdout).body, { items: [VALID_ITEM] });
  const r2 = run(["items", "send", bad, "--allow-write"]);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /grade must be A, B or C/);
  const r3 = run(["items", "withdraw", "NW-1", "NW-2", "--reason", "brand sold it", "--dry-run", "--compact"]);
  assert.equal(r3.status, 0, r3.stderr);
  assert.deepEqual(JSON.parse(r3.stdout).body, { external_ids: ["NW-1", "NW-2"], reason: "brand sold it" });
  const r4 = run(["items", "send", "-", "--dry-run", "--compact"], { input: JSON.stringify(VALID_ITEM) });
  assert.equal(r4.status, 0, r4.stderr);
  assert.equal(JSON.parse(r4.stdout).body.items.length, 1);
});

test("cli: usage errors exit 2 with a helpful message", () => {
  assert.equal(run(["nope"]).status, 2);
  assert.equal(run(["items", "nope"]).status, 2);
  const r = run(["items", "list", "--limit", "9999"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--limit must be 1-500/);
  const s = run(["fulfillments", "list", "--status", "lost"]);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /requested, shipped, cancelled/);
  const c = run(["locations", "put", "Bad Code", "--name", "x", "--dry-run"]);
  assert.equal(c.status, 2);
  assert.match(c.stderr, /location code/);
  const u = run(["fulfillments", "shipped", "not-a-uuid", "--carrier", "UPS", "--tracking", "1", "--dry-run"]);
  assert.equal(u.status, 2);
  assert.match(u.stderr, /not a uuid/);
});
