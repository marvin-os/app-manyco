#!/usr/bin/env node
"use strict";

/**
 * validate.js — standalone consistency checks for this app bundle.
 *
 * Mirrors the parts of the core repo's validators (app-manifest-schema.js,
 * connection-requirements-lint.js, connection-recipe-schema.js,
 * check-recipes.js) that can be expressed without the core checkout, plus
 * cross-file invariants specific to a single-skill API-key app:
 *
 *   - every JSON manifest parses;
 *   - app-manifest.json required fields / enums (schemaVersion 2, slug, name,
 *     description, category, kind, auth modes, ownerOrg);
 *   - app.skills[] names ↔ skills/<name>/ directories ↔ skill manifest name;
 *   - routes[].auth.secretName ⊆ setup.secrets[].name (apiKey routes);
 *   - routes[].baseUrl hosts ⊆ requires.apis;
 *   - requiredConnections providerKey ↔ connections/<providerKey>/ recipe;
 *   - recipe method authType satisfies the requirement's authentication type;
 *   - recipe scopes == setup.oauth scopes (oauth2) / recipe fields ⊇ requirement fields (api_key);
 *   - app.authenticationMethods[] API_KEY secretName ⊆ setup.secrets[].name;
 *   - app.dataSources[] (engine "declared") ↔ sources/<source>/marvinos-source.json
 *     (source-declaration-schema.js invariants: identity = app slug, https
 *     baseUrl, auth references resolve to recipe fields, closed resource
 *     vocabulary, one-level parent fan-out using {parent.<field>}, parent-keyed
 *     children: `parentKey` + a composite primaryKey that includes it);
 *   - SKILL.md frontmatter `name` matches the skill directory;
 *   - `node skills/<skill>/<cli>.js --help` exits 0.
 *
 * Dependency-free; exits 1 on the first failure list.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const errors = [];
const checks = [];

function ok(msg) {
  checks.push(msg);
}
function err(msg) {
  errors.push(msg);
}

function readJson(rel) {
  const abs = path.join(ROOT, rel);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (e) {
    err(`${rel}: cannot read (${e.message})`);
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    ok(`${rel}: valid JSON`);
    return parsed;
  } catch (e) {
    err(`${rel}: invalid JSON (${e.message})`);
    return null;
  }
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_CATEGORIES = new Set(["INTEGRATION", "ANALYTICS", "AUTOMATION", "CUSTOM"]);
const VALID_KINDS = new Set(["integration", "model_provider", "channel"]);
const VALID_AUTH_MODES = new Set(["shared", "per_user", "optional_per_user"]);
const RECIPE_AUTH_FOR_REQUIREMENT = {
  oauth2: ["oauth2", "mcp_oauth"],
  api_key: ["api_key", "basic"],
  basic: ["basic", "api_key"],
};

// ---------------------------------------------------------------------------
// app-manifest.json
// ---------------------------------------------------------------------------
const app = readJson("app-manifest.json");
if (app) {
  if (app.schemaVersion !== 2) err(`app-manifest.json: schemaVersion must be 2 (got ${app.schemaVersion})`);
  for (const f of ["slug", "name", "description"]) {
    if (!app[f] || typeof app[f] !== "string") err(`app-manifest.json: missing/invalid "${f}"`);
  }
  if (app.slug && !SLUG_RE.test(app.slug)) err(`app-manifest.json: slug "${app.slug}" is not kebab-case`);
  if (app.category !== undefined && !VALID_CATEGORIES.has(app.category)) err(`app-manifest.json: invalid category ${app.category}`);
  if (app.kind !== undefined && !VALID_KINDS.has(app.kind)) err(`app-manifest.json: invalid kind ${app.kind}`);
  if (app.defaultAuthMode && !VALID_AUTH_MODES.has(app.defaultAuthMode)) err(`app-manifest.json: invalid defaultAuthMode`);
  if (app.allowedAuthModes !== undefined) {
    if (!Array.isArray(app.allowedAuthModes)) err("app-manifest.json: allowedAuthModes must be an array");
    else {
      for (const m of app.allowedAuthModes) if (!VALID_AUTH_MODES.has(m)) err(`app-manifest.json: invalid auth mode ${m}`);
      if (app.defaultAuthMode && !app.allowedAuthModes.includes(app.defaultAuthMode)) {
        err(`app-manifest.json: defaultAuthMode ${app.defaultAuthMode} not in allowedAuthModes`);
      }
    }
  }
  const org = app.ownerOrg;
  if (!org || typeof org !== "object") err("app-manifest.json: missing ownerOrg object");
  else {
    for (const f of ["slug", "name"]) if (!org[f] || typeof org[f] !== "string") err(`app-manifest.json: ownerOrg missing "${f}"`);
    if (org.slug && !SLUG_RE.test(org.slug)) err(`app-manifest.json: ownerOrg.slug not kebab-case`);
  }
  if (!Array.isArray(app.skills) || app.skills.length === 0) err("app-manifest.json: skills[] must be a non-empty array");
  for (const s of app.skills || []) {
    if (!s || typeof s.name !== "string") err("app-manifest.json: skill entry missing name");
    if (s.enabledByDefault !== undefined && typeof s.enabledByDefault !== "boolean") err(`app-manifest.json: skill ${s.name}: enabledByDefault must be boolean`);
    if (s.tags !== undefined && (!Array.isArray(s.tags) || s.tags.some((t) => typeof t !== "string" || !t))) err(`app-manifest.json: skill ${s.name}: tags must be non-empty strings`);
  }
  if (app.modelProviders && app.modelProviders.length && app.kind !== "model_provider") err("app-manifest.json: modelProviders[] only allowed for kind=model_provider");
  if (app.workflows && app.workflows.length) err("app-manifest.json: inline workflows[] is retired");
  for (const am of app.authenticationMethods || []) {
    if (!am || !["OAuth", "API_KEY"].includes(am.type)) err(`app-manifest.json: authenticationMethods entry has invalid type ${am && am.type}`);
    if (am && am.type === "OAuth" && !am.provider) err("app-manifest.json: OAuth authenticationMethod needs a provider");
  }
  // The pilot's spec: the published app must be active & published.
  if (app.isPublished !== true) err("app-manifest.json: isPublished must be true");
  if (app.isActive !== true) err("app-manifest.json: isActive must be true");
  ok("app-manifest.json: required fields + enums");
}

// ---------------------------------------------------------------------------
// skills
// ---------------------------------------------------------------------------
const skillsDir = path.join(ROOT, "skills");
const skillDirs = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).filter((d) => fs.statSync(path.join(skillsDir, d)).isDirectory()) : [];
const declared = new Set((app && app.skills ? app.skills : []).map((s) => s.name));
for (const d of skillDirs) if (!declared.has(d)) err(`skills/${d}/ exists but is not listed in app-manifest.json skills[]`);
for (const name of declared) if (!skillDirs.includes(name)) err(`app-manifest.json lists skill "${name}" but skills/${name}/ does not exist`);
if (skillDirs.length && [...declared].every((n) => skillDirs.includes(n))) ok("app.skills[] ↔ skills/ directories");

const requirements = []; // { providerKey, requirementSlug, type, scopes, fields }
const allSecretFields = new Set(); // connectionField names referenced by routes
const appSecretNames = new Set(); // setup.secrets[].name across skills
for (const skill of skillDirs) {
  const rel = `skills/${skill}/marvinos-manifest.json`;
  const sm = readJson(rel);
  if (!sm) continue;
  if (sm.name !== skill) err(`${rel}: name "${sm.name}" ≠ directory "${skill}"`);
  else ok(`${rel}: name matches directory`);
  for (const f of ["version", "description", "publishedAt"]) if (!sm[f] || typeof sm[f] !== "string") err(`${rel}: missing "${f}"`);
  if (!sm.author || !sm.author.type || !sm.author.id || !sm.author.name) err(`${rel}: author {type,id,name} required`);
  if (!sm.requires || !Array.isArray(sm.requires.apis)) err(`${rel}: requires.apis[] required`);
  if (!sm.setup || !Array.isArray(sm.setup.secrets)) err(`${rel}: setup.secrets[] required`);

  const apis = new Set((sm.requires && sm.requires.apis) || []);
  const oauthNames = new Set();
  const oauthScopes = {};
  for (const o of (sm.setup && sm.setup.oauth) || []) {
    if (!o.name || !SLUG_RE.test(o.name)) err(`${rel}: setup.oauth entry has invalid name "${o.name}"`);
    if (!o.provider) err(`${rel}: setup.oauth ${o.name}: missing provider`);
    if (!Array.isArray(o.scopes) || !o.scopes.length) err(`${rel}: setup.oauth ${o.name}: scopes[] required`);
    if (!o.clientResolution || typeof o.clientResolution.marvinosDefault !== "boolean") err(`${rel}: setup.oauth ${o.name}: clientResolution.marvinosDefault required`);
    if (o.credentialSetupGuide) {
      const g = o.credentialSetupGuide;
      if (g.url !== undefined && typeof g.url !== "string") err(`${rel}: setup.oauth ${o.name}: credentialSetupGuide.url must be a string`);
      if (!Array.isArray(g.steps) || !g.steps.every((s) => typeof s === "string" && s)) err(`${rel}: setup.oauth ${o.name}: credentialSetupGuide.steps must be strings`);
    }
    if (o.openclawDummyValue !== "proxy-internal") err(`${rel}: setup.oauth ${o.name}: openclawDummyValue should be "proxy-internal"`);
    oauthNames.add(o.name);
    oauthScopes[o.name] = o.scopes || [];
  }
  const secretNames = new Set();
  for (const sec of (sm.setup && sm.setup.secrets) || []) {
    if (!sec.name || !SLUG_RE.test(sec.name)) err(`${rel}: setup.secrets entry has invalid name "${sec.name}"`);
    if (!sec.description) err(`${rel}: setup.secrets ${sec.name}: description required`);
    if (typeof sec.required !== "boolean") err(`${rel}: setup.secrets ${sec.name}: required must be boolean`);
    if (sec.openclawDummyValue !== "proxy-internal") err(`${rel}: setup.secrets ${sec.name}: openclawDummyValue should be "proxy-internal"`);
    secretNames.add(sec.name);
    appSecretNames.add(sec.name);
  }

  for (const r of sm.routes || []) {
    const label = `${rel}: route "${r.group}"`;
    if (!r.group || !r.baseUrl || !r.auth || !Array.isArray(r.endpoints) || !r.endpoints.length) err(`${label}: group, baseUrl, auth, endpoints[] required`);
    let host;
    try {
      host = new URL(r.baseUrl).host;
    } catch {
      err(`${label}: baseUrl "${r.baseUrl}" is not a URL`);
    }
    if (host && !apis.has(host)) err(`${label}: baseUrl host "${host}" is not in requires.apis`);
    if (r.auth) {
      if (r.auth.type === "oauth") {
        if (!oauthNames.has(r.auth.oauthName)) err(`${label}: auth.oauthName "${r.auth.oauthName}" not declared in setup.oauth`);
      } else if (r.auth.type === "apiKey" || r.auth.type === "bearer" || r.auth.type === "api_key" || r.auth.type === "secret") {
        if (!secretNames.has(r.auth.secretName)) err(`${label}: auth.secretName "${r.auth.secretName}" not declared in setup.secrets`);
        if (r.auth.type === "apiKey" && !r.auth.in && !r.auth.headerName) err(`${label}: apiKey auth needs headerName (or in: "query" + paramName)`);
        if (r.auth.connectionField) allSecretFields.add(r.auth.connectionField);
      } else {
        err(`${label}: unknown auth.type "${r.auth.type}"`);
      }
    }
    for (const e of r.endpoints || []) {
      if (!e.method || !e.path || !e.description) err(`${label}: endpoint ${e.method} ${e.path} needs method, path, description`);
      if (e.path && !e.path.startsWith("/")) err(`${label}: endpoint path "${e.path}" must start with /`);
      if (["POST", "PUT", "PATCH", "DELETE"].includes(e.method) && !/^(WRITE|.*WRITE when)/.test(e.description || "")) {
        err(`${label}: mutating endpoint ${e.method} ${e.path} must be labelled "WRITE" in its description`);
      }
    }
  }
  if ((sm.routes || []).length) ok(`${rel}: routes[] hosts ⊆ requires.apis, auth ⊆ setup.*, WRITE labels`);

  for (const rc of sm.requiredConnections || []) {
    if (rc.requirementKey) continue; // reference entry
    const label = `${rel}: requiredConnections "${rc.requirementSlug}"`;
    if (!rc.requirementSlug || !SLUG_RE.test(rc.requirementSlug)) err(`${label}: requirementSlug missing/not kebab-case`);
    if (!rc.displayName) err(`${label}: displayName required`);
    if (!["oauth2", "api_key", "basic", "bot_token", "private_key", "webhook_secret", "none"].includes(rc.connectionAuthenticationType)) err(`${label}: invalid connectionAuthenticationType`);
    if (!rc.fieldShape || !Array.isArray(rc.fieldShape.fields)) err(`${label}: fieldShape.fields[] required`);
    for (const f of (rc.fieldShape && rc.fieldShape.fields) || []) {
      if (typeof f.sensitive !== "boolean" || typeof f.required !== "boolean" || !f.name || !f.label) err(`${label}: field ${f.name} needs name, label, sensitive:boolean, required:boolean`);
    }
    if (rc.required !== undefined && typeof rc.required !== "boolean") err(`${label}: required must be boolean`);
    const providerKey = rc.providerKey || (app && app.slug);
    if (!SLUG_RE.test(providerKey || "")) err(`${label}: providerKey not kebab-case`);
    if (rc.connectionAuthenticationType === "oauth2") {
      // Expect an oauth block whose name equals the providerKey (GA / google-cloud convention).
      if (!oauthNames.has(providerKey)) err(`${label}: no setup.oauth entry named "${providerKey}" backs this oauth2 requirement`);
    }
    if (rc.connectionAuthenticationType === "api_key") {
      const fieldNames = ((rc.fieldShape && rc.fieldShape.fields) || []).map((f) => f.name);
      for (const cf of allSecretFields) if (!fieldNames.includes(cf)) err(`${label}: routes reference connectionField "${cf}" but fieldShape.fields has no such field`);
      if (!secretNames.size) err(`${label}: api_key requirement but setup.secrets[] is empty`);
    }
    requirements.push({ providerKey, requirementSlug: rc.requirementSlug, type: rc.connectionAuthenticationType, scopes: oauthScopes[providerKey] || [], fields: ((rc.fieldShape && rc.fieldShape.fields) || []).map((f) => f.name), source: rel });
  }

  // SKILL.md frontmatter
  const skillMd = path.join(ROOT, "skills", skill, "SKILL.md");
  if (!fs.existsSync(skillMd)) err(`skills/${skill}/SKILL.md missing`);
  else {
    const text = fs.readFileSync(skillMd, "utf8");
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
    if (!fm) err(`skills/${skill}/SKILL.md: missing YAML frontmatter`);
    else {
      const nameLine = /^name:\s*(.+)$/m.exec(fm[1]);
      const fmName = nameLine ? nameLine[1].trim().replace(/^["']|["']$/g, "") : null;
      if (fmName !== skill) err(`skills/${skill}/SKILL.md: frontmatter name "${fmName}" ≠ "${skill}"`);
      else ok(`skills/${skill}/SKILL.md: frontmatter name matches`);
      if (!/^description:\s*\S/m.test(fm[1])) err(`skills/${skill}/SKILL.md: frontmatter description missing`);
      const bins = (sm.requires && sm.requires.bins) || [];
      for (const b of bins) if (!fm[1].includes(`"${b}"`)) err(`skills/${skill}/SKILL.md: metadata.openclaw.requires.bins should list "${b}"`);
    }
    if (!/proxy-internal/.test(text)) err(`skills/${skill}/SKILL.md: missing the mbx-proxy preamble (proxy-internal sentinel)`);
  }

  // CLI smoke test
  const cli = fs.readdirSync(path.join(ROOT, "skills", skill)).filter((f) => f.endsWith(".js"));
  for (const f of cli) {
    const res = spawnSync(process.execPath, [path.join(ROOT, "skills", skill, f), "--help"], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    if (res.status !== 0 || !/Usage:/.test(res.stdout)) err(`skills/${skill}/${f} --help failed (exit ${res.status}): ${res.stderr}`);
    else ok(`node skills/${skill}/${f} --help exits 0`);
  }
}

// ---------------------------------------------------------------------------
// connections/<providerKey>/marvinos-connection.json
// ---------------------------------------------------------------------------
const connDir = path.join(ROOT, "connections");
const recipeKeys = fs.existsSync(connDir) ? fs.readdirSync(connDir).filter((d) => fs.statSync(path.join(connDir, d)).isDirectory()) : [];
const recipes = {};
for (const key of recipeKeys) {
  const rel = `connections/${key}/marvinos-connection.json`;
  const rc = readJson(rel);
  if (!rc) continue;
  if (rc.schemaVersion !== 1) err(`${rel}: schemaVersion must be 1`);
  if (rc.providerKey !== key) err(`${rel}: providerKey "${rc.providerKey}" ≠ directory "${key}"`);
  for (const f of ["displayName", "methods", "sharing", "agentGuidance"]) if (rc[f] === undefined) err(`${rel}: missing "${f}"`);
  const allowedTop = new Set(["schemaVersion", "handEdited", "providerKey", "displayName", "docsUrl", "methods", "sharing", "agentGuidance"]);
  for (const k of Object.keys(rc)) if (!allowedTop.has(k)) err(`${rel}: unknown top-level key "${k}"`);
  if (rc.sharing) {
    if (!["organization", "user"].includes(rc.sharing.default)) err(`${rel}: sharing.default invalid`);
    if (!Array.isArray(rc.sharing.allowed) || !rc.sharing.allowed.includes(rc.sharing.default)) err(`${rel}: sharing.allowed must include sharing.default`);
  }
  for (const m of rc.methods || []) {
    const label = `${rel}: method "${m.id}"`;
    if (!m.id || !SLUG_RE.test(m.id)) err(`${label}: id missing/not kebab-case`);
    if (!["oauth2", "api_key", "basic", "mcp_oauth"].includes(m.authType)) err(`${label}: invalid authType`);
    if (!["member", "admin"].includes(m.audience)) err(`${label}: audience must be member|admin`);
    if (!m.label) err(`${label}: label required`);
    const hasSteps = Array.isArray(m.steps) && m.steps.length > 0;
    const hasWhere = Array.isArray(m.fields) && m.fields.some((f) => f.where);
    if (!hasSteps && !hasWhere) err(`${label}: needs steps[] or a fields[].where`);
    if (m.reconnect && !["oauth", "api_key", "none"].includes(m.reconnect)) err(`${label}: invalid reconnect`);
    if (m.authType === "oauth2" && m.reconnect && !["oauth", "none"].includes(m.reconnect)) err(`${label}: oauth2 reconnect must be oauth|none`);
    if (m.test && (!m.test.method || !m.test.path || !m.test.path.startsWith("/"))) err(`${label}: test needs method + absolute path`);
  }
  recipes[key] = rc;
  ok(`${rel}: shape`);
}

// recipe coverage (check-recipes.js semantics for a published app)
for (const r of requirements) {
  const rc = recipes[r.providerKey];
  if (!rc) {
    err(`${r.source}: requirement "${r.requirementSlug}" for provider "${r.providerKey}" has no recipe — add connections/${r.providerKey}/marvinos-connection.json`);
    continue;
  }
  const candidates = RECIPE_AUTH_FOR_REQUIREMENT[r.type] || [];
  const method = (rc.methods || []).find((m) => candidates.includes(m.authType));
  if (!method) err(`connections/${r.providerKey}/marvinos-connection.json: no method satisfies requirement "${r.requirementSlug}" (${r.type})`);
  else {
    ok(`recipe ${r.providerKey}: method "${method.id}" satisfies requirement "${r.requirementSlug}"`);
    if (r.type === "api_key") {
      const recipeFields = (method.fields || []).map((f) => f.name);
      const missing = r.fields.filter((f) => !recipeFields.includes(f));
      if (missing.length) err(`connections/${r.providerKey}: method "${method.id}" lacks field(s) ${missing.join(", ")} required by "${r.requirementSlug}"`);
      else ok(`recipe ${r.providerKey}: fields cover requirement "${r.requirementSlug}"`);
      for (const f of method.fields || []) {
        if (typeof f.sensitive !== "boolean" || typeof f.required !== "boolean" || !f.name || !f.label) err(`connections/${r.providerKey}: field ${f.name} needs name, label, sensitive:boolean, required:boolean`);
      }
    }
    if (r.type === "oauth2") {
      const a = [...(method.scopes || [])].sort().join(" ");
      const b = [...r.scopes].sort().join(" ");
      if (a !== b) err(`connections/${r.providerKey}: method "${method.id}" scopes ≠ setup.oauth scopes\n  recipe: ${a}\n  skill:  ${b}`);
      else ok(`recipe ${r.providerKey}: scopes match setup.oauth`);
    }
  }
}
for (const key of recipeKeys) {
  if (!requirements.some((r) => r.providerKey === key)) err(`connections/${key}: orphan recipe — no skill declares a requirement for provider "${key}"`);
}

// app.authenticationMethods[] API_KEY secretName must be a declared secret
for (const am of (app && app.authenticationMethods) || []) {
  if (am && am.type === "API_KEY") {
    if (!am.secretName) err("app-manifest.json: API_KEY authenticationMethod needs secretName");
    else if (!appSecretNames.has(am.secretName)) err(`app-manifest.json: authenticationMethods secretName "${am.secretName}" is not declared in any skill's setup.secrets`);
    else ok(`app-manifest.json: authenticationMethods secretName "${am.secretName}" ↔ setup.secrets`);
  }
}

// ---------------------------------------------------------------------------
// sources/<source>/marvinos-source.json (declared data sources)
// ---------------------------------------------------------------------------
const REFERENCE_RE = /^(fields|config)\.([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const RESOURCE_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const POINTER_RE = /^(\/[^/]*)*$/;
const AUTH_SHAPES = { basic: ["username", "password"], bearer: ["token"], header: ["name", "value"], query: ["name", "value"] };
const PAGINATION_REQUIRED = { page: ["pageParam", "sizeParam", "size"], offset: ["offsetParam", "limitParam", "size"], cursor: ["cursorParam", "cursorAt"], link: [] };
const RESOURCE_KEYS = new Set(["name", "path", "primaryKey", "method", "body", "query", "recordsAt", "pagination", "incremental", "parent", "parentKey", "shape"]);
const METHODS = ["GET", "POST"];
const SHAPES = ["array", "object"];
// A composite primaryKey (fan-out child whose rows have no id of their own) lists 2–8 distinct field names.
const MIN_KEY_FIELDS = 2;
const MAX_KEY_FIELDS = 8;
const isFieldName = (v) => typeof v === "string" && v.length > 0;

function recipeFields(rc) {
  const out = new Map();
  for (const m of (rc && rc.methods) || []) for (const f of m.fields || []) if (f && f.name) out.set(f.name, f.sensitive === true || out.get(f.name) === true);
  return out;
}

const sourcesDir = path.join(ROOT, "sources");
const sourceDirs = fs.existsSync(sourcesDir) ? fs.readdirSync(sourcesDir).filter((d) => fs.statSync(path.join(sourcesDir, d)).isDirectory()) : [];
const dataSources = (app && Array.isArray(app.dataSources) ? app.dataSources : []);
for (const ds of dataSources) {
  const label = `app-manifest.json: dataSources "${ds && ds.source}"`;
  if (!ds || typeof ds.source !== "string" || typeof ds.connectionProviderKey !== "string") { err(`${label}: source + connectionProviderKey required`); continue; }
  if (ds.engine !== undefined && ds.engine !== "declared" && ds.engine !== "native") err(`${label}: engine must be "declared" or "native"`);
  const declared = ds.engine === "declared";
  const rel = `sources/${ds.source}/marvinos-source.json`;
  const exists = fs.existsSync(path.join(ROOT, rel));
  if (declared && !exists) { err(`${label}: engine "declared" but ${rel} is missing`); continue; }
  if (!declared && exists) err(`${label}: ${rel} exists but the entry does not set engine "declared"`);
  if (!declared) continue;
  const d = readJson(rel);
  if (!d) continue;
  const allowedTop = new Set(["version", "source", "connectionProviderKey", "hosts", "baseUrl", "auth", "responseStatus", "defaults", "limits", "resources"]);
  for (const k of Object.keys(d)) if (!allowedTop.has(k)) err(`${rel}: unknown top-level key "${k}"`);
  if (d.version !== 1) err(`${rel}: version must be 1`);
  if (d.source !== app.slug) err(`${rel}: source "${d.source}" must equal the app slug "${app.slug}"`);
  if (d.connectionProviderKey !== app.slug) err(`${rel}: connectionProviderKey "${d.connectionProviderKey}" must equal the app slug "${app.slug}"`);
  if (d.source !== ds.source || d.connectionProviderKey !== ds.connectionProviderKey) err(`${rel}: source/connectionProviderKey differ from the app-manifest dataSources entry`);
  const rc = recipes[d.connectionProviderKey];
  if (!rc) err(`${rel}: no recipe at connections/${d.connectionProviderKey}/marvinos-connection.json`);
  const fields = recipeFields(rc);
  if (typeof d.baseUrl !== "string" || !d.baseUrl.startsWith("https://")) err(`${rel}: baseUrl must start with https://`);
  else {
    for (const m of d.baseUrl.matchAll(/\{([^{}]*)\}/g)) {
      const ref = REFERENCE_RE.exec(m[1]);
      if (!ref || !fields.has(ref[2])) err(`${rel}: baseUrl placeholder {${m[1]}} does not name a recipe field`);
      else if (fields.get(ref[2])) err(`${rel}: baseUrl placeholder {${m[1]}} names a sensitive field`);
    }
  }
  const shape = d.auth && AUTH_SHAPES[d.auth.scheme];
  if (!shape) err(`${rel}: auth.scheme must be one of ${Object.keys(AUTH_SHAPES).join(", ")}`);
  else {
    for (const k of Object.keys(d.auth)) if (k !== "scheme" && !shape.includes(k)) err(`${rel}: auth.${k}: unknown key`);
    for (const k of shape) {
      if (d.auth[k] === undefined) { err(`${rel}: auth.${k} required for scheme "${d.auth.scheme}"`); continue; }
      if (k === "name") continue;
      const ref = REFERENCE_RE.exec(String(d.auth[k]));
      if (!ref) err(`${rel}: auth.${k} must be fields.<name> or config.<name>`);
      else if (!fields.has(ref[2])) err(`${rel}: auth.${k} references "${ref[2]}", not a field of the ${d.connectionProviderKey} recipe`);
      else if (ref[1] === "config" && fields.get(ref[2])) err(`${rel}: auth.${k} config.${ref[2]} names a sensitive field`);
    }
  }
  const defaultsPagination = d.defaults && d.defaults.pagination;
  if (!Array.isArray(d.resources) || !d.resources.length) err(`${rel}: resources[] must be non-empty`);
  const byName = new Map();
  for (const r of d.resources || []) if (r && typeof r.name === "string") byName.set(r.name, r);
  const seen = new Set();
  for (const r of d.resources || []) {
    const rl = `${rel}: resource "${r && r.name}"`;
    if (!r || typeof r !== "object") { err(`${rel}: resource entries must be objects`); continue; }
    for (const k of Object.keys(r)) if (!RESOURCE_KEYS.has(k)) err(`${rl}: unknown key "${k}"`);
    if (typeof r.name !== "string" || !RESOURCE_NAME_RE.test(r.name)) err(`${rl}: name must match ${RESOURCE_NAME_RE}`);
    else if (seen.has(r.name)) err(`${rl}: duplicate resource name`);
    seen.add(r.name);
    const hasParent = r.parent !== undefined;
    const compositeKey = Array.isArray(r.primaryKey);
    if (compositeKey) {
      if (!hasParent) err(`${rl}: a composite primaryKey is only allowed on a resource with a parent`);
      const pk = r.primaryKey;
      if (pk.length < MIN_KEY_FIELDS || pk.length > MAX_KEY_FIELDS || !pk.every(isFieldName) || new Set(pk).size !== pk.length) {
        err(`${rl}: a composite primaryKey lists ${MIN_KEY_FIELDS} to ${MAX_KEY_FIELDS} distinct top-level field names`);
      }
    } else if (!isFieldName(r.primaryKey)) err(`${rl}: primaryKey required`);
    const shape = r.shape === undefined ? "array" : r.shape;
    if (!SHAPES.includes(shape)) err(`${rl}: shape must be one of ${SHAPES.join(", ")}`);
    if (r.parentKey !== undefined) {
      if (!isFieldName(r.parentKey)) err(`${rl}: parentKey must be a top-level field name`);
      if (!hasParent) err(`${rl}: parentKey is only allowed on a resource with a parent`);
      if (compositeKey && isFieldName(r.parentKey) && !r.primaryKey.includes(r.parentKey)) err(`${rl}: a composite primaryKey must include the parentKey "${r.parentKey}"`);
    }
    if (shape === "object") {
      if (r.parentKey === undefined) err(`${rl}: shape "object" needs a parentKey`);
      else if (r.primaryKey !== r.parentKey) err(`${rl}: primaryKey must equal the parentKey "${r.parentKey}" when shape is "object"`);
      if (r.pagination !== undefined) err(`${rl}: pagination is not allowed when shape is "object"`);
    }
    if (r.method !== undefined && !METHODS.includes(r.method)) err(`${rl}: method must be one of ${METHODS.join(", ")}`);
    const effectiveMethod = r.method || (d.defaults && METHODS.includes(d.defaults.method) ? d.defaults.method : "GET");
    if (r.body !== undefined) {
      if (effectiveMethod !== "POST") err(`${rl}: body is only allowed with method "POST"`);
      if (!r.body || typeof r.body !== "object" || Array.isArray(r.body)) err(`${rl}: body must be a JSON object`);
    }
    if (r.recordsAt !== undefined && (typeof r.recordsAt !== "string" || !POINTER_RE.test(r.recordsAt))) err(`${rl}: recordsAt must be a JSON pointer`);
    const pagination = r.pagination && defaultsPagination && r.pagination.style === defaultsPagination.style ? { ...defaultsPagination, ...r.pagination } : r.pagination || defaultsPagination;
    if (shape === "object") { /* one record per parent, read in one request */ }
    else if (!pagination || !PAGINATION_REQUIRED[pagination.style]) err(`${rl}: needs a pagination style (here or in defaults)`);
    else for (const k of PAGINATION_REQUIRED[pagination.style]) if (pagination[k] === undefined) err(`${rl}: pagination.${k} required for style "${pagination.style}"`);
    let parentField = null;
    if (r.parent !== undefined) {
      const target = r.parent && byName.get(r.parent.resource);
      if (!target) err(`${rl}: parent.resource "${r.parent && r.parent.resource}" is not a resource of this declaration`);
      else if (target === r) err(`${rl}: a resource cannot be its own parent`);
      else if (target.parent !== undefined) err(`${rl}: parent fan-out is one level only`);
      if (!r.parent || typeof r.parent.field !== "string" || !r.parent.field) err(`${rl}: parent.field required`);
      else parentField = r.parent.field;
      if (r.incremental !== undefined) err(`${rl}: incremental is not allowed on a resource with a parent`);
    }
    if (typeof r.path !== "string" || !r.path.startsWith("/")) err(`${rl}: path must start with /`);
    else {
      const placeholders = [...r.path.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
      for (const ph of placeholders) if (parentField === null || ph !== `parent.${parentField}`) err(`${rl}: path placeholder {${ph}} is only allowed as {parent.<field>} on a resource with a parent`);
      if (parentField !== null && !placeholders.includes(`parent.${parentField}`)) err(`${rl}: path must use {parent.${parentField}}`);
      if (/[?#\s]/.test(r.path.replace(/\{[^{}]*\}/g, ""))) err(`${rl}: path must not contain a query, fragment or whitespace`);
    }
  }
  if (!errors.some((e) => e.startsWith(rel))) ok(`${rel}: declared source shape, auth ↔ recipe fields, resources`);
}
for (const d of sourceDirs) if (!dataSources.some((ds) => ds && ds.source === d)) err(`sources/${d}/ exists but app-manifest.json dataSources[] has no entry for it`);

// slug consistency app ↔ skill ↔ connection ↔ routes (single-provider app)
if (app && app.slug) {
  const slug = app.slug;
  if (!declared.has(slug)) err(`app slug "${slug}" expected to have a skill of the same name (skills/${slug}/)`);
  if (!recipes[slug]) err(`app slug "${slug}" expected a recipe at connections/${slug}/marvinos-connection.json`);
  if (!requirements.some((r) => r.providerKey === slug)) err(`app slug "${slug}" expected a requiredConnections providerKey "${slug}"`);
  if (app.ownerOrg && app.ownerOrg.slug !== slug) err(`ownerOrg.slug "${app.ownerOrg.slug}" ≠ app slug (convention: ownerOrg.slug === app slug)`);
  if (!errors.some((e) => e.startsWith("app slug"))) ok(`slug "${slug}" consistent across app ↔ skill ↔ connection ↔ routes`);
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------
for (const c of checks) console.log(`✓ ${c}`);
if (errors.length) {
  console.error(`\n✗ ${errors.length} violation(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`\n✓ app-manyco: ${checks.length} checks passed`);
