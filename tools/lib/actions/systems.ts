// Write-back to the systems of record: HubSpot, Zendesk, QuickBooks, Stripe.
// A change is made for real only when the system is set up AND its write switch is on:
//   HUBSPOT_WRITE=on  ZENDESK_WRITE=on  QBO_WRITE=on  STRIPE_WRITE=on
// Otherwise (or for records that came from the data room export) the change is appended to
// data/outbox/<day>/<system>-changes.csv, so a person sees exactly what would change. Never throws.
import { hubspot, qboRefresh, quickbooks, stripe, zendesk } from "../data/connectors.js";
import { appendCsv, tryOutbox } from "../outbox.js";
import { api, env, isOn, today } from "./http.js";
import { logAction } from "./log.js";
import type { Meta, SendResult } from "./mail.js";
import { registerSystem } from "./registry.js";

export type Sys = "hubspot" | "zendesk" | "quickbooks" | "stripe";
const SWITCH: Record<Sys, string> = { hubspot: "HUBSPOT_WRITE", zendesk: "ZENDESK_WRITE", quickbooks: "QBO_WRITE", stripe: "STRIPE_WRITE" };
const READY: Record<Sys, () => boolean> = { hubspot: () => hubspot.configured(), zendesk: () => zendesk.configured(), quickbooks: () => quickbooks.configured(), stripe: () => stripe.configured() };
export const writesOn = (s: Sys) => READY[s]() && isOn(SWITCH[s]);
export const whyNotLive = (s: Sys) => (!READY[s]() ? `${s} is not connected` : !isOn(SWITCH[s]) ? `${SWITCH[s]} is off` : "");

/** The id a live system gave a record ("HS-123" -> "123"), or "" for data room records. */
export const liveId = (id: string, prefix: string) => (String(id ?? "").startsWith(prefix) ? String(id).slice(prefix.length) : "");

async function change(sys: Sys, action: string, target: string, payload: unknown, meta: Meta, live: (() => Promise<{ id?: string } | void>) | null): Promise<SendResult> {
  const log = async (r: Omit<SendResult, "channel">) => {
    await logAction({ process: meta.process, channel: sys, via: r.via, target, summary: action, status: r.status, mode: meta.mode ?? "approved", by: meta.by ?? "", ref: meta.ref ?? "", error: r.error, file: r.file, external_id: r.id });
    return { ...r, channel: sys, to: target };
  };
  const why = whyNotLive(sys) || (live ? "" : "the record came from the data room export, not from the live system");
  if (why) {
    const out = tryOutbox(() => appendCsv(today(), `${sys}-changes.csv`, ["at", "process", "action", "target", "payload", "by", "why_not_live"], [[new Date().toISOString(), meta.process, action, target, JSON.stringify(payload), meta.by ?? "", why]]));
    return log(out.error ? { status: "failed", via: "outbox", error: out.error } : { status: "dry-run", via: "outbox", file: out.file, error: "" });
  }
  try {
    const r = await live!();
    return log({ status: "sent", via: sys, id: r && r.id ? String(r.id) : "" });
  } catch (e) {
    return log({ status: "failed", via: sys, error: String((e as Error).message ?? e).slice(0, 400) });
  }
}

// ---------------- HubSpot ----------------
const HS = "https://api.hubapi.com";
const hsH = () => ({ Authorization: `Bearer ${env("HUBSPOT_TOKEN")}` });
async function hsSearch(type: string, prop: string, value: string): Promise<string> {
  const r = await api("POST", `${HS}/crm/v3/objects/${type}/search`, { headers: hsH(), json: { filterGroups: [{ filters: [{ propertyName: prop, operator: "EQ", value }] }], properties: [prop], limit: 1 } });
  return String(r.results?.[0]?.id ?? "");
}
const owners = new Map<string, string>();
async function hsOwner(email?: string): Promise<string> {
  if (!email) return "";
  if (owners.has(email)) return owners.get(email)!;
  const r = await api("GET", `${HS}/crm/v3/owners?email=${encodeURIComponent(email)}&limit=1`, { headers: hsH() });
  const id = String(r.results?.[0]?.id ?? "");
  owners.set(email, id);
  return id;
}
async function hsCreate(type: string, properties: Record<string, unknown>, assoc: Record<string, (string | undefined)[]> = {}) {
  const r = await api("POST", `${HS}/crm/v3/objects/${type}`, { headers: hsH(), json: { properties } });
  for (const [to, ids] of Object.entries(assoc)) for (const id of ids) if (id) await api("PUT", `${HS}/crm/v4/objects/${type}/${r.id}/associations/default/${to}/${id}`, { headers: hsH() });
  return { id: String(r.id) };
}
const assoc = async (a: { contactEmail?: string; dealId?: string; companyName?: string }) => ({
  contacts: [a.contactEmail ? await hsSearch("contacts", "email", a.contactEmail) : ""],
  deals: [a.dealId ? liveId(a.dealId, "HS-") || (/^\d+$/.test(a.dealId) ? a.dealId : "") : ""],
  companies: [a.companyName ? await hsSearch("companies", "name", a.companyName) : ""],
});

