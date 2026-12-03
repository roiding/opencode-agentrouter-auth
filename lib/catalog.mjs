import { endpointChoice, inferenceBase } from "./accounts.mjs";
import { inferenceHeaders } from "./headers.mjs";
import { readBoundedText } from "./site-client.mjs";
import { resolveModelMetadata } from "./model-metadata.mjs";
import { createModelRegistry } from "./model-registry.mjs";
export { protocolOfURL } from "./protocols.mjs";

export const NPMS = Object.freeze({ responses: "@ai-sdk/openai", chat: "@ai-sdk/openai-compatible", anthropic: "@ai-sdk/anthropic", gemini: "@ai-sdk/google" });

function enableGroups(row) {
  const groups = row?.enable_groups ?? row?.enabled_groups ?? row?.groups;
  return Array.isArray(groups) ? groups.filter(group => typeof group === "string" && group.trim()).map(group => group.trim()) : [];
}

function catalogRows(discovered, pricing, actual) {
  // Without the account's own permission list, only the authenticated
  // discovery response may describe availability. The public price list is a
  // universe, not a grant, and its groups alone cannot substitute for the
  // account-level read.
  if (!actual) return discovered;
  const rows = [...discovered];
  const seen = new Set(rows.map(row => row?.id).filter(id => typeof id === "string"));
  for (const row of pricing) {
    if (typeof row?.model_name !== "string" || !row.model_name || seen.has(row.model_name)) continue;
    seen.add(row.model_name);
    rows.push({ ...row, id: row.model_name });
  }
  for (const id of actual) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id });
  }
  return rows;
}

function fromNpm(npm) {
  if (/anthropic/.test(npm ?? "")) return "anthropic";
  if (npm === "@ai-sdk/google") return "gemini";
  if (["@ai-sdk/openai", "@ai-sdk/azure"].includes(npm)) return "responses";
  return "chat";
}

function automaticEndpoint(row) {
  const types = Array.isArray(row.supported_endpoint_types) ? row.supported_endpoint_types : [];
  return types.includes("gemini") || types.includes("google") ? NPMS.gemini : NPMS.responses;
}

function chooseNpm(row, explicit, defaults, account) {
  if (explicit?.provider?.npm) return explicit.provider.npm;
  const endpointType = endpointChoice(account.endpointType ?? "auto");
  if (endpointType !== "auto") return NPMS[endpointType];
  if (defaults.npm) return defaults.npm;
  return automaticEndpoint(row);
}

export function buildCatalog(rows, provider, account, explicit = {}, pricing = [], registry = {}, permissions = null) {
  const meta = new Map(pricing.filter(row => row && typeof row.model_name === "string").map(row => [row.model_name, row]));
  const actual = Array.isArray(permissions?.models) ? new Set(permissions.models) : null;
  const out = Object.create(null);
  const discovered = new Set(rows.map(row => row?.id));
  const manual = Object.entries(explicit.models ?? {}).filter(([name, model]) => !model.disabled && !discovered.has(model.id || name));
  // A user declaration is an explicit override; a public price-list entry is
  // not. Never silently remove a manually configured model on catalog refresh.
  for (const entry of [...rows.map(value => ({ value, manual: false })), ...manual.map(([name, model]) => ({ value: { id: model.id || name, name }, manual: true }))]) {
    const row = entry.value;
    if (typeof row?.id !== "string" || !row.id) continue;
    const aliases = entry.manual ? [[row.name, explicit.models[row.name]]] : Object.entries(explicit.models ?? {}).filter(([name, model]) => (model.id || name) === row.id);
    const names = aliases.length ? aliases : [[row.id, {}]];
    const hasExplicitAlias = aliases.length > 0 || entry.manual;
    for (const [name, user] of names) {
      if (user.disabled) continue;
      const base = provider.models?.[name] ?? provider.models?.[row.id] ?? {};
      const metadata = { ...meta.get(row.id), ...row };
      const apiId = user.id || row.id;
      // The account's authenticated /api/user/models response is the
      // permission source. Public catalog rows still supply groups,
      // endpoints and limits, but cannot make a model available by
      // themselves. Explicit user declarations remain manual overrides.
      if (!hasExplicitAlias && actual && !actual.has(apiId)) {
        continue;
      }
      const enabledGroups = enableGroups(metadata);
      const npm = chooseNpm(metadata, user, explicit, account);
      const url = user.provider?.api || inferenceBase(account, explicit, fromNpm(npm));
      const groups = enabledGroups;
      out[name] = {
        ...base, id: name, name: user.name || row.name || row.display_name || base.name || name,
        api: { id: row.id, url, npm },
        ...resolveModelMetadata({ id: row.id, providerId: provider.id || "agentrouter", registry, user, row, pricing: meta.get(row.id), base }),
        headers: { ...base.headers, ...user.headers },
        options: { ...base.options, ...user.options },
        groups,
        also: user.also ?? [],
        ...(Array.isArray(metadata.supported_endpoint_types) ? { endpoints: metadata.supported_endpoint_types } : {})
      };
    }
  }
  return out;
}

