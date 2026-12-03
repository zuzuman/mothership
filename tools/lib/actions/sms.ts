// Text messages out through Twilio; the outbox without it.
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM (+15125550100) or TWILIO_MESSAGING_SERVICE_SID
//   SMS_REDIRECT_TO=+1555...  send every text to this number instead (for trying it out)
import { tryOutbox, writeText } from "../outbox.js";
import { api, env, today } from "./http.js";
import { logAction } from "./log.js";
import type { Meta, SendResult } from "./mail.js";

export const smsConfigured = () => Boolean(env("TWILIO_ACCOUNT_SID") && env("TWILIO_AUTH_TOKEN") && (env("TWILIO_FROM") || env("TWILIO_MESSAGING_SERVICE_SID")));
const auth = () => ({ Authorization: `Basic ${Buffer.from(`${env("TWILIO_ACCOUNT_SID")}:${env("TWILIO_AUTH_TOKEN")}`).toString("base64")}` });
export const isPhone = (s: string) => /^\+?[0-9][0-9 ()-]{6,}$/.test(String(s ?? "").trim());
const e164 = (s: string) => { const d = String(s).replace(/[^\d+]/g, ""); return d.startsWith("+") ? d : d.length === 10 ? `+1${d}` : `+${d}`; };

export async function sendSms(m: { to: string; body: string }, meta: Meta): Promise<SendResult> {
  const configured = smsConfigured();
  const done = async (r: Omit<SendResult, "channel">) => {
    await logAction({ process: meta.process, channel: "sms", via: r.via, target: m.to, summary: m.body.slice(0, 140), status: r.status, mode: meta.mode ?? "auto", by: meta.by ?? "", ref: meta.ref ?? "", error: r.error, file: r.file, external_id: r.id });
    return { ...r, channel: "sms", to: m.to };
  };
  if (!isPhone(m.to)) return done({ status: "failed", via: configured ? "twilio" : "outbox", error: `not a phone number: "${m.to}"` });
  const body = m.body.length > 600 ? `${m.body.slice(0, 597)}...` : m.body;
  if (!configured) {
    const out = tryOutbox(() => writeText(today(), `sms-${meta.process}-${(meta.ref || Date.now().toString(36)).replace(/[^\w.-]+/g, "_").slice(0, 50)}.txt`, `To: ${m.to}\n\n${body}\n`));
    return done(out.error ? { status: "failed", via: "outbox", error: out.error } : { status: "dry-run", via: "outbox", file: out.file });
  }
  try {
    const to = env("SMS_REDIRECT_TO") || m.to;
    const r = await api("POST", `https://api.twilio.com/2010-04-01/Accounts/${env("TWILIO_ACCOUNT_SID")}/Messages.json`, {
      headers: auth(),
      form: { To: e164(to), Body: env("SMS_REDIRECT_TO") ? `[for ${m.to}] ${body}` : body, ...(env("TWILIO_MESSAGING_SERVICE_SID") ? { MessagingServiceSid: env("TWILIO_MESSAGING_SERVICE_SID") } : { From: env("TWILIO_FROM") }) },
    });
    return done({ status: "sent", via: "twilio", id: String(r.sid ?? "") });
  } catch (e) {
    return done({ status: "failed", via: "twilio", error: String((e as Error).message ?? e).slice(0, 300) });
  }
}

export const SMS_SYSTEM = {
  name: "SMS (Twilio)",
  configured: smsConfigured,
  needs: "TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (or TWILIO_MESSAGING_SERVICE_SID). Until then texts are files in data/outbox.",
  ping: () => api("GET", `https://api.twilio.com/2010-04-01/Accounts/${env("TWILIO_ACCOUNT_SID")}.json`, { headers: auth() }),
};
