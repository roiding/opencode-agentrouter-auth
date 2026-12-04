import assert from "node:assert/strict";
import test from "node:test";
import { readAccount, saveAccount } from "../lib/accounts.mjs";
import { buildCatalog, NPMS } from "../lib/catalog.mjs";
import { createProvider } from "../lib/provider.mjs";

const account = (extra = {}) => ({ mode: "api-key", key: "fixture-key", site: "air", siteURL: "https://ps.air-outer.com", ...extra });
const siteAccount = (extra = {}) => account({ mode: "github", session: "session=site", userId: "123", ...extra });
const json = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

test("account endpoint choice overrides provider defaults and metadata, but not a model SDK override", () => {
  for (const [endpointType, npm] of Object.entries(NPMS)) {
    const state = account({ endpointType });
    const explicit = { npm: "@ai-sdk/openai", api: "https://relay.example/prefix/v1", models: {
      fixed: { id: "fixed-model", provider: { npm: "@ai-sdk/anthropic", api: "https://custom.example/exact" } }
    } };
    const models = buildCatalog([{ id: "selected", supported_endpoint_types: ["responses"] }], {}, state, explicit);
    assert.equal(models.selected.api.npm, npm);
    assert.equal(models.selected.api.url, `https://relay.example/prefix/${endpointType === "gemini" ? "v1beta" : "v1"}`);
    assert.equal(models.fixed.api.npm, "@ai-sdk/anthropic");
    assert.equal(models.fixed.api.url, "https://custom.example/exact");
  }
});

test("auto keeps provider overrides and uses endpoint metadata rather than model-name guesses", () => {
  const rows = [
    { id: "google-native", supported_endpoint_types: ["gemini", "google", "responses", "chat-completions", "unknown"] },
    { id: "gemini-looking-name", supported_endpoint_types: ["openai"] },
    { id: "pricing-model" },
    { id: "declared-model", supported_endpoint_types: ["openai", "anthropic"] }
  ];
  const pricing = [
    { model_name: "pricing-model", supported_endpoint_types: ["google"] },
    { model_name: "declared-model", supported_endpoint_types: ["gemini"] },
    { model_name: "public-only", supported_endpoint_types: ["gemini"] }
  ];
  const models = buildCatalog(rows, {}, account(), {}, pricing);
  assert.equal(models["google-native"].api.npm, NPMS.gemini);
  assert.equal(models["google-native"].api.url, "https://ps.air-outer.com/v1beta");
  assert.deepEqual(models["google-native"].also, []);
  assert.equal(models["gemini-looking-name"].api.npm, NPMS.responses);
  assert.deepEqual(models["gemini-looking-name"].also, []);
  assert.equal(models["pricing-model"].api.npm, NPMS.gemini);
  assert.equal(models["declared-model"].api.npm, NPMS.responses);
  assert.equal(models["public-only"], undefined);
  const explicit = buildCatalog(rows, {}, account({ endpointType: "auto" }), { npm: NPMS.chat });
  assert.equal(explicit["google-native"].api.npm, NPMS.chat);
});

test("alternative endpoints are only enabled by explicit per-model choices", () => {
  const row = { id: "multi", supported_endpoint_types: ["gemini", "google", "anthropic", "responses", "openai-responses", "chat"] };
  const models = buildCatalog([row], {}, account({ endpointType: "gemini" }));
  assert.deepEqual(models.multi.also, []);
  const explicit = buildCatalog([row], {}, account(), { models: { multi: { also: [NPMS.responses] } } });
  assert.deepEqual(explicit.multi.also, [NPMS.responses]);
  const stale = buildCatalog([{ id: "multi" }], { models: { multi: { also: [NPMS.gemini] } } }, account());
  assert.deepEqual(stale.multi.also, []);
});