export const hubspotWrite = {
  note: (n: { body: string; contactEmail?: string; dealId?: string; companyName?: string }, meta: Meta) =>
    change("hubspot", "add note", n.contactEmail || n.dealId || n.companyName || "", n, meta, async () => hsCreate("notes", { hs_timestamp: Date.now(), hs_note_body: n.body }, await assoc(n))),
  task: (t: { subject: string; body: string; ownerEmail?: string; due?: string; contactEmail?: string; dealId?: string; companyName?: string; priority?: "LOW" | "MEDIUM" | "HIGH" }, meta: Meta) =>
    change("hubspot", "create task", t.ownerEmail || t.contactEmail || t.dealId || "", t, meta, async () => hsCreate("tasks", {
      hs_timestamp: t.due ? new Date(t.due).getTime() : Date.now() + 864e5, hs_task_subject: t.subject, hs_task_body: t.body, hs_task_status: "NOT_STARTED", hs_task_priority: t.priority ?? "MEDIUM",
      ...(t.ownerEmail ? { hubspot_owner_id: await hsOwner(t.ownerEmail) } : {}),
    }, await assoc(t))),
  logEmail: (e: { subject: string; body: string; to: string; from?: string; contactEmail?: string; dealId?: string }, meta: Meta) =>
    change("hubspot", "log email", e.to, { subject: e.subject, to: e.to }, meta, async () => hsCreate("emails", {
      hs_timestamp: Date.now(), hs_email_direction: "EMAIL", hs_email_status: "SENT", hs_email_subject: e.subject, hs_email_text: e.body,
      hs_email_headers: JSON.stringify({ from: { email: e.from ?? "" }, to: [{ email: e.to }] }),
    }, await assoc({ contactEmail: e.contactEmail ?? e.to, dealId: e.dealId }))),
  upsertContact: (c: { email: string; firstname?: string; lastname?: string; company?: string; jobtitle?: string; phone?: string; website?: string; lifecyclestage?: string; hs_lead_status?: string; ownerEmail?: string }, meta: Meta) =>
    change("hubspot", "create or update contact", c.email, c, meta, async () => {
      const { ownerEmail, ...p } = c;
      const properties: Record<string, unknown> = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== ""));
      if (ownerEmail) properties.hubspot_owner_id = await hsOwner(ownerEmail);
      const id = await hsSearch("contacts", "email", c.email);
      if (id) { await api("PATCH", `${HS}/crm/v3/objects/contacts/${id}`, { headers: hsH(), json: { properties } }); return { id }; }
      return hsCreate("contacts", properties);
    }),
  updateDeal: (dealId: string, properties: Record<string, unknown>, meta: Meta) =>
    change("hubspot", "update deal", dealId, properties, meta, liveId(dealId, "HS-") ? async () => { await api("PATCH", `${HS}/crm/v3/objects/deals/${liveId(dealId, "HS-")}`, { headers: hsH(), json: { properties } }); return { id: liveId(dealId, "HS-") }; } : null),
  updateCompany: (name: string, properties: Record<string, unknown>, meta: Meta) =>
    change("hubspot", "update company", name, properties, meta, async () => {
      const id = await hsSearch("companies", "name", name);
      if (!id) throw new Error(`no HubSpot company named "${name}"`);
      await api("PATCH", `${HS}/crm/v3/objects/companies/${id}`, { headers: hsH(), json: { properties } });
      return { id };
    }),
  /** A HubSpot user (a seat) for a person: invited by HubSpot's welcome email. Needs the settings.users.write scope. */
  addUser: (u: { email: string; firstName?: string; lastName?: string }, meta: Meta) =>
    change("hubspot", "add user", u.email, u, meta, async () => {
      const r = await api("POST", `${HS}/settings/v3/users/`, { headers: hsH(), json: { email: u.email, firstName: u.firstName, lastName: u.lastName, sendWelcomeEmail: true } });
      return { id: String(r.id ?? "") };
    }),
  /** Remove a person's HubSpot user (frees the seat; their records stay). */
  removeUser: (email: string, meta: Meta) =>
    change("hubspot", "remove user", email, { email }, meta, async () => { await api("DELETE", `${HS}/settings/v3/users/${encodeURIComponent(email)}?idProperty=EMAIL`, { headers: hsH() }); return { id: email }; }),
  /** A draft blog post in HubSpot CMS (HUBSPOT_BLOG_ID = the blog's content group id). Never published by the tool. */
  blogDraft: (p: { title: string; slug: string; html: string; metaDescription: string }, meta: Meta) =>
    change("hubspot", "create blog draft", p.title, { title: p.title, slug: p.slug, meta: p.metaDescription, chars: p.html.length }, meta, env("HUBSPOT_BLOG_ID") ? async () => {
      const r = await api("POST", `${HS}/cms/v3/blogs/posts`, { headers: hsH(), json: { name: p.title, htmlTitle: p.title, slug: p.slug, postBody: p.html, metaDescription: p.metaDescription, contentGroupId: env("HUBSPOT_BLOG_ID"), state: "DRAFT" } });
      return { id: String(r.id ?? "") };
    } : null),
};

