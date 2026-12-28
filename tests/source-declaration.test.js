"use strict";

// The declared data source (sources/manyco/marvinos-source.json) is read by
// the platform's generic DeclaredAdapter; these tests pin the read contract it
// encodes (endpoints, envelopes, keys, paging) against the ManyCo OpenAPI
// document so an edit cannot silently change what lands in the warehouse.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const app = require(path.join(ROOT, "app-manifest.json"));
const recipe = require(path.join(ROOT, "connections", "manyco", "marvinos-connection.json"));
const decl = require(path.join(ROOT, "sources", "manyco", "marvinos-source.json"));

const byName = Object.fromEntries(decl.resources.map((r) => [r.name, r]));

test("app-manifest dataSources entry uses the declared engine", () => {
  assert.deepEqual(app.dataSources, [{ source: "manyco", connectionProviderKey: "manyco", engine: "declared" }]);
});

test("declaration identity matches the app slug and the connection recipe", () => {
  assert.equal(decl.version, 1);
  assert.equal(decl.source, app.slug);
  assert.equal(decl.connectionProviderKey, recipe.providerKey);
  assert.equal(decl.baseUrl, "https://api.manyco.ai/v1");
});

test("auth: the partner API key goes out as Authorization: Bearer from the recipe's apiKey field", () => {
  assert.deepEqual(decl.auth, { scheme: "bearer", token: "fields.apiKey" });
  const field = recipe.methods[0].fields.find((f) => f.name === "apiKey");
  assert.ok(field && field.sensitive === true && field.required === true);
});

test("items: cursor walk of the change list at the documented maximum, ended by has_more", () => {
  assert.deepEqual(byName.items, {
    name: "items",
    path: "/items",
    primaryKey: "id",
    recordsAt: "/items",
    pagination: {
      style: "cursor",
      cursorParam: "cursor",
      cursorAt: "/next_cursor",
      sizeParam: "limit",
      size: 500,
      end: { hasMoreAt: "/has_more" },
    },
  });
});

test("locations, brands, payouts: unpaginated full reads keyed as the API keys them", () => {
  assert.deepEqual(decl.defaults.pagination, { style: "link" });
  for (const [name, key] of [["locations", "code"], ["brands", "external_id"], ["payouts", "id"]]) {
    const r = byName[name];
    assert.equal(r.path, `/${name}`);
    assert.equal(r.primaryKey, key);
    assert.equal(r.recordsAt, `/${name}`);
    assert.equal(r.pagination, undefined, `${name} inherits the single-response default`);
    assert.equal(r.query, undefined);
  }
});

test("fulfillments: one cursor-paged resource over every status (ManyCo API 2026-12-28), status is a column", () => {
  const r = byName.fulfillments;
  assert.ok(r, "fulfillments declared");
  assert.deepEqual(r, {
    name: "fulfillments",
    path: "/fulfillments",
    primaryKey: "id",
    recordsAt: "/fulfillments",
    pagination: {
      style: "cursor",
      cursorParam: "cursor",
      cursorAt: "/next_cursor",
      sizeParam: "limit",
      size: 500,
      end: { hasMoreAt: "/has_more" },
    },
  });
  assert.equal(r.query, undefined, "no status filter: every status lands in one table");
  for (const status of ["requested", "shipped", "cancelled"]) {
    assert.equal(byName[`fulfillments_${status}`], undefined, `no per-status fulfillments_${status} table`);
  }
});

test("payout_statement_lines: fans out GET /payouts/{id} per payout; each line carries its payout_id (parent-keyed child)", () => {
  assert.deepEqual(byName.payout_statement_lines, {
    name: "payout_statement_lines",
    path: "/payouts/{parent.id}",
    primaryKey: ["payout_id", "item_id"],
    recordsAt: "/lines",
    parent: { resource: "payouts", field: "id" },
    parentKey: "payout_id",
  });
  const r = byName.payout_statement_lines;
  assert.ok(r.primaryKey.includes(r.parentKey), "composite key includes the parentKey so lines join to payouts on payout_id");
  assert.equal(r.shape, undefined, "lines[] is a record array, not one object per parent");
});

test("payouts: the statement totals (brands, your_fees, your_shipping) ride along on every payout record — nothing extra to declare", () => {
  const r = byName.payouts;
  assert.equal(r.recordsAt, "/payouts");
  assert.equal(r.primaryKey, "id");
  assert.equal(r.parent, undefined);
  assert.equal(r.parentKey, undefined);
});

test("nothing else is declared: no writes, no per-item history, no incremental filters", () => {
  assert.deepEqual(Object.keys(byName).sort(), [
    "brands",
    "fulfillments",
    "items",
    "locations",
    "payout_statement_lines",
    "payouts",
  ]);
  for (const r of decl.resources) {
    assert.equal(r.incremental, undefined, `${r.name}: ManyCo has no updated-since filter`);
    assert.ok(!/withdraw|shipped$|\{id\}/.test(r.path), `${r.name}: read-only list/detail paths only`);
  }
  assert.ok(decl.limits.requestsPerSecond <= 10, "stays under 100 calls per 10 seconds per key");
  assert.ok(decl.limits.maxInFlight <= 4);
});