test("API-key metadata drives Gemini discovery, routing and auth without changing the wire body", async t => {
  for (const mode of ["api", "oauth"]) for (const source of ["site", "account", "provider"]) await t.test(`${mode}: ${source}`, async () => {
    const metadata = { site: "air", endpointType: "gemini", ...(source === "account" ? { apiBase: "https://relay.example/prefix/v1" } : {}) };
    const auth = mode === "api" ? { type: "api", key: "fixture-key", metadata } : saveAccount(account(metadata));
    const calls = [];
    const hooks = await createProvider({}, {}, { loadRegistry: async () => ({}), fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/models")) return json({ data: [{ id: "native-google", supported_endpoint_types: ["openai"] }] });
      if (url.endsWith("/api/pricing")) return json({ success: true, data: [] });
      return json({ candidates: [{ index: 0, finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] });
    } });
    const cfg = source === "provider" ? { provider: { agentrouter: { npm: NPMS.responses, api: "https://relay.example/prefix/v1beta/" } } } : {};
    await hooks.config(cfg);
    const origin = source === "site" ? "https://ps.air-outer.com" : "https://relay.example/prefix";
    const models = await hooks.provider.models({ models: {} }, { auth });
    assert.equal(calls[0].url, origin + "/v1/models");
    assert.equal(calls[0].init.headers.get("authorization"), "Bearer fixture-key");
    assert.equal(calls[0].init.headers.get("x-goog-api-key"), null);
    assert.equal(calls[1].url, "https://ps.air-outer.com/api/pricing");
    assert.equal(calls[1].init.headers.get("authorization"), null);
    assert.deepEqual(models["native-google"].api, { id: "native-google", npm: NPMS.gemini, url: origin + "/v1beta" });
    const loaded = await hooks.auth.loader(async () => auth, { models });
    assert.equal(loaded.baseURL, undefined);
    const body = '{ "contents": [{"role":"model","parts":[{"text":"keep","thoughtSignature":"opaque-signature"}]}] }';
    for (const action of ["generateContent", "streamGenerateContent"]) {
      await loaded.fetch(`https://agentrouter.org/v1/models/native-google:${action}?alt=sse`, { method: "POST", body,
        headers: { authorization: "Bearer old", "x-api-key": "old", "x-goog-api-key": "old", cookie: "session=private", "new-api-user": "123", "user-agent": "claude-cli/2.2.0 (external, cli)" } });
      const sent = calls.at(-1);
      assert.equal(sent.url, `${origin}/v1beta/models/native-google:${action}?alt=sse`);
      assert.equal(sent.init.headers.get("x-goog-api-key"), "fixture-key");
      assert.equal(sent.init.headers.get("user-agent"), "claude-cli/2.2.0 (external, cli)");
      assert.equal(sent.init.headers.get("originator"), null);
      for (const name of ["authorization", "x-api-key", "cookie", "new-api-user"]) assert.equal(sent.init.headers.get(name), null);
      assert.equal(sent.init.body, body);
    }
    await loaded.fetch(`${origin}/v1beta/responses`, { method: "POST", body: '{"model":"native-google","input":"alternate endpoint"}' });
    assert.equal(calls.at(-1).url, origin + "/v1/responses");
    assert.equal(calls.at(-1).init.headers.get("authorization"), "Bearer fixture-key");
    assert.equal(calls.at(-1).init.headers.get("x-goog-api-key"), null);
    assert.equal(readAccount(auth).endpointType, "gemini");
  });
});

test("only direct model probes without a caller or user-agent use compatibility headers", async () => {
  const calls = [];
  let pass;
  const hooks = await createProvider({ magpie: { option: () => pass } }, {}, {
    fetchImpl: async (url, init) => { calls.push(init.headers); return json({ ok: true }); }
  });
  const loaded = await hooks.auth.loader(async () => saveAccount(account()), {});
  const url = "https://ps.air-outer.com/v1/responses";
  const fallback = { "x-magpie-fallback": "1" };
  const client = { "user-agent": "custom-agent/1.0", originator: "custom", "x-codex-turn-metadata": "fixture-turn", "x-session-id": "fixture-session" };
  const send = (headers, target = url) => loaded.fetch(target, { method: "POST", headers });
  await send(client);
  await send({ ...fallback, ...client });
  await send({ ...fallback, "user-agent": "magpie/0.1.5619" });
  await send({ ...fallback, "x-magpie-caller-agent": "claude" });
  await send(fallback, "https://ps.air-outer.com/v1beta/models/fixture:streamGenerateContent");
  await send(fallback);
  pass = false;
  await send(client);
  await send(fallback);
  await loaded.fetch(url, { headers: fallback });
  assert.deepEqual(calls.map(headers => headers.get("user-agent")), [
    "custom-agent/1.0", "custom-agent/1.0", "magpie/0.1.5619", null, null, "codex_cli_rs/0.101.0", null, "codex_cli_rs/0.101.0", null
  ]);
  assert.deepEqual(calls.map(headers => headers.get("originator")), ["custom", "custom", null, null, null, "codex_cli_rs", null, "codex_cli_rs", null]);
  assert.equal(calls[0].get("x-codex-turn-metadata"), "fixture-turn");
  assert.equal(calls[6].get("x-codex-turn-metadata"), null);
  assert.equal(calls[6].get("x-session-id"), "fixture-session");
});

