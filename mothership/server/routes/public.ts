// Public forms: a visitor without an account (e.g. the software request link) reaches only the paths a tool
// lists under "public" in its manifest. The tool checks the link token itself; here: who may call (no session),
// how often (per IP), how much (body size), and every write goes to the audit log.
import { Hono } from "hono";
import { SignJWT } from "jose";
import type { AppEnv } from "../auth.js";
import { audit, getToolRow } from "../db.js";
import { env } from "../env.js";

/** JWT for a visitor without an account: role "public", so the tool allows only the paths its manifest lists as public. */
async function publicToolToken(toolId: string) {
  return new SignJWT({ role: "public", team: "public", name: "public form" })
    .setProtectedHeader({ alg: "HS256" }).setSubject("public").setAudience(toolId)
    .setIssuedAt().setExpirationTime("2m").sign(new TextEncoder().encode(env.toolJwtSecret));
}

export const publicRoutes = new Hono<AppEnv>();
const hits = new Map<string, number[]>();
const LIMIT = Number(process.env.PUBLIC_RATE_PER_HOUR ?? 30);
// 20 kB is plenty for a form; raise PUBLIC_MAX_BODY (e.g. 1000000) if SendGrid's event webhook posts here.
const MAX_BODY = Number(process.env.PUBLIC_MAX_BODY ?? 20_000);
// Headers a tool may need from the visitor: the browser (to tell mail scanners from people) and webhook signatures.
const PASS = ["user-agent", "x-twilio-email-event-webhook-signature", "x-twilio-email-event-webhook-timestamp"];

function rateLimited(ip: string) {
  const now = Date.now(), recent = (hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < 3_600_000)) hits.delete(k);
  return recent.length > LIMIT;
}
const matches = (pattern: string, path: string) => {
  const a = pattern.split("/").filter(Boolean), b = path.split("/").filter(Boolean);
  if (a.at(-1) === "*" && pattern.endsWith("/*")) return b.length >= a.length - 1 && a.slice(0, -1).every((x, i) => x === "*" || x === b[i]);
  return a.length === b.length && a.every((x, i) => x === "*" || x === b[i]);
};

publicRoutes.all("/public/:tool/*", async (c) => {
  const ip = c.req.header("x-forwarded-for")?.split(",")[0].trim() || c.req.header("x-real-ip") || "local";
  if (rateLimited(ip)) return c.json({ error: "Too many requests from here; try again in an hour." }, 429);
  const id = c.req.param("tool");
  const row = await getToolRow(id);
  if (!row || !row.enabled) return c.json({ error: "not found" }, 404);
  const sub = c.req.path.slice(`/api/public/${id}`.length) || "/";
  if (!((row.manifest as any)?.public ?? []).some((p: string) => matches(p, sub))) return c.json({ error: "not found" }, 404);
  const method = c.req.method.toUpperCase();
  if (!["GET", "POST"].includes(method)) return c.json({ error: "method not allowed" }, 405);
  let body: ArrayBuffer | undefined;
  if (method === "POST") {
    body = await c.req.arrayBuffer();
    if (body.byteLength > MAX_BODY) return c.json({ error: "too large" }, 413);
  }
  let upstream: Response;
  try {
    const passed = Object.fromEntries(PASS.map((h) => [h, c.req.header(h) ?? ""]).filter(([, v]) => v));
    upstream = await fetch(`${row.url}${sub}${new URL(c.req.url).search}`, {
      method, body, signal: AbortSignal.timeout(60000), redirect: "manual",
      headers: { ...passed, Authorization: `Bearer ${await publicToolToken(row.id)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    });
  } catch {
    return c.json({ error: "The form is not available right now. Try again later." }, 502);
  }
  if (method === "POST") await audit("public", "public.post", `${id}${sub}`, { status: upstream.status, ip });
  // A tool's redirect (e.g. a tracked link in an email) goes to the visitor, not followed here.
  const location = upstream.status >= 300 && upstream.status < 400 ? upstream.headers.get("location") : null;
  if (location && /^https?:\/\//i.test(location)) return new Response(null, { status: upstream.status, headers: { location, "cache-control": "no-store" } });
  return new Response(upstream.body, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" } });
});
