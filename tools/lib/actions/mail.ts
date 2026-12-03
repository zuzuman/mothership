// Email out: Gmail (Google Workspace), SendGrid, or the outbox (files) when neither is set up.
//
//   Gmail      GMAIL_SENDER=billing@yourco.com and Google credentials with the gmail.send scope:
//              a service account with domain-wide delegation (can send as anyone in your domain, so a
//              reply goes out from the rep's own mailbox), or an OAuth refresh token of the sender.
//   SendGrid   SENDGRID_API_KEY (MAIL_FROM must be a verified sender).
//   Safety     MAIL_DRY_RUN=on writes files only. MAIL_REDIRECT_TO=you@yourco.com sends every email to you
//              instead of the real recipients (they are listed at the top), for trying it with real data.
import { googleConfigured, googleToken, SCOPES } from "../data/google.js";
import { tryOutbox, writeEmail } from "../outbox.js";
import { api, env, isOn, today } from "./http.js";
import { logAction, type ActionStatus } from "./log.js";

export interface Mail {
  to: string | string[]; cc?: string | string[]; bcc?: string | string[];
  subject: string; body: string;
  /** "Name <email>" or an email; default MAIL_FROM. */
  from?: string; replyTo?: string;
  /** Extra headers, e.g. List-Unsubscribe (names of letters and dashes; values on one line). */
  headers?: Record<string, string>;
}
export interface Meta { process: string; ref?: string; by?: string; mode?: "auto" | "approved" | "manual"; /** Outbox file name (dry run). */ file?: string }
export interface SendResult { status: ActionStatus; channel: string; via: string; to?: string; id?: string; file?: string; error?: string }

export const addr = (s: string) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim();
export const isEmail = (s: string) => /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i.test(addr(String(s ?? "")));
export const emails = (v?: string | string[]) => (Array.isArray(v) ? v : String(v ?? "").split(/[,;\n]/)).map((s) => s.trim()).filter(Boolean);
export const companyDomain = () => env("COMPANY_EMAIL_DOMAIN") || "ledgerline.com";
export const defaultFrom = () => env("MAIL_FROM") || `Ledgerline <hello@${companyDomain()}>`;