test("explicit per-model Gemini bases and aliases remain exact for Request inputs", async () => {
  const calls = [];
  const hooks = await createProvider({}, {}, { fetchImpl: async (request, init) => {
    calls.push({ request, init });
    return json({ ok: true });
  } });
  await hooks.config({ provider: { agentrouter: { api: "https://relay.example/v1", models: {
    alias: { id: "wire-model", provider: { npm: NPMS.gemini, api: "https://custom.example/exact/v1" } }
  } } } });
  const auth = saveAccount(account({ endpointType: "responses", apiBase: "https://account.example/v1" }));
  const loaded = await hooks.auth.loader(async () => auth, {});
  const headers = {};
  await hooks["chat.headers"]({ model: { id: "alias", providerID: "agentrouter" } }, { headers });
  const body = '{"contents":[{"role":"user","parts":[{"text":"hello"}]}]}';
  await loaded.fetch(new Request("https://agentrouter.org/v1beta/models/wire-model:generateContent", { method: "POST", headers, body }));
  assert.equal(calls[0].request.url, "https://custom.example/exact/v1/models/wire-model:generateContent");
  assert.equal(calls[0].init.headers.get("x-goog-api-key"), "fixture-key");
  assert.equal(calls[0].init.headers.has("x-agentrouter-account-model"), false);
  assert.equal(await calls[0].request.text(), body);
});

test("automatic model discovery is not pinned to the plugin's injected OpenAI config", async () => {
  const hooks = await createProvider({}, {}, { loadRegistry: async () => ({}), fetchImpl: async url => url.endsWith("/models")
    ? json({ data: [{ id: "native-google", supported_endpoint_types: ["gemini"] }] }) : json({ success: true, data: [] }) });
  const cfg = {};
  await hooks.config(cfg);
  assert.equal(cfg.provider.agentrouter.npm, NPMS.responses);
  const models = await hooks.provider.models({}, { auth: { type: "api", key: "fixture-key" } });
  assert.equal(models["native-google"].api.npm, NPMS.gemini);
  assert.equal(models["native-google"].api.url, "https://agentrouter.org/v1beta");
});

test("account model permissions filter the public universe and retain groups", async () => {
  const calls = [];
  const auth = saveAccount(siteAccount());
  const hooks = await createProvider({}, {}, { loadRegistry: async () => ({}), fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/v1/models")) return json({ data: [{ id: "actual-a" }, { id: "actual-b" }, { id: "shared-metadata" }] });
    if (url.endsWith("/api/pricing")) return json({ success: true, data: [
      { model_name: "universe-core", supported_endpoint_types: ["openai"], enable_groups: ["core"] },
      { model_name: "universe-default", supported_endpoint_types: ["openai"], enable_groups: ["default"] },
      { model_name: "actual-b", enable_groups: ["core"], limit: { context: 555 } },
      { model_name: "shared-metadata", enable_groups: ["default"], supported_endpoint_types: ["gemini"] },
      { model_name: "public-only", enable_groups: ["core"] },
      { model_name: "pricing-only-actual", enable_groups: ["svip"], limit: { context: 777 } }
    ] });
    if (url.endsWith("/api/user/models")) return json({ success: true, data: ["actual-a", "actual-b", "shared-metadata", "pricing-only-actual"] });
    if (url.endsWith("/api/user/self")) return json({ success: true, data: { id: 123, group: "core" } });
    throw new Error(`Unexpected URL ${url}`);
  } });
  const models = await hooks.provider.models({ models: {} }, { auth });
  assert.deepEqual(Object.keys(models), ["actual-a", "actual-b", "shared-metadata", "pricing-only-actual"]);
  assert.deepEqual(models["actual-b"].groups, ["core"]);
  assert.deepEqual(models["shared-metadata"].groups, ["default"]);
  assert.equal(models["shared-metadata"].api.npm, NPMS.gemini, "public metadata still enriches an account-authorized model");
  assert.equal(models["pricing-only-actual"].limit.context, 777, "the price list supplies metadata for an account-authorized model absent from discovery");
  for (const path of ["/api/user/models", "/api/user/self"]) {
    const call = calls.find(call => call.url.endsWith(path));
    assert.equal(call.init.headers.get("new-api-user"), "123");
    assert.equal(call.init.headers.get("cookie"), "session=site");
  }
  const pricing = calls.find(call => call.url.endsWith("/api/pricing"));
  for (const name of ["cookie", "new-api-user", "authorization"]) assert.equal(pricing.init.headers.get(name), null);
});

