// LiteLLM proxy admin client. The mothership is the only component that
// holds the master key: tools get scoped virtual keys issued from here.
import { pool } from "./db.js";
import { env } from "./env.js";

const H = () => ({ "Content-Type": "application/json", Authorization: `Bearer ${env.litellmMasterKey}` });
async function call(path: string, init: RequestInit = {}, timeout = 5000) {
  const r = await fetch(`${env.llmProxyUrl}${path}`, { ...init, headers: { ...H(), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeout) });
  const text = await r.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  if (!r.ok) throw new Error(`LiteLLM ${path} ${r.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`.slice(0, 500));
  return body;
}

export async function proxyHealthy(): Promise<boolean> {
  try {
    const r = await fetch(`${env.llmProxyUrl}/health/liveliness`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

// ---------- spend ----------
export interface SpendRow {
  requestId: string; model: string; spend: number; promptTokens: number; completionTokens: number;
  totalTokens: number; user: string; team: string; process: string; tool: string; startTime: string;
}
const tagVal = (tags: string[], p: string) => tags.find((t) => typeof t === "string" && t.startsWith(p))?.slice(p.length);

function normalize(raw: any, i: number): SpendRow {
  let meta: any = raw.metadata ?? {};
  if (typeof meta === "string") { try { meta = JSON.parse(meta); } catch { meta = {}; } }
  let reqTags: any = raw.request_tags ?? [];
  if (typeof reqTags === "string") { try { reqTags = JSON.parse(reqTags); } catch { reqTags = []; } }
  const tags: string[] = [...(Array.isArray(reqTags) ? reqTags : []), ...(Array.isArray(meta?.tags) ? meta.tags : [])];
  const km = meta?.user_api_key_metadata ?? {};
  const pt = Number(raw.prompt_tokens ?? 0), ct = Number(raw.completion_tokens ?? 0);
  return {
    requestId: String(raw.request_id ?? `req-${i}`),
    model: String(raw.model_group || raw.model || "unknown"),
    spend: Number(raw.spend ?? 0),
    promptTokens: pt, completionTokens: ct, totalTokens: Number(raw.total_tokens ?? pt + ct),
    user: String(tagVal(tags, "user:") ?? raw.end_user ?? raw.user ?? "anonymous") || "anonymous",
    team: String(tagVal(tags, "team:") ?? meta?.team ?? km.team ?? "unassigned"),
    process: String(tagVal(tags, "process:") ?? meta?.process ?? km.process ?? "general"),
    tool: String(tagVal(tags, "tool:") ?? meta?.tool ?? km.tool ?? "direct"),
    startTime: raw.startTime ? new Date(raw.startTime).toISOString() : "",
  };
}

/** Reads LiteLLM's own spend table directly (same Postgres) - fast and
 *  complete; falls back to the API when the table is not reachable. */
export async function spendLogs(days = 30): Promise<SpendRow[]> {
  try {
    const q = await pool.query(
      `SELECT request_id, model, model_group, spend, prompt_tokens, completion_tokens, total_tokens,
              end_user, "user", request_tags, metadata, "startTime"
       FROM "LiteLLM_SpendLogs" WHERE "startTime" > now() - ($1 || ' days')::interval
       ORDER BY "startTime" DESC LIMIT 20000`, [String(days)]);
    return q.rows.map(normalize);
  } catch {
    try {
      const data = await call(`/spend/logs?summarize=false`);
      const rows = Array.isArray(data) ? data : data?.data ?? [];
      return rows.map(normalize);
    } catch { return []; }
  }
}

export function aggregate(logs: SpendRow[]) {
  const group = (pick: (l: SpendRow) => string) => {
    const m = new Map<string, { key: string; spend: number; requests: number; tokens: number }>();
    for (const l of logs) {
      const k = pick(l) || "unknown";
      const cur = m.get(k) ?? { key: k, spend: 0, requests: 0, tokens: 0 };
      cur.spend += l.spend; cur.requests++; cur.tokens += l.totalTokens;
      m.set(k, cur);
    }
    return [...m.values()].sort((a, b) => b.spend - a.spend || b.requests - a.requests);
  };
  const byDay = new Map<string, { day: string; spend: number; requests: number }>();
  for (const l of logs) {
    const d = l.startTime.slice(0, 10) || "unknown";
    const cur = byDay.get(d) ?? { day: d, spend: 0, requests: 0 };
    cur.spend += l.spend; cur.requests++;
    byDay.set(d, cur);
  }
  return {
    total_spend: logs.reduce((s, l) => s + l.spend, 0),
    total_requests: logs.length,
    total_tokens: logs.reduce((s, l) => s + l.totalTokens, 0),
    by_team: group((l) => l.team),
    by_process: group((l) => l.process),
    by_tool: group((l) => l.tool),
    by_user: group((l) => l.user),
    by_model: group((l) => l.model),
    by_day: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

// ---------- virtual keys ----------
export interface KeyInfo {
  token: string; key_alias: string | null; spend: number; max_budget: number | null; models: string[];
  metadata: Record<string, any>; blocked: boolean; created_at: string | null; expires: string | null;
}
export async function generateKey(input: { alias: string; metadata: Record<string, unknown>; maxBudget?: number | null; models?: string[]; duration?: string | null }) {
  const payload: Record<string, unknown> = { key_alias: input.alias, metadata: input.metadata };
  if (input.maxBudget && input.maxBudget > 0) { payload.max_budget = input.maxBudget; payload.budget_duration = "30d"; }
  if (input.models?.length) payload.models = input.models;
  if (input.duration) payload.duration = input.duration;
  const d = await call(`/key/generate`, { method: "POST", body: JSON.stringify(payload) });
  return { key: String(d.key), token: String(d.token ?? d.token_id ?? "") };
}
export async function listKeys(): Promise<KeyInfo[]> {
  const map = (k: any): KeyInfo => ({
    token: String(k.token ?? ""),
    key_alias: k.key_alias ?? null,
    spend: Number(k.spend ?? 0),
    max_budget: k.max_budget == null ? null : Number(k.max_budget),
    models: Array.isArray(k.models) ? k.models : [],
    metadata: typeof k.metadata === "object" && k.metadata ? k.metadata : {},
    blocked: Boolean(k.blocked),
    created_at: k.created_at ? new Date(k.created_at).toISOString() : null,
    expires: k.expires ? new Date(k.expires).toISOString() : null,
  });
  try {
    const d = await call(`/key/list?return_full_object=true&size=500`);
    return (Array.isArray(d?.keys) ? d.keys : []).filter((k: any) => typeof k === "object").map(map);
  } catch {
    try {
      const q = await pool.query(`SELECT token, key_alias, spend, max_budget, models, metadata, blocked, created_at, expires
        FROM "LiteLLM_VerificationToken" ORDER BY created_at DESC LIMIT 500`);
      return q.rows.map(map);
    } catch { return []; }
  }
}
export const blockKey = (token: string) => call(`/key/block`, { method: "POST", body: JSON.stringify({ key: token }) });
export const unblockKey = (token: string) => call(`/key/unblock`, { method: "POST", body: JSON.stringify({ key: token }) });
export const deleteKey = (token: string) => call(`/key/delete`, { method: "POST", body: JSON.stringify({ keys: [token] }) });
export const updateKeyBudget = (token: string, maxBudget: number | null) =>
  call(`/key/update`, { method: "POST", body: JSON.stringify({ key: token, max_budget: maxBudget }) });

/** Block every key issued to a person (used when a user is deactivated). */
export async function blockKeysForUser(email: string): Promise<number> {
  const keys = await listKeys();
  let n = 0;
  for (const k of keys) {
    if (!k.blocked && (k.metadata?.user === email || k.key_alias === `user:${email}`)) {
      try { await blockKey(k.token); n++; } catch { /* keep going */ }
    }
  }
  return n;
}

// ---------- models ----------
export interface ModelInfo { id: string; model_name: string; provider_model: string; api_base: string | null; from_db: boolean; input_cost: number | null; output_cost: number | null; }
export async function listModels(): Promise<ModelInfo[]> {
  try {
    const d = await call(`/model/info`);
    return (d?.data ?? []).map((m: any) => ({
      id: String(m.model_info?.id ?? m.model_name),
      model_name: String(m.model_name),
      provider_model: String(m.litellm_params?.model ?? ""),
      api_base: m.litellm_params?.api_base ?? null,
      from_db: Boolean(m.model_info?.db_model),
      input_cost: m.model_info?.input_cost_per_token ?? null,
      output_cost: m.model_info?.output_cost_per_token ?? null,
    }));
  } catch {
    try {
      const d = await call(`/models`);
      return (d?.data ?? []).map((m: any) => ({ id: m.id, model_name: m.id, provider_model: "", api_base: null, from_db: false, input_cost: null, output_cost: null }));
    } catch { return []; }
  }
}
export async function addModel(input: { model_name: string; provider_model: string; api_key?: string; api_base?: string; input_cost?: number; output_cost?: number }) {
  const litellm_params: Record<string, unknown> = { model: input.provider_model };
  if (input.api_key) litellm_params.api_key = input.api_key;
  if (input.api_base) litellm_params.api_base = input.api_base;
  const model_info: Record<string, unknown> = {};
  if (input.input_cost != null) model_info.input_cost_per_token = input.input_cost;
  if (input.output_cost != null) model_info.output_cost_per_token = input.output_cost;
  return call(`/model/new`, { method: "POST", body: JSON.stringify({ model_name: input.model_name, litellm_params, model_info }) });
}
export const deleteModel = (id: string) => call(`/model/delete`, { method: "POST", body: JSON.stringify({ id }) });

/** Send one tiny completion through the proxy to prove a model works. */
export async function testModel(model: string) {
  const t0 = Date.now();
  const d = await call(`/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: "user", content: "Reply with: ok" }], metadata: { tags: ["process:platform", "tool:mothership", "team:operations"] } }),
  }, 30000);
  return { ok: true, latency_ms: Date.now() - t0, reply: d?.choices?.[0]?.message?.content ?? "" };
}
