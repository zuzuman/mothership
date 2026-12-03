// Mothership contract (TOOL_CONTRACT.md). Gives every tool:
//   - identity: verifies the JWT the mothership gateway sends (c.get("user"))
//   - GET /manifest
//   - PUT /platform/sync: settings + LLM credentials pushed by the mothership
//   - platformHealth(): the block /health must include
//   - cfg(), llm(): read settings and LLM proxy access
//   - callTool(): call another tool's exported endpoint through the mothership
// A tool built on this never stores users, keys or settings of its own.
import type { Context, Hono, MiddlewareHandler } from "hono";
import { jwtVerify, SignJWT } from "jose";

export interface ToolUser { sub: string; name: string; team: string; role: string; allowedTools: string[] }
export type ToolEnv = { Variables: { user: ToolUser } };

let manifest: any = null;
let config: Record<string, unknown> = {};
let configVersion = 0;
let llmCreds: { api_key: string; proxy_url: string; default_model: string } | null = null;

const secret = () => new TextEncoder().encode(process.env.TOOL_JWT_SECRET ?? "dev-secret-change-me");

export const getManifest = () => manifest;
/** Overlay settings without the mothership (tests and scripts); the next sync from the mothership replaces them. */
export function setConfig(next: Record<string, unknown>) { config = { ...config, ...next }; }

/** Effective setting: pushed value, then env fallback, then manifest default. */
export function cfg<T = unknown>(key: string, envFallback?: string): T {
  if (key in config && config[key] !== null && config[key] !== "") return config[key] as T;
  if (envFallback && process.env[envFallback] !== undefined) return process.env[envFallback] as T;
  const f = (manifest?.config?.fields ?? []).find((x: any) => x.key === key);
  return f?.default as T;
}

/** LLM proxy access. Mothership-issued key wins; env vars are the dev fallback. */
export function llm() {
  return {
    url: llmCreds?.proxy_url || process.env.LLM_PROXY_URL || "http://llm-proxy:4000",
    key: llmCreds?.api_key || process.env.LLM_API_KEY || "",
    model: String(cfg("model") || llmCreds?.default_model || manifest?.llm?.defaultModel || "local-mock"),
    source: llmCreds ? "platform" : process.env.LLM_API_KEY ? "env" : "none",
  };
}

async function serviceToken(): Promise<string> {
  return new SignJWT({ role: "service" }).setProtectedHeader({ alg: "HS256" })
    .setSubject(`tool:${manifest?.id ?? "unknown"}`).setIssuedAt().setExpirationTime("2m").sign(secret());
}

/** Call a mothership platform service, e.g. "/api/platform/ai-spend". */
export async function platformGet<T = any>(path: string): Promise<T | null> {
  const base = process.env.PLATFORM_URL;
  if (!base) return null;
  try {
    const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${await serviceToken()}` }, signal: AbortSignal.timeout(5000) });
    return r.ok ? ((await r.json()) as T) : null;
  } catch { return null; }
}

/** Call another tool's exported endpoint through the mothership (it checks the target's manifest "exports"). */
export async function callTool<T = any>(toolId: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const base = process.env.PLATFORM_URL;
  if (!base) throw new Error("PLATFORM_URL is not set: cannot reach other tools");
  const r = await fetch(`${base}/api/platform/tools/${toolId}${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${await serviceToken()}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${toolId}${path} → ${r.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

export function platformHealth() {
  return { contract: 2, config_version: configVersion, llm_key: llm().source, model: llm().model };
}

const pathMatches = (pattern: string, path: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*?$/, ".*").replace(/\*/g, "[^/]+")}$`).test(path);

/** Fills in what is only known at run time (owners from HR) each time the mothership reads the manifest. */
let resolveManifest: ((m: any) => Promise<any>) | null = null;
export const setManifestResolver = (f: (m: any) => Promise<any>) => { resolveManifest = f; };

export function mountPlatform(app: Hono<ToolEnv>, m: any) {
  manifest = m;
  app.use("*", platformAuth);
  app.get("/manifest", async (c) => {
    if (!resolveManifest) return c.json(manifest);
    try { return c.json(await resolveManifest(manifest)); } catch (e) { console.warn("[manifest] could not resolve owners", e); return c.json(manifest); }
  });
  app.put("/platform/sync", async (c) => {
    if (c.get("user").role !== "platform") return c.json({ error: "platform only" }, 403);
    const body = await c.req.json().catch(() => ({}));
    config = body.config ?? {};
    configVersion = Number(body.config_version ?? 0);
    llmCreds = body.llm ?? null;
    return c.json({ ok: true, config_version: configVersion });
  });
}

const OPEN = new Set(["/health", "/manifest"]);
const platformAuth: MiddlewareHandler<ToolEnv> = async (c: Context<ToolEnv>, next) => {
  if (OPEN.has(c.req.path)) return next();
  const tok = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "");
  let user: ToolUser | null = null;
  if (tok) {
    try {
      const { payload } = await jwtVerify(tok, secret());
      if (payload.aud && payload.aud !== manifest?.id) return c.json({ error: "token is for another tool" }, 401);
      user = {
        sub: String(payload.sub ?? "unknown"), name: String(payload.name ?? payload.sub ?? ""),
        team: String(payload.team ?? ""), role: String(payload.role ?? "member"),
        allowedTools: Array.isArray(payload.allowedTools) ? payload.allowedTools.map(String) : [],
      };
    } catch {
      return c.json({ error: "unauthorized" }, 401);
    }
  } else if (process.env.TOOL_AUTH === "off") {
    user = { sub: "dev@local", name: "Dev", team: manifest?.team ?? "dev", role: "admin", allowedTools: [] };
  }
  if (!user) return c.json({ error: "unauthorized" }, 401);
  const path = c.req.path;
  if (path.startsWith("/platform/")) {
    if (user.role !== "platform") return c.json({ error: "forbidden" }, 403);
  } else if (user.role === "platform") {
    // The mothership itself (warming queues after a start): read only.
    if (c.req.method !== "GET") return c.json({ error: "platform tokens are read only outside /platform/" }, 403);
  } else if (user.role === "public") {
    // A visitor without an account (e.g. the public software request form), relayed by the mothership: only the
    // paths the manifest lists under "public".
    if (!(manifest?.public ?? []).some((p: string) => pathMatches(p, path))) return c.json({ error: "not public" }, 403);
  } else if (user.role === "service") {
    // Another tool, relayed by the mothership: only exported paths.
    if (!(manifest?.exports ?? []).some((p: string) => pathMatches(p, path))) return c.json({ error: "not exported" }, 403);
  } else if (user.role !== "admin" && user.team !== manifest?.team && !user.allowedTools.includes(manifest?.id) && !manifest?.openToAllTeams) {
    return c.json({ error: "forbidden" }, 403);
  }
  c.set("user", user);
  return next();
};
