// Tool registry: discovers tools (TOOL_URL_* env vars or admin registration),
// keeps their manifest + health fresh, and pushes config and LLM credentials
// to them. Tools never need to know about each other or about users.
import { platformToolToken, type Session } from "./auth.js";
import {
  decrypt, getToolRow, listTeams, listToolAccess, listToolRows, markSynced, markToolHealth,
  setToolKey, upsertToolFromManifest, type ToolRow,
} from "./db.js";
import { env } from "./env.js";
import { generateKey } from "./litellm.js";
import { ManifestSchema, type Manifest } from "./manifest.js";

const trimUrl = (u: string) => u.replace(/\/+$/, "");

export async function fetchManifest(url: string): Promise<Manifest> {
  let r: Response;
  try {
    r = await fetch(`${trimUrl(url)}/manifest`, { signal: AbortSignal.timeout(3000) });
  } catch {
    throw new Error(`nothing answered at ${trimUrl(url)}/manifest. Is the tool running, and is the URL reachable from the mothership?`);
  }
  if (!r.ok) throw new Error(`GET /manifest returned ${r.status}`);
  const parsed = ManifestSchema.safeParse(await r.json());
  if (!parsed.success) throw new Error(`invalid manifest: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return parsed.data;
}

export async function registerTool(url: string, source: "env" | "manual"): Promise<Manifest> {
  const m = await fetchManifest(url);
  await upsertToolFromManifest(trimUrl(url), source, m);
  const row = await getToolRow(m.id);
  if (row) await syncTool(row).catch((e) => console.warn(`sync ${m.id}:`, String(e)));
  return m;
}

/** Config values = manifest defaults overlaid with what admins saved. */
export function effectiveConfig(row: ToolRow): Record<string, unknown> {
  const fields: any[] = row.manifest?.config?.fields ?? [];
  const out: Record<string, unknown> = {};
  for (const f of fields) if (f.default !== undefined) out[f.key] = f.default;
  return { ...out, ...(row.config ?? {}) };
}

/** Make sure an LLM-enabled tool has its own scoped virtual key, then push
 *  config + credentials to the tool's /platform/sync endpoint. */
export async function syncTool(row: ToolRow): Promise<void> {
  const m = row.manifest as Manifest | null;
  if (!m) return;
  let current = row;
  if (m.llm?.enabled && !row.llm_key_enc && env.litellmMasterKey) {
    try {
      const teamBudget = (await listTeams()).find((t) => t.id === row.team)?.monthly_budget_usd;
      const alias = `tool:${row.id}`;
      const { key } = await generateKey({
        alias,
        maxBudget: m.llm.budgetUsd ?? teamBudget ?? null,
        metadata: { tool: row.id, team: row.team, process: row.process_id, issued_by: "mothership",
          tags: [`tool:${row.id}`, `team:${row.team}`, `process:${row.process_id}`] },
      });
      await setToolKey(row.id, key, alias);
      current = (await getToolRow(row.id)) ?? row;
    } catch (e) {
      console.warn(`could not issue LLM key for ${row.id}:`, String(e));
    }
  }
  const apiKey = current.llm_key_enc ? decrypt(current.llm_key_enc) : null;
  const config = effectiveConfig(current);
  const body = {
    config,
    config_version: current.config_version,
    llm: apiKey ? { api_key: apiKey, proxy_url: env.llmProxyUrl, default_model: String(config.model ?? m.llm?.defaultModel ?? "") } : null,
  };
  const r = await fetch(`${trimUrl(current.url)}/platform/sync`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await platformToolToken(row.id)}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  if (!r.ok) throw new Error(`PUT /platform/sync ${r.status}: ${(await r.text()).slice(0, 200)}`);
  await markSynced(row.id);
}

// When a tool comes online, ask it once for its queue and insights in the
// background, so the first person to open Today does not wait for every
// engine to compute (cold start was about 4 s, warm about 0.2 s).
const warmed = new Set<string>();
function warm(row: ToolRow) {
  warmed.add(row.id);
  if (!row.manifest?.views?.work && !row.manifest?.views?.insights) return;
  platformToolToken(row.id).then(async (token) => {
    const h = { Authorization: `Bearer ${token}` };
    await fetch(`${row.url}/work/items`, { headers: h, signal: AbortSignal.timeout(60000) }).catch(() => undefined);
    await fetch(`${row.url}/insights`, { headers: h, signal: AbortSignal.timeout(60000) }).catch(() => undefined);
  }).catch(() => undefined);
}

async function checkTool(row: ToolRow) {
  try {
    const r = await fetch(`${row.url}/health`, { signal: AbortSignal.timeout(2500) });
    const health = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`health ${r.status}`);
    // Refresh the manifest too: a redeployed tool may expose new views.
    try { await upsertToolFromManifest(row.url, row.source, await fetchManifest(row.url)); } catch { /* keep old manifest */ }
    await markToolHealth(row.id, true, health, null);
    if (!row.online || !warmed.has(row.id)) warm(row);
    const fresh = await getToolRow(row.id);
    if (fresh && health?.platform?.config_version !== fresh.config_version) {
      await syncTool(fresh).catch((e) => markToolHealth(row.id, true, null, `sync failed: ${String(e)}`));
    }
  } catch (e) {
    await markToolHealth(row.id, false, null, String((e as Error).message ?? e));
  }
}

export async function pollOnce() {
  const envTools = Object.entries(process.env).filter(([k, v]) => k.startsWith("TOOL_URL_") && v);
  const known = new Set((await listToolRows()).map((t) => t.url));
  for (const [, url] of envTools) {
    if (!known.has(trimUrl(url!))) {
      try { await registerTool(url!, "env"); } catch (e) { console.warn(`discover ${url}:`, String(e)); }
    }
  }
  await Promise.all((await listToolRows()).map(checkTool));
}

let timer: NodeJS.Timeout | null = null;
export function startPolling() {
  const tick = () => pollOnce().catch((e) => console.warn("poll failed", e));
  tick();
  timer = setInterval(tick, env.pollMs);
}
export function stopPolling() { if (timer) clearInterval(timer); }

// ---------- access ----------
export function canAccess(s: Session, row: ToolRow, granted: string[]): boolean {
  if (s.role === "admin") return true;
  if (!row.enabled) return false;
  if (!row.allowed_roles.includes(s.role)) return false;
  return row.team === s.team || granted.includes(s.team) || Boolean(row.manifest?.openToAllTeams);
}

export async function toolsFor(s: Session) {
  const [rows, access] = await Promise.all([listToolRows(), listToolAccess()]);
  const grants = new Map<string, string[]>();
  for (const a of access) grants.set(a.tool_id, [...(grants.get(a.tool_id) ?? []), a.team]);
  return rows
    .map((row) => ({ row, granted: grants.get(row.id) ?? [] }))
    .filter(({ row, granted }) => canAccess(s, row, granted));
}

export function configRoles(row: ToolRow): string[] {
  return row.manifest?.config?.roles ?? ["admin", "lead"];
}

/** Shape sent to the browser. Admin-only fields are omitted for others. */
export function toolView(row: ToolRow, granted: string[], s: Session) {
  const m = row.manifest ?? {};
  const base = {
    id: row.id, name: row.name, description: row.description, processId: row.process_id, team: row.team,
    icon: m.icon ?? "tool", version: m.version ?? "", owner: m.owner ?? "", online: row.online, enabled: row.enabled,
    lastSeenAt: row.last_seen_at, health: row.health ?? null, grantedTeams: granted,
    canConfigure: configRoles(row).includes(s.role) && (s.role === "admin" || row.team === s.team),
    ui: m.ui ?? null, summary: m.summary ?? null, configSchema: m.config ?? null, policies: m.policies ?? [],
  };
  if (s.role !== "admin") return base;
  return {
    ...base, url: row.url, source: row.source, allowedRoles: row.allowed_roles, lastError: row.last_error,
    llm: { enabled: Boolean(m.llm?.enabled), keyAlias: row.llm_key_alias, provisioned: Boolean(row.llm_key_enc) },
    configVersion: row.config_version, syncedAt: row.synced_at, registeredAt: row.registered_at,
  };
}
