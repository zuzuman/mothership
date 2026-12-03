// Slack out: a bot token (DMs to a person by their email, posts to channels) or an incoming webhook
// (one channel). Without either, messages are written to the outbox.
//   SLACK_BOT_TOKEN=xoxb-...      scopes chat:write, chat:write.public, users:read.email, im:write
//   SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
//   SLACK_REDIRECT_CHANNEL=#test  send everything there instead (for trying it out)
import { tryOutbox, writeText } from "../outbox.js";
import { api, env, today } from "./http.js";
import { logAction } from "./log.js";
import type { Meta, SendResult } from "./mail.js";

export const slackMode = (): "bot" | "webhook" | "outbox" => (env("SLACK_BOT_TOKEN") ? "bot" : env("SLACK_WEBHOOK_URL") ? "webhook" : "outbox");
export const slackConfigured = () => slackMode() !== "outbox";

async function slackCall(method: string, body: Record<string, unknown>) {
  const r = await api("POST", `https://slack.com/api/${method}`, { headers: { Authorization: `Bearer ${env("SLACK_BOT_TOKEN")}` }, json: body });
  if (!r.ok) throw new Error(`slack ${method}: ${r.error ?? "failed"}`);
  return r;
}
const userIds = new Map<string, string>();
async function userIdByEmail(email: string) {
  if (userIds.has(email)) return userIds.get(email)!;
  const r = await api("GET", `https://slack.com/api/users.lookupByEmail?email=${encodeURIComponent(email)}`, { headers: { Authorization: `Bearer ${env("SLACK_BOT_TOKEN")}` } });
  if (!r.ok) throw new Error(`slack users.lookupByEmail ${email}: ${r.error ?? "not found"}`);
  userIds.set(email, r.user.id);
  return String(r.user.id);
}

/** Post to a channel ("#inbound-leads") or DM a person (toEmail). Never throws. */
export async function postSlack(m: { channel?: string; toEmail?: string; toName?: string; text: string }, meta: Meta): Promise<SendResult> {
  const mode = slackMode();
  const target = m.toEmail ? `${m.toName ? `${m.toName} ` : ""}<${m.toEmail}>` : m.channel || env("SLACK_DEFAULT_CHANNEL") || "#general";
  const done = async (r: Omit<SendResult, "channel">) => {
    await logAction({ process: meta.process, channel: "slack", via: r.via, target, summary: m.text.split("\n")[0].slice(0, 140), status: r.status, mode: meta.mode ?? "auto", by: meta.by ?? "", ref: meta.ref ?? "", error: r.error, file: r.file, external_id: r.id });
    return { ...r, channel: "slack", to: target };
  };
  if (!m.text.trim()) return done({ status: "failed", via: mode, error: "empty message" });
  if (mode === "outbox") {
    const out = tryOutbox(() => writeText(today(), `slack-${meta.process}-${(meta.ref || Date.now().toString(36)).replace(/[^\w.-]+/g, "_").slice(0, 50)}.txt`, `To: ${target}\n\n${m.text}\n`));
    return done(out.error ? { status: "failed", via: "outbox", error: out.error } : { status: "dry-run", via: "outbox", file: out.file });
  }
  const redirect = env("SLACK_REDIRECT_CHANNEL");
  const text = redirect ? `[Test: for ${target}]\n${m.text}` : m.text;
  try {
    if (mode === "webhook") {
      const r = await fetch(env("SLACK_WEBHOOK_URL"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: m.toEmail && !redirect ? `${m.toName ?? m.toEmail}: ${text}` : text }), signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`slack webhook ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return done({ status: "sent", via: "slack webhook" });
    }
    const channel = redirect || (m.toEmail ? await userIdByEmail(m.toEmail) : target);
    const r = await slackCall("chat.postMessage", { channel, text, unfurl_links: false, unfurl_media: false });
    return done({ status: "sent", via: "slack bot", id: String(r.ts ?? "") });
  } catch (e) {
    return done({ status: "failed", via: mode, error: String((e as Error).message ?? e).slice(0, 300) });
  }
}

export const SLACK_SYSTEM = {
  name: "Slack",
  configured: slackConfigured,
  needs: "SLACK_BOT_TOKEN (chat:write, chat:write.public, users:read.email) or SLACK_WEBHOOK_URL. Until then messages are files in data/outbox.",
  ping: () => (slackMode() === "bot" ? slackCall("auth.test", {}) : Promise.resolve({ ok: true, note: "webhooks cannot be tested without posting" })),
};