export function mailProvider(): "gmail" | "sendgrid" | "outbox" {
  const p = env("MAIL_PROVIDER").toLowerCase();
  if (p === "outbox" || isOn("MAIL_DRY_RUN")) return "outbox";
  if ((p === "gmail" || !p) && env("GMAIL_SENDER") && googleConfigured()) return "gmail";
  if ((p === "sendgrid" || !p) && env("SENDGRID_API_KEY")) return "sendgrid";
  return "outbox";
}
export const mailConfigured = () => mailProvider() !== "outbox";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const header = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
/** An RFC 2822 message (plain text, UTF-8, base64 body). */
const safeHeaders = (h?: Record<string, string>) => Object.entries(h ?? {}).filter(([k, v]) => /^[A-Za-z][A-Za-z0-9-]{1,60}$/.test(k) && !/[\r\n]/.test(String(v)));
export function rfc822(m: { from: string; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; replyTo?: string; headers?: Record<string, string> }) {
  const h = [...safeHeaders(m.headers).map(([k, v]) => `${k}: ${v}`), `From: ${m.from}`, `To: ${m.to.join(", ")}`, ...(m.cc.length ? [`Cc: ${m.cc.join(", ")}`] : []), ...(m.bcc.length ? [`Bcc: ${m.bcc.join(", ")}`] : []),
    ...(m.replyTo ? [`Reply-To: ${m.replyTo}`] : []), `Subject: ${header(m.subject)}`, `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64"];
  return `${h.join("\r\n")}\r\n\r\n${b64(m.body.replace(/\r?\n/g, "\r\n")).replace(/.{76}/g, "$&\r\n")}\r\n`;
}
const base64url = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Send one email. Never throws: the result says sent, dry-run (file) or failed (with why). */
export async function sendMail(m: Mail, meta: Meta): Promise<SendResult> {
  let to = emails(m.to), cc = emails(m.cc), bcc = emails(m.bcc);
  const subject = String(m.subject ?? "").trim(), from = m.from || defaultFrom();
  let body = String(m.body ?? "");
  const provider = mailProvider();
  const done = async (r: Omit<SendResult, "channel">) => {
    await logAction({ process: meta.process, channel: "email", via: r.via, target: to.join(", "), summary: subject, status: r.status, mode: meta.mode ?? "approved", by: meta.by ?? "", ref: meta.ref ?? "", error: r.error, file: r.file, external_id: r.id });
    return { ...r, channel: "email", to: to.join(", ") };
  };
  const bad = [...to, ...cc, ...bcc].filter((x) => !isEmail(x));
  if (!to.length) return done({ status: "failed", via: provider, error: "no recipient: add an email address to the To line" });
  if (bad.length) return done({ status: "failed", via: provider, error: `not an email address: ${bad.join(", ")}` });
  if (!subject || !body.trim()) return done({ status: "failed", via: provider, error: "subject or text is empty" });
  const redirect = env("MAIL_REDIRECT_TO");
  if (redirect && provider !== "outbox") {
    body = `[Test send: would have gone to ${to.join(", ")}${cc.length ? `; cc ${cc.join(", ")}` : ""}${bcc.length ? `; bcc ${bcc.join(", ")}` : ""}]\n\n${body}`;
    to = [redirect]; cc = []; bcc = [];
  }
  if (provider === "outbox") {
    const out = tryOutbox(() => writeEmail(today(), (meta.file || `${meta.process}-${meta.ref || subject}`).slice(0, 70), { to: to.join(", "), cc: cc.join(", ") || undefined, subject, body, from }));
    return done(out.error ? { status: "failed", via: "outbox", error: out.error } : { status: "dry-run", via: "outbox", file: out.file, error: "" });
  }
  try {
    if (provider === "gmail") {
      // Domain-wide delegation: send from the person's own mailbox when the From is in the company domain.
      const sa = Boolean(env("GOOGLE_SERVICE_ACCOUNT_JSON"));
      const own = addr(from).toLowerCase().endsWith(`@${companyDomain()}`);
      const subjectUser = sa ? (own ? addr(from) : env("GMAIL_SENDER")) : "";
      const token = await googleToken(SCOPES.gmailSend, subjectUser);
      const raw = base64url(rfc822({ from: sa && !own ? env("GMAIL_SENDER") : from, to, cc, bcc, subject, body, replyTo: m.replyTo, headers: m.headers }));
      const r = await api("POST", "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { headers: { Authorization: `Bearer ${token}` }, json: { raw } });
      return done({ status: "sent", via: "gmail", id: String(r.id ?? "") });
    }
    const name = /^(.*)<[^>]+>$/.exec(from)?.[1]?.trim().replace(/^"|"$/g, "");
    const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${env("SENDGRID_API_KEY")}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: to.map((email) => ({ email: addr(email) })), ...(cc.length ? { cc: cc.map((email) => ({ email: addr(email) })) } : {}), ...(bcc.length ? { bcc: bcc.map((email) => ({ email: addr(email) })) } : {}) }],
        from: { email: addr(from), ...(name ? { name } : {}) }, ...(m.replyTo ? { reply_to: { email: addr(m.replyTo) } } : {}),
        subject, content: [{ type: "text/plain", value: body }],
        ...(safeHeaders(m.headers).length ? { headers: Object.fromEntries(safeHeaders(m.headers)) } : {}),
        // Comes back on every event of the Event Webhook, so opens, clicks and bounces can be matched to what was sent.
        ...(meta.ref ? { custom_args: { process: meta.process, ref: String(meta.ref).slice(0, 200) } } : {}),
      }),
    });
    if (!r.ok) throw new Error(`api.sendgrid.com ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return done({ status: "sent", via: "sendgrid", id: r.headers.get("x-message-id") ?? "" });
  } catch (e) {
    return done({ status: "failed", via: provider, error: String((e as Error).message ?? e).slice(0, 400) });
  }
}

export const MAIL_SYSTEM = {
  name: "Email (Gmail or SendGrid)",
  configured: mailConfigured,
  needs: "GMAIL_SENDER + Google credentials with the gmail.send scope, or SENDGRID_API_KEY + MAIL_FROM. Until then emails are files in data/outbox.",
  ping: async () => {
    if (mailProvider() === "gmail") return googleToken(SCOPES.gmailSend, env("GOOGLE_SERVICE_ACCOUNT_JSON") ? env("GMAIL_SENDER") : "");
    return api("GET", "https://api.sendgrid.com/v3/scopes", { headers: { Authorization: `Bearer ${env("SENDGRID_API_KEY")}` } });
  },
};