export function createCatalog({ site, explicit, fetchImpl = (...args) => fetch(...args), loadRegistry = createModelRegistry({ fetchImpl }) }) {
  const fallback = (provider, failed = false) => {
    const models = Object.fromEntries(Object.keys(explicit().models ?? {}).filter(id => !explicit().models[id].disabled)
      .filter(id => provider.models?.[id]).map(id => {
        const user = explicit().models[id], base = provider.models[id];
        return [id, { ...base, ...resolveModelMetadata({ id: user.id || id, providerId: provider.id || "agentrouter", user, base }) }];
      }));
    if (failed) models[Symbol.for("magpie.fellBack")] = true;
    return models;
  };
  return async (provider, account) => {
    if (!account?.key) return fallback(provider);
    const settings = explicit();
    try {
      const base = inferenceBase(account, settings);
      const headers = inferenceHeaders(account, settings.headers, "responses", true);
      const response = await fetchImpl(base + "/models", { headers, redirect: "error", signal: AbortSignal.timeout(25000) });
      const text = await readBoundedText(response);
      let value;
      try { value = JSON.parse(text); } catch {}
      if (response.status === 401) {
        const clientRejected = /unauthorized client detected/i.test(value?.error?.message || value?.message || "") && value?.error?.code !== "invalid_api_key";
        throw Object.assign(new Error(clientRejected ? "The gateway rejected the client headers, not necessarily the API key." : "The model API rejected the inference key. Reconnect this account."), { signIn: clientRejected ? "kept" : "expired" });
      }
      if (!response.ok) return fallback(provider, true);
      if (!Array.isArray(value?.data)) return fallback(provider, true);
      const publicMetadata = (async () => {
        // Each read is independent. A pricing timeout or WAF response must
        // not discard a successful account permission read. Conversely, a
        // permission failure leaves availability to authenticated discovery.
        const [result, actual, user] = await Promise.all([
          site.request(account, "/api/pricing", { anonymous: true, signal: AbortSignal.timeout(5000), operation: "public model metadata read" })
            .catch(() => null),
          site.models(account, AbortSignal.timeout(5000)).catch(() => null),
          site.self(account).catch(() => null)
        ]);
        return {
          rows: Array.isArray(result?.data) ? result.data : [],
          actual: Array.isArray(actual) ? actual : null,
          group: typeof user?.group === "string" ? user.group.trim() : ""
        };
      })();
      const [pricing, registry] = await Promise.all([publicMetadata, loadRegistry()]);
      return buildCatalog(catalogRows(value.data, pricing.rows, pricing.actual), provider, account,
        settings, pricing.rows, registry, pricing.actual ? { models: pricing.actual, group: pricing.group } : null);
    } catch (error) {
      if (error.signIn) throw error;
      return fallback(provider, true);
    }
  };
}
