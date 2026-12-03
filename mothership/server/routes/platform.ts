// Tool-to-tool calls. A tool never calls another tool directly: it calls
// /api/platform/tools/<target>/<path> with a service JWT it signs, and the
// mothership checks the target exports that path, re-signs for the target,
// forwards, and audits. Example: Software Requests reads Finance's software
// list without seeing any other finance data.
import { Hono } from "hono";
import { relayToolToken, verifyServiceToken } from "../auth.js";
import { audit, getToolRow } from "../db.js";
import { pathMatches } from "../manifest.js";

export const platformRoutes = new Hono();

platformRoutes.all("/platform/tools/:id/*", async (c) => {
  const svc = await verifyServiceToken((c.req.header("Authorization") ?? "").replace(/^Bearer /, ""));
  if (!svc) return c.json({ error: "service token required" }, 401);
  const id = c.req.param("id");
  const caller = await getToolRow(svc.tool);
  if (!caller || !caller.enabled) return c.json({ error: `calling tool '${svc.tool}' is not registered or is disabled` }, 403);
  const row = await getToolRow(id);
  if (!row || !row.enabled) return c.json({ error: `tool '${id}' is not registered or is disabled` }, 404);
  const sub = c.req.path.slice(`/api/platform/tools/${id}`.length) || "/";
  const exported: string[] = row.manifest?.exports ?? [];
  if (sub.startsWith("/platform/") || !exported.some((p) => pathMatches(p, sub))) {
    await audit(`tool:${svc.tool}`, "tool.relay.denied", `${id}${sub}`, { exported });
    return c.json({ error: `'${id}' does not export ${sub}` }, 403);
  }
  const method = c.req.method.toUpperCase();
  const hasBody = !["GET", "HEAD"].includes(method);
  let upstream: Response;
  try {
    upstream = await fetch(`${row.url}${sub}${new URL(c.req.url).search}`, {
      method,
      headers: { Authorization: `Bearer ${await relayToolToken(svc.tool, id)}`, ...(hasBody ? { "Content-Type": c.req.header("content-type") ?? "application/json" } : {}) },
      body: hasBody ? await c.req.arrayBuffer() : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return c.json({ error: `tool '${id}' did not respond: ${String((e as Error).message ?? e)}` }, 502);
  }
  if (hasBody) await audit(`tool:${svc.tool}`, `tool.relay.${method.toLowerCase()}`, `${id}${sub}`, { status: upstream.status });
  return new Response(upstream.body, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" } });
});
