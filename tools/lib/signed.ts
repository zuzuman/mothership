// Signed tokens for links in emails (tracked links, unsubscribe, confirm a request): the payload is readable, but a
// changed or made-up token is refused. LINK_SECRET, else TOOL_JWT_SECRET.
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./actions/http.js";

const secret = () => env("LINK_SECRET") || env("TOOL_JWT_SECRET") || "dev-secret-change-me";
const sign = (s: string) => createHmac("sha256", secret()).update(s).digest("base64url").slice(0, 22);
export function signToken(payload: unknown) { const p = Buffer.from(JSON.stringify(payload)).toString("base64url"); return `${p}.${sign(p)}`; }
export function readToken<T = any>(t: string): T | null {
  const [p, sg] = String(t ?? "").split(".");
  if (!p || !sg) return null;
  const want = Buffer.from(sign(p)), got = Buffer.from(sg);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try { return JSON.parse(Buffer.from(p, "base64url").toString()) as T; } catch { return null; }
}
