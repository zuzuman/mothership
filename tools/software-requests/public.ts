// REQ-1 without an account: <MOTHERSHIP_URL>/production/request.html. How open it is, is a setting (req_public_access):
//   open (default)  anyone with a company email address (COMPANY_EMAIL_DOMAIN, plus req_public_domains). Once email
//                   is set up, a request goes in only after the person clicks the link sent to that address, so nobody
//                   can ask in someone else's name; until then it goes straight in, marked "email not checked".
//   link            only with the link finance creates (?t=...), which can be replaced or turned off at any time.
//   off             the form says it is closed.
// The mothership relays /api/public/software-requests/... with a "public" identity that may call only PUBLIC_PATHS.
import type { Hono } from "hono";
import { randomBytes, randomUUID } from "node:crypto";
import { appLink, companyDomain, isEmail, mailConfigured, sendMail } from "../lib/actions/index.js";
import { person } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { readToken, signToken } from "../lib/signed.js";
import { getRecord, putRecord } from "../lib/store.js";

const TOOL = "software-requests";
interface Link { token: string; enabled: boolean; created_by: string; created_at: string }
interface Pending { id: string; body: any; email: string; name: string; created_at: string; used_at?: string; result?: { status: string; message: string } }
export const PUBLIC_PATHS = ["/public/form", "/public/requests", "/public/confirm/*"];

const access = () => String(cfg("req_public_access") ?? "open") as "open" | "link" | "off";
const allowedDomains = () => [companyDomain(), ...String(cfg("req_public_domains") ?? "").split(/[,\s]+/)].map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
async function current(): Promise<Link | null> { return getRecord<Link>(TOOL, "public-link", "current"); }
export const formUrl = (token = "") => appLink(`/production/request.html${token ? `?t=${encodeURIComponent(token)}` : ""}`);
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#222}a{color:#c2410c}</style></head><body>${body}</body></html>`;
const esc = (s: string) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** Why the form may not be used right now, or null. */
async function gate(token: string): Promise<string | null> {
  const a = access();
  if (a === "off") return "The software request form is closed. Ask finance or your manager instead.";
  if (a === "link") { const l = await current(); if (!(l && l.enabled && token && l.token === token)) return "This form opens from the company's request link. Ask finance for the current one."; }
  return null;
}

type Submit = (b: any, user: { sub: string; name: string; team: string; role: string; allowedTools: string[] }) => Promise<any>;
async function send(submit: Submit, b: any, email: string, name: string, checked: boolean) {
  const p = await person(email) ?? await person(name);
  const user = { sub: email, name: p?.name ?? name, team: p?.team ?? String(b.team ?? "unknown"), role: "public", allowedTools: [] };
  const rec = await submit({ ...b, via: "request form (no account)", email_checked: checked, requester_known: Boolean(p) }, user);
  if (rec?.error) return { error: String(rec.error) };
  await sendMail({ to: `${user.name} <${email}>`, subject: `Your software request: ${rec.tool_name} (${rec.status})`, body: `Hi ${user.name.split(" ")[0]},\n\nYou asked for ${rec.tool_name}. ${rec.status === "pending" ? "Finance will look at it and reply." : `It was ${rec.status}.`}\n\n${rec.decision_reason}\n\nLedgerline Finance` }, { process: "REQ-1", ref: rec.id, by: "request form", mode: "auto" });
  const message = rec.status === "pending" ? "Thanks: finance will look at it and email you." : /^(approved|declined)\b/i.test(rec.decision_reason) ? rec.decision_reason : `${rec.status === "approved" ? "Approved" : "Not approved"}: ${rec.decision_reason}`;
  return { status: String(rec.status), message, known_requester: Boolean(p), id: rec.id };
}

