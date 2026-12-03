import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { jwtVerify, SignJWT } from "jose";
import { findUserById } from "./db.js";
import { env, type Role } from "./env.js";

export const SESSION_COOKIE = "ms_session";
const secret = () => new TextEncoder().encode(env.authSecret);
const toolSecret = () => new TextEncoder().encode(env.toolJwtSecret);

export interface Session {
  id: number; email: string; name: string; team: string; role: Role; title: string;
}
export type AppEnv = { Variables: { session: Session } };

export async function signSession(userId: number) {
  return new SignJWT({ uid: userId }).setProtectedHeader({ alg: "HS256" })
    .setIssuedAt().setExpirationTime("7d").sign(secret());
}

/** Session is re-read from the DB on every request so role changes and
 *  deactivation take effect immediately, not when the cookie expires. */
export async function readSession(token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret());
    const u = await findUserById(Number(payload.uid));
    if (!u || !u.active) return null;
    return { id: u.id, email: u.email, name: u.name, team: u.team, role: u.role, title: u.title };
  } catch {
    return null;
  }
}

export const sessionFrom = (c: Context) => readSession(getCookie(c, SESSION_COOKIE));

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const s = await sessionFrom(c);
  if (!s) return c.json({ error: "unauthorized" }, 401);
  c.set("session", s);
  await next();
};
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("session")?.role !== "admin") return c.json({ error: "admin role required" }, 403);
  await next();
};

/** JWT a tool receives on every gateway call (TOOL_CONTRACT.md §3). */
export async function userToolToken(s: Session, toolId: string, allowedTools: string[]) {
  return new SignJWT({ name: s.name, email: s.email, team: s.team, role: s.role, allowedTools })
    .setProtectedHeader({ alg: "HS256" }).setSubject(s.email).setAudience(toolId)
    .setIssuedAt().setExpirationTime("5m").sign(toolSecret());
}
/** JWT the mothership uses for platform calls (sync config + credentials). */
export async function platformToolToken(toolId: string) {
  return new SignJWT({ role: "platform", team: "platform" })
    .setProtectedHeader({ alg: "HS256" }).setSubject("mothership").setAudience(toolId)
    .setIssuedAt().setExpirationTime("2m").sign(toolSecret());
}
/** Tools call platform services (/api/platform/*) with a service JWT they sign. */
export async function verifyServiceToken(token: string): Promise<{ tool: string } | null> {
  try {
    const { payload } = await jwtVerify(token, toolSecret());
    if (payload.role !== "service" || !String(payload.sub ?? "").startsWith("tool:")) return null;
    return { tool: String(payload.sub).slice(5) };
  } catch {
    return null;
  }
}
/** JWT for a tool-to-tool call relayed by the mothership: the target sees role "service" and who called. */
export async function relayToolToken(caller: string, target: string) {
  return new SignJWT({ role: "service", team: "service", name: `tool ${caller}` })
    .setProtectedHeader({ alg: "HS256" }).setSubject(`tool:${caller}`).setAudience(target)
    .setIssuedAt().setExpirationTime("2m").sign(toolSecret());
}