// ---------------- Zendesk ----------------
const zd = (path: string) => `${zendesk.base()}${path}`;
const groups = new Map<string, string>();
async function zdGroup(name?: string) {
  if (!name) return undefined;
  if (!groups.size) for (const g of (await api("GET", zd("/api/v2/groups.json"), { headers: zendesk.auth() })).groups ?? []) groups.set(String(g.name).toLowerCase(), String(g.id));
  return groups.get(name.toLowerCase());
}
export const zendeskWrite = {
  /** Make a person an agent (a paid seat) or back to an end-user (frees the seat; their tickets stay). Matched by email. */
  setRole: (u: { email: string; name: string; role: "agent" | "end-user" }, meta: Meta) =>
    change("zendesk", u.role === "agent" ? "add agent" : "remove agent seat", u.email, u, meta, async () => {
      const r = await api("POST", zd("/api/v2/users/create_or_update.json"), { headers: zendesk.auth(), json: { user: { name: u.name, email: u.email, role: u.role } } });
      return { id: String(r.user?.id ?? "") };
    }),
  /** Tags, priority, assignee, group, status and/or a reply or internal note on one ticket. */
  updateTicket: (ticketId: string, u: { tags?: string[]; priority?: string; assigneeEmail?: string; groupName?: string; status?: string; comment?: { body: string; public: boolean } }, meta: Meta) =>
    change("zendesk", u.comment ? (u.comment.public ? "public reply" : "internal note") : "update ticket", ticketId, u, meta, liveId(ticketId, "T-") ? async () => {
      const group_id = await zdGroup(u.groupName);
      const ticket: Record<string, unknown> = {
        ...(u.tags?.length ? { additional_tags: u.tags } : {}), ...(u.priority ? { priority: u.priority } : {}), ...(u.assigneeEmail ? { assignee_email: u.assigneeEmail } : {}),
        ...(group_id ? { group_id: Number(group_id) } : {}), ...(u.status ? { status: u.status } : {}), ...(u.comment ? { comment: { body: u.comment.body, public: u.comment.public } } : {}),
      };
      await api("PUT", zd(`/api/v2/tickets/${liveId(ticketId, "T-")}.json`), { headers: zendesk.auth(), json: { ticket } });
      return { id: liveId(ticketId, "T-") };
    } : null),
  /** Help centre (Zendesk Guide): update an article's text, or create a draft article (ZENDESK_GUIDE_SECTION_ID). */
  helpArticle: (a: { articleId?: string; title: string; body: string; locale?: string }, meta: Meta) => {
    const locale = a.locale || env("ZENDESK_GUIDE_LOCALE") || "en-us";
    const html = a.body.split(/\n{2,}/).map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>`).join("\n");
    const id = a.articleId ? liveId(a.articleId, "A-") : "";
    if (a.articleId) return change("zendesk", "update help article", `${a.articleId} ${a.title}`, { title: a.title, chars: a.body.length }, meta, id ? async () => {
      await api("PUT", zd(`/api/v2/help_center/articles/${id}/translations/${locale}.json`), { headers: zendesk.auth(), json: { translation: { title: a.title, body: html } } });
      return { id };
    } : null);
    return change("zendesk", "create draft help article", a.title, { title: a.title, chars: a.body.length }, meta, env("ZENDESK_GUIDE_SECTION_ID") ? async () => {
      const r = await api("POST", zd(`/api/v2/help_center/sections/${env("ZENDESK_GUIDE_SECTION_ID")}/articles.json`), { headers: zendesk.auth(), json: { article: { title: a.title, body: html, locale, draft: true, ...(env("ZENDESK_GUIDE_PERMISSION_GROUP_ID") ? { permission_group_id: Number(env("ZENDESK_GUIDE_PERMISSION_GROUP_ID")) } : {}) }, notify_subscribers: false } });
      return { id: String(r.article?.id ?? "") };
    } : null);
  },
  renameOrganization: (name: string, newName: string, meta: Meta) =>
    change("zendesk", "rename organization", name, { newName }, meta, async () => {
      const r = await api("GET", zd(`/api/v2/organizations/search.json?name=${encodeURIComponent(name)}`), { headers: zendesk.auth() });
      const id = r.organizations?.[0]?.id;
      if (!id) throw new Error(`no Zendesk organization named "${name}"`);
      await api("PUT", zd(`/api/v2/organizations/${id}.json`), { headers: zendesk.auth(), json: { organization: { name: newName } } });
      return { id: String(id) };
    }),
};

// ---------------- QuickBooks ----------------
const qEsc = (s: string) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
async function qbQuery(q: string) {
  const r = await api("GET", `${quickbooks.base()}/query?query=${encodeURIComponent(q)}&minorversion=73`, { headers: await quickbooks.token(), onUnauthorized: qboRefresh });
  return r.QueryResponse ?? {};
}
const qbPost = async (entity: string, json: unknown) => api("POST", `${quickbooks.base()}/${entity}?minorversion=73`, { headers: await quickbooks.token(), json, onUnauthorized: qboRefresh });
const accountIds = new Map<string, string>();
async function qbAccount(name: string) {
  if (accountIds.has(name)) return accountIds.get(name)!;
  const a = (await qbQuery(`select Id, Name from Account where Name = '${qEsc(name)}'`)).Account?.[0];
  if (!a) throw new Error(`no QuickBooks account named "${name}" (set the account names on the Finance settings tab)`);
  accountIds.set(name, String(a.Id));
  return String(a.Id);
}
export interface JournalLine { account: string; debit?: number; credit?: number; description?: string }
export const qboWrite = {
  /** One payment applied to one or more invoices (each line: invoice number and the amount applied to it). */
  applyPayment: (p: { lines: { invoice: string; amount: number }[]; total: number; date: string; reference?: string; customer?: string }, meta: Meta) =>
    change("quickbooks", "receive payment", `${p.lines.map((l) => l.invoice).join(", ")}: ${p.total}`, p, meta, async () => {
      const Line = [];
      let customerRef: unknown = null;
      for (const l of p.lines) {
        const inv = (await qbQuery(`select Id, CustomerRef, Balance from Invoice where DocNumber = '${qEsc(l.invoice.replace(/^INV-/i, ""))}'`)).Invoice?.[0];
        if (!inv) throw new Error(`no QuickBooks invoice ${l.invoice}`);
        customerRef ??= inv.CustomerRef;
        Line.push({ Amount: Math.round(l.amount * 100) / 100, LinkedTxn: [{ TxnId: inv.Id, TxnType: "Invoice" }] });
      }
      const r = await qbPost("payment", { CustomerRef: customerRef, TotalAmt: Math.round(p.total * 100) / 100, TxnDate: p.date, ...(p.reference ? { PaymentRefNum: p.reference.slice(0, 21) } : {}), Line });
      return { id: String(r.Payment?.Id ?? "") };
    }),
  journalEntry: (j: { date: string; memo: string; lines: JournalLine[] }, meta: Meta) => {
    const dr = Math.round(j.lines.reduce((s, l) => s + (l.debit ?? 0), 0) * 100), cr = Math.round(j.lines.reduce((s, l) => s + (l.credit ?? 0), 0) * 100);
    if (dr !== cr || !dr) return change("quickbooks", "journal entry (refused: debits and credits differ)", j.memo, j, meta, async () => { throw new Error(`debits $${dr / 100} and credits $${cr / 100} must be equal and above zero`); });
    return change("quickbooks", "journal entry", `${j.date} ${j.memo}`, j, meta, async () => {
      const Line = [];
      for (const l of j.lines) Line.push({ Description: l.description ?? j.memo, Amount: Math.round((l.debit || l.credit || 0) * 100) / 100, DetailType: "JournalEntryLineDetail", JournalEntryLineDetail: { PostingType: l.debit ? "Debit" : "Credit", AccountRef: { value: await qbAccount(l.account) } } });
      const r = await qbPost("journalentry", { TxnDate: j.date, PrivateNote: j.memo.slice(0, 4000), Line });
      return { id: String(r.JournalEntry?.Id ?? "") };
    });
  },
  updateCustomer: (c: { name: string; email?: string; displayName?: string }, meta: Meta) =>
    change("quickbooks", "update customer", c.name, c, meta, async () => {
      const cu = (await qbQuery(`select Id, SyncToken from Customer where DisplayName = '${qEsc(c.name)}'`)).Customer?.[0];
      if (!cu) throw new Error(`no QuickBooks customer named "${c.name}"`);
      const r = await qbPost("customer", { Id: cu.Id, SyncToken: cu.SyncToken, sparse: true, ...(c.email ? { PrimaryEmailAddr: { Address: c.email } } : {}), ...(c.displayName ? { DisplayName: c.displayName } : {}) });
      return { id: String(r.Customer?.Id ?? cu.Id) };
    }),
};

// ---------------- Stripe ----------------
const ST = "https://api.stripe.com/v1";
const stH = () => ({ Authorization: `Bearer ${env("STRIPE_API_KEY")}` });
async function stripeCustomer(q: { customer?: string; email?: string; name?: string }): Promise<string> {
  const tries = [q.customer ? `metadata['customer_id']:'${q.customer}'` : "", q.email ? `email:'${q.email}'` : "", q.name ? `name:'${q.name.replace(/'/g, "\\'")}'` : ""].filter(Boolean);
  for (const t of tries) {
    const r = await api("GET", `${ST}/customers/search?query=${encodeURIComponent(t)}&limit=1`, { headers: stH() });
    if (r.data?.[0]?.id) return String(r.data[0].id);
  }
  throw new Error(`no Stripe customer for ${q.customer || q.email || q.name}`);
}
export const stripeWrite = {
  /** Seats (quantity) and optionally the price of the customer's active subscription; no proration. */
  updateSeats: (s: { customer: string; email?: string; name?: string; seats: number; price?: string }, meta: Meta) =>
    change("stripe", "update seats", `${s.name || s.customer}: ${s.seats} seats`, s, meta, async () => {
      const cus = await stripeCustomer(s);
      const sub = (await api("GET", `${ST}/subscriptions?customer=${cus}&status=active&limit=1`, { headers: stH() })).data?.[0];
      if (!sub) throw new Error("no active subscription");
      const item = sub.items?.data?.[0];
      const r = await api("POST", `${ST}/subscriptions/${sub.id}`, { headers: stH(), form: { "items[0][id]": item.id, "items[0][quantity]": s.seats, ...(s.price ? { "items[0][price]": s.price } : {}), proration_behavior: "none" } });
      return { id: String(r.id ?? sub.id) };
    }),
  updateCustomer: (c: { customer?: string; email?: string; name?: string; newEmail?: string; newName?: string }, meta: Meta) =>
    change("stripe", "update customer", c.name || c.customer || c.email || "", c, meta, async () => {
      const id = await stripeCustomer(c);
      await api("POST", `${ST}/customers/${id}`, { headers: stH(), form: { ...(c.newEmail ? { email: c.newEmail } : {}), ...(c.newName ? { name: c.newName } : {}) } });
      return { id };
    }),
};

for (const s of ["hubspot", "zendesk", "quickbooks", "stripe"] as Sys[]) {
  const label = { hubspot: "HubSpot", zendesk: "Zendesk", quickbooks: "QuickBooks", stripe: "Stripe" }[s];
  const scopes = {
    hubspot: "crm.objects.contacts.write, crm.objects.deals.write, crm.objects.companies.write, content (blog drafts)",
    zendesk: "an agent API token (tickets and organizations)",
    quickbooks: "the com.intuit.quickbooks.accounting scope",
    stripe: "a restricted key with write access to customers and subscriptions",
  }[s];
  registerSystem({ name: `${label} (write back)`, configured: () => writesOn(s), needs: `${SWITCH[s]}=on once ${label} is connected (${scopes}). Until then changes are listed in data/outbox/<day>/${s}-changes.csv.` });
}
