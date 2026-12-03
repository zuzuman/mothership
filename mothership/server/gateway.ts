// The only path from a browser to a tool. Adds identity (signed JWT),
// enforces team/role access and manifest policies, and audits writes.
import type { Context } from "hono";
import { userToolToken, type AppEnv, type Session } from "./auth.js";
import { audit, getToolRow, listToolAccess, type ToolRow } from "./db.js";
import { policyAllows } from "./manifest.js";
import { canAccess, toolsFor } from "./registry.js";

export async function callTool(s: Session, row: ToolRow, path: string, init: RequestInit = {}, timeoutMs = 120000) {
  const allowed = (await toolsFor(s)).map((t) => t.row.id);
  const token = await userToolToken(s, row.id, allowed);
  return fetch(`${row.url}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> ?? {}), Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function gateway(c: Context<AppEnv>) {
  const s = c.get("session");
  const id = c.req.param("id")!;
  const row = await getToolRow(id);
  if (!row) return c.json({ error: `tool '${id}' is not registered` }, 404);
  const granted = (await listToolAccess()).filter((a) => a.tool_id === id).map((a) => a.team);
  if (!canAccess(s, row, granted)) return c.json({ error: "you do not have access to this tool" }, 403);

  const prefix = `/api/tools/${id}/api`;
  const sub = c.req.path.slice(prefix.length) || "/";
  if (sub.startsWith("/platform/")) return c.json({ error: "platform endpoints are not reachable through the gateway" }, 403);
  const method = c.req.method.toUpperCase();
  if (!policyAllows(row.manifest, method, sub, s.role)) {
    return c.json({ error: `your role (${s.role}) may not ${method} ${sub}` }, 403);
  }
  const qs = new URL(c.req.url).search;
  const hasBody = !["GET", "HEAD"].includes(method);
  let upstream: Response;
  try {
    upstream = await callTool(s, row, `${sub}${qs}`, {
      method,
      headers: hasBody ? { "Content-Type": c.req.header("content-type") ?? "application/json" } : {},
      body: hasBody ? await c.req.arrayBuffer() : undefined,
    });
  } catch (e) {
    return c.json({ error: `tool '${id}' did not respond: ${String((e as Error).message ?? e)}` }, 502);
  }
  if (hasBody) {
    await audit(s.email, `tool.${method.toLowerCase()}`, `${id}${sub}`, { status: upstream.status, query: qs || undefined });
  }
  const headers = new Headers();
  for (const h of ["content-type", "content-disposition"]) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
