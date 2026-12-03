// Tell people something now: Slack DM (or channel), email, and a text for urgent things.
// Channels per tool on its Settings tab: notify_via (slack, email) and notify_sms (never, urgent, always).
// Without Slack or email set up, the message is written to the outbox so you can see what would go.
import { cfg } from "../platform.js";
import { env } from "./http.js";
import { firstTime } from "./log.js";
import { sendMail, type SendResult } from "./mail.js";
import { postSlack, slackConfigured } from "./slack.js";
import { sendSms } from "./sms.js";

export interface Who { name: string; email?: string; phone?: string }
export interface Notice {
  process: string; title: string; text: string;
  /** Path in the app ("/production/customer.html?id=C1030") or a full URL. */
  link?: string;
  to?: Who[];
  /** Slack channel to post to as well, e.g. "#inbound-leads". */
  channel?: string;
  urgent?: boolean;
  ref?: string;
  /** Send only once per key (e.g. "SAL-1:lead:L123"). */
  once?: string;
  by?: string;
}

const list = (v: unknown, d: string[]) => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v.trim() ? v.split(",").map((s) => s.trim()) : d);
/** Full link into the mothership (MOTHERSHIP_URL, default http://localhost:3000). */
export const appLink = (path = "") => (/^https?:/i.test(path) ? path : `${(env("MOTHERSHIP_URL") || "http://localhost:3000").replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`);

export async function notify(n: Notice): Promise<SendResult[]> {
  if (n.once && !(await firstTime(`notify:${n.once}`))) return [];
  const via = new Set(list(cfg("notify_via"), ["slack", "email"]));
  const sms = String(cfg("notify_sms") ?? "urgent");
  const link = n.link ? `\n${appLink(n.link)}` : "";
  const meta = { process: n.process, ref: n.ref ?? n.once ?? "", by: n.by ?? "", mode: "auto" as const };
  const out: SendResult[] = [];
  if (n.channel && via.has("slack")) out.push(await postSlack({ channel: n.channel, text: `*${n.title}*\n${n.text}${link}` }, meta));
  for (const p of n.to ?? []) {
    let reached = false;
    if (via.has("slack") && slackConfigured() && p.email) {
      const r = await postSlack({ toEmail: p.email, toName: p.name, text: `*${n.title}*\n${n.text}${link}` }, meta);
      out.push(r); reached = r.status === "sent";
    }
    if (!reached && via.has("email") && p.email) {
      const r = await sendMail({ to: `${p.name} <${p.email}>`, subject: n.title, body: `${n.text}${link}\n\n(Sent by the Ledgerline operations platform.)` }, meta);
      out.push(r); reached = r.status === "sent" || r.status === "dry-run";
    }
    if (!reached && via.has("slack") && !slackConfigured()) out.push(await postSlack({ toEmail: p.email, toName: p.name, text: `${n.title}\n${n.text}${link}` }, meta));
    if (p.phone && (sms === "always" || (sms === "urgent" && n.urgent))) out.push(await sendSms({ to: p.phone, body: `${n.title}: ${n.text}`.replace(/\s+/g, " ").slice(0, 300) }, meta));
  }
  return out;
}

/** The settings every tool gets for notifications (added to each tool's Settings tab). */
export const NOTIFY_FIELDS = [
  { key: "notify_via", label: "Notify people by", type: "multiselect", options: [{ value: "slack", label: "Slack" }, { value: "email", label: "Email" }], default: ["slack", "email"], help: "Slack first when it is set up, else email. Without either, notifications are files in data/outbox." },
  { key: "notify_sms", label: "Text messages (Twilio)", type: "select", options: [{ value: "urgent", label: "Urgent only" }, { value: "always", label: "Always" }, { value: "never", label: "Never" }], default: "urgent", help: "Needs a mobile number in the people directory." },
];