export function registerPublic(app: Hono<ToolEnv>, submit: Submit) {
  app.get("/requests/public-link", async (c) => {
    const a = access(), l = await current();
    const url = a === "open" ? formUrl() : a === "link" && l?.enabled ? formUrl(l.token) : "";
    const how = a === "open" ? `Anyone with a ${allowedDomains().map((d) => `@${d}`).join(" or ")} email can use it, no account needed${mailConfigured() ? "; they confirm by clicking a link sent to that address" : ""}.` : a === "link" ? (url ? "Only this exact link works; a new link stops the old one." : "No link yet: create one below.") : "The form is turned off (setting: public request form).";
    return c.json({ access: a, url, how, text: url ? `${url}\n\n${how}` : how, created_by: l?.created_by ?? "", created_at: l?.created_at ?? "" });
  });
  app.post("/requests/public-link", async (c) => {
    const u = c.get("user");
    if (!(u.role === "admin" || (u.team === "finance" && u.role === "lead"))) return c.json({ error: "Only finance leads and admins manage the request link" }, 403);
    const b = await c.req.json().catch(() => ({}));
    const l: Link = b.action === "disable" ? { ...((await current()) ?? { token: "", created_by: u.sub, created_at: new Date().toISOString() }), enabled: false } : { token: randomBytes(18).toString("base64url"), enabled: true, created_by: u.sub, created_at: new Date().toISOString() };
    await putRecord(TOOL, "public-link", "current", l);
    return c.json(l.enabled ? { enabled: true, url: formUrl(l.token), note: access() === "link" ? "" : "The setting 'public request form' is not 'Only with the link', so the plain address works too." } : { enabled: false, url: "" });
  });

  app.get("/public/form", async (c) => {
    const no = await gate(String(c.req.query("t") ?? ""));
    if (no) return c.json({ error: no }, 403);
    return c.json({ company: "Ledgerline", domains: allowedDomains(), confirm: mailConfigured(), intro: "Ask for a tool you need. It is checked at once against what we already pay for; finance decides anything left open. You get the answer by email." });
  });
  app.post("/public/requests", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const no = await gate(String(b.token ?? ""));
    if (no) return c.json({ error: no }, 403);
    if (b.website_url) return c.json({ status: "pending", message: "Thanks." }, 201); // honeypot field: bots fill it, people never see it
    const email = String(b.email ?? "").trim().toLowerCase(), name = String(b.name ?? "").trim();
    if (!name || !isEmail(email)) return c.json({ error: "Your name and your work email are required" }, 400);
    if (!allowedDomains().some((d) => email.endsWith(`@${d}`))) return c.json({ error: `Use your work email (@${allowedDomains().join(", @")})` }, 400);
    if (!String(b.tool_name ?? "").trim() || !String(b.reason ?? "").trim()) return c.json({ error: "Say which tool and what you will use it for" }, 400);
    if (!mailConfigured()) {
      const r = await send(submit, b, email, name, false);
      return "error" in r ? c.json(r, 400) : c.json(r, 201);
    }
    // Prove the address first: only someone who reads that inbox can send a request in its name.
    const pend: Pending = { id: randomUUID(), body: { ...b, email, name }, email, name, created_at: new Date().toISOString() };
    await putRecord(TOOL, "public-pending", pend.id, pend);
    const link = appLink(`/api/public/software-requests/public/confirm/${signToken([pend.id])}`);
    const m = await sendMail({ to: `${name} <${email}>`, subject: `Confirm your software request: ${String(b.tool_name).slice(0, 80)}`, body: `Hi ${name.split(" ")[0]},\n\nClick this link to send your request for ${String(b.tool_name).slice(0, 80)} to finance:\n${link}\n\nThe link works for 2 days. If you did not ask for this, ignore this email.\n\nLedgerline Finance` }, { process: "REQ-1", ref: pend.id, by: "request form", mode: "auto" });
    if (m.status === "failed") return c.json({ error: `We could not email ${email}: ${m.error}` }, 502);
    return c.json({ status: "confirm", message: `Check your inbox: we sent a link to ${email}. Click it to send the request.` }, 201);
  });
  app.get("/public/confirm/:t", async (c) => {
    const t = readToken<[string]>(c.req.param("t"));
    const pend = t ? await getRecord<Pending>(TOOL, "public-pending", t[0]) : null;
    if (!pend) return c.html(page("Link not found", "<h1>This link does not work</h1><p>Send the request again from the form.</p>"), 404);
    if (pend.used_at) return c.html(page("Already sent", `<h1>Already sent</h1><p>${esc(pend.result?.message ?? "Finance has your request.")}</p>`));
    if (Date.now() - Date.parse(pend.created_at) > 2 * 864e5) return c.html(page("Link expired", `<h1>This link has expired</h1><p>Send the request again: <a href="${esc(formUrl())}">the request form</a>.</p>`), 410);
    const r = await send(submit, pend.body, pend.email, pend.name, true);
    if ("error" in r) return c.html(page("Not sent", `<h1>Not sent</h1><p>${esc(r.error ?? "")}</p>`), 400);
    await putRecord(TOOL, "public-pending", pend.id, { ...pend, used_at: new Date().toISOString(), result: { status: r.status, message: r.message } });
    return c.html(page("Request sent", `<h1>Request sent</h1><p>${esc(r.message)}</p><p>A copy is in your inbox.</p>`));
  });
}

export const PUBLIC_CONFIG = [
  { key: "req_public_access", label: "REQ-1: public request form (no account)", type: "select", default: "open", options: [{ value: "open", label: "Anyone with a company email (confirmed by email once email is set up)" }, { value: "link", label: "Only with the link finance creates" }, { value: "off", label: "Off" }] },
  { key: "req_public_domains", label: "REQ-1: public request form: other email domains allowed (comma separated)", type: "text", default: "", help: "Your company domain (COMPANY_EMAIL_DOMAIN) is always allowed." },
];
