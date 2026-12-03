import { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { requireAuth, SESSION_COOKIE, signSession, type AppEnv } from "../auth.js";
import { audit, findUserByEmail, touchLogin, updateUser, verifyPassword } from "../db.js";
import { env } from "../env.js";
import { toolsFor } from "../registry.js";

export const authRoutes = new Hono<AppEnv>();

authRoutes.post("/auth/login", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const email = String(body.email ?? ""), password = String(body.password ?? "");
  const u = await findUserByEmail(email);
  if (!u || !u.active || !verifyPassword(password, u.password_hash)) {
    await audit(email || "unknown", "auth.login_failed", "mothership");
    return c.json({ error: "Invalid email or password" }, 401);
  }
  setCookie(c, SESSION_COOKIE, await signSession(u.id), {
    httpOnly: true, sameSite: "Lax", path: "/", maxAge: 60 * 60 * 24 * 7, secure: env.cookieSecure,
  });
  await touchLogin(u.id);
  await audit(u.email, "auth.login", "mothership");
  return c.json({ ok: true });
});

authRoutes.post("/auth/logout", (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

authRoutes.get("/me", requireAuth, async (c) => {
  const s = c.get("session");
  const tools = (await toolsFor(s)).map(({ row }) => ({
    id: row.id, name: row.name, processId: row.process_id, icon: row.manifest?.icon ?? "tool", online: row.online,
  }));
  // ENABLED_PROCESSES narrows the app to a few processes (the demo focus): the UI hides pages that would be empty.
  const focus = (process.env.ENABLED_PROCESSES ?? "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
  return c.json({ user: s, tools, focus });
});

authRoutes.post("/me/password", requireAuth, async (c) => {
  const s = c.get("session");
  const p = z.object({ current: z.string(), next: z.string().min(8) }).safeParse(await c.req.json().catch(() => null));
  if (!p.success) return c.json({ error: "New password must be at least 8 characters" }, 400);
  const u = await findUserByEmail(s.email);
  if (!u || !verifyPassword(p.data.current, u.password_hash)) return c.json({ error: "Current password is wrong" }, 400);
  await updateUser(s.id, { password: p.data.next });
  await audit(s.email, "user.password_changed", s.email);
  return c.json({ ok: true });
});
