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

test("fulfillments: one resource per status, each a single limit=500 read", () => {
  for (const status of ["requested", "shipped", "cancelled"]) {
    const r = byName[`fulfillments_${status}`];
    assert.ok(r, `fulfillments_${status} declared`);
    assert.equal(r.path, "/fulfillments");
    assert.equal(r.primaryKey, "id");
    assert.equal(r.recordsAt, "/fulfillments");
    assert.deepEqual(r.query, { status });
    assert.deepEqual(r.pagination, { style: "link", sizeParam: "limit", size: 500 });
  }
  assert.equal(byName.fulfillments, undefined, "no merged fulfillments table");
});

test("payout_statement_lines: fans out GET /payouts/{id} per payout and lands the statement lines", () => {
  assert.deepEqual(byName.payout_statement_lines, {
    name: "payout_statement_lines",
    path: "/payouts/{parent.id}",
    primaryKey: "item_id",
    recordsAt: "/lines",
    parent: { resource: "payouts", field: "id" },
  });
});

test("nothing else is declared: no writes, no per-item history, no incremental filters", () => {
  assert.deepEqual(Object.keys(byName).sort(), [
    "brands",
    "fulfillments_cancelled",
    "fulfillments_requested",
    "fulfillments_shipped",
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
