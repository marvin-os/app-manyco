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