test("permission reads stay isolated per account and never grant another account's models", async () => {
  const byUser = { "123": ["only-a"], "456": ["only-b"] };
  const calls = [];
  const hooks = await createProvider({}, {}, { loadRegistry: async () => ({}), fetchImpl: async (url, init) => {
    const userId = init.headers.get("new-api-user");
    calls.push({ url, userId });
    if (url.endsWith("/v1/models")) return json({ data: [{ id: "only-a" }, { id: "only-b" }] });
    if (url.endsWith("/api/pricing")) throw new Error("pricing unavailable");
    if (url.endsWith("/api/user/models")) return json({ success: true, data: byUser[userId] });
    if (url.endsWith("/api/user/self")) return json({ success: true, data: { id: Number(userId), group: "core" } });
    throw new Error(`Unexpected URL ${url}`);
  } });
  const models = [];
  for (const userId of ["123", "456"]) {
    models.push(await hooks.provider.models({ models: {} },
      { auth: saveAccount(siteAccount({ userId, key: `key-${userId}`, session: `session=site-${userId}` })) }));
  }
  assert.deepEqual(Object.keys(models[0]), ["only-a"]);
  assert.deepEqual(Object.keys(models[1]), ["only-b"]);
  for (const call of calls.filter(call => call.url.endsWith("/api/user/models"))) assert.ok(byUser[call.userId]);
});

test("public pricing and group metadata cannot grant models without the account permission list", async () => {
  const calls = [];
  const auth = saveAccount(siteAccount());
  const hooks = await createProvider({}, {}, { loadRegistry: async () => ({}), fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/v1/models")) return json({ data: [{ id: "discovered", supported_endpoint_types: ["openai"] }] });
    if (url.endsWith("/api/pricing")) return json({ success: true, data: [
      { model_name: "same-group", enable_groups: ["core"], supported_endpoint_types: ["gemini"] },
      { model_name: "no-group-list" }
    ] });
    if (url.endsWith("/api/user/models")) return json({ success: true, data: null });
    if (url.endsWith("/api/user/self")) return json({ success: true, data: { id: 123, group: "core" } });
    throw new Error(`Unexpected URL ${url}`);
  } });
  const models = await hooks.provider.models({ models: {} }, { auth });
  assert.deepEqual(Object.keys(models), ["discovered"]);
  assert.equal(models.discovered.api.npm, NPMS.responses);
  const self = calls.find(call => call.url.endsWith("/api/user/self"));
  assert.equal(self.init.headers.get("new-api-user"), "123");
});

test("an empty account permission list grants no automatic models", async () => {
  const hooks = await createProvider({}, {}, { loadRegistry: async () => ({}), fetchImpl: async url => {
    if (url.endsWith("/v1/models")) return json({ data: [{ id: "discovered" }] });
    if (url.endsWith("/api/pricing")) return json({ success: true, data: [{ model_name: "discovered" }] });
    if (url.endsWith("/api/user/models")) return json({ success: true, data: [] });
    if (url.endsWith("/api/user/self")) return json({ success: true, data: { id: 123, group: "core" } });
    throw new Error(`Unexpected URL ${url}`);
  } });
  const models = await hooks.provider.models({ models: {} }, { auth: saveAccount(siteAccount()) });
  assert.deepEqual(Object.keys(models), []);
});

test("account permission list is authoritative and group metadata is retained", async () => {
  const rows = [
    { id: "group-a", enabled_groups: ["core"] },
    { id: "group-b", enabled_groups: ["svip"] },
    { id: "group-none" }
  ];
  const catalog = buildCatalog(rows, {}, account(), {}, rows);
  assert.deepEqual(Object.keys(catalog), ["group-a", "group-b", "group-none"]);
  const actual = buildCatalog(rows, {}, account(), {}, rows, {}, { models: ["group-b"], group: "core" });
  assert.deepEqual(Object.keys(actual), ["group-b"], "the account's own permission list is authoritative");
  assert.deepEqual(actual["group-b"].groups, ["svip"], "public group declarations stay as metadata");
  const explicit = buildCatalog(rows, {}, { ...account(), apiBase: "https://relay.example/v1", endpointType: "responses" },
    { models: { group_b: { id: "group-b" } } }, rows, {},
    { models: ["group-a"], group: "core" });
  assert.equal(explicit.group_b.api.id, "group-b", "an explicit model stays a manual override, not an inferred account grant");
  assert.deepEqual(Object.keys(explicit), ["group-a", "group_b"], "automatic rows follow the account list; explicit aliases stay");
});
