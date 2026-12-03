// Live API connectors, one per system in Ledgerline's tool stack (data room
// docs/tool_stack.md). Each maps its API onto the same canonical rows, and the
// same value vocabulary, as the data room files, so a tool does not care where
// data came from. A connector is used when its credentials are set; when it is
// not set up, or every call fails, the hub reads the data room export instead.
//
//   HubSpot      leads (form fills), deals, deal notes/emails/calls, customer contacts
//   Gong         call notes on deals (merged with HubSpot notes)
//   Zendesk      tickets (+ Guide articles)
//   Intercom     website chat conversations (merged with Zendesk tickets)
//   QuickBooks   invoices, AR ageing, receipts, vendor bills + card expenses (Expensify syncs here),
//                the P&L and balance sheet reports (QBO_REPORTS=off keeps the files)
//   More systems (customers, contracts, NPS, blog, reviews, documents, web analytics): connectors-more.ts and
//   google.ts; the registry of every dataset is sources.ts.
//   Stripe       card and ACH payments, including failed ones
//   Gusto        payroll by department, employees
//   Product      usage export endpoint (the tool stack says there is no product API today: optional)
//
// Times: the data room keeps lead and ticket times in US Central; API times
// (UTC) are converted to DATA_TIMEZONE (default America/Chicago) so business-hour
// SLAs work the same on both. Nothing is ever written back to these systems.
import { AsyncLocalStorage } from "node:async_hooks";
import type {
    Article,
    ArRow,
    BalanceRow,
    Contact,
    DealNote,
    Employee,
    Invoice,
    Lead,
    Opportunity,
    Payment,
    PayrollRow,
    PnlLine,
    Ticket,
    UsageRow,
    VendorBill
} from "./schema.js";
import {CHANNEL, CONTACT_ROLE, LEAD_STATUS, OPP_STAGE, OPP_TYPE, TICKET_CATEGORY, sizeFromBand} from "./schema.js";

const env = (k: string) => process.env[k]?.trim() || "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HTTP JSON with retries: 429 and 5xx wait (Retry-After or backoff) and try again, up to 4 times. 401 refreshes once when it can. */
export async function requestJson(method: "GET" | "POST", url: string, headers: Record<string, string>, body?: unknown, opts: {
    onUnauthorized?: () => Promise<Record<string, string> | null>
} = {}): Promise<any> {
    let h = headers;
    for (let attempt = 0; ; attempt++) {
        const r = await fetch(url, {
            method,
            headers: {Accept: "application/json", ...(body !== undefined ? {"Content-Type": "application/json"} : {}), ...h},
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(30000)
        });
        if (r.ok) return r.json();
        if (r.status === 401 && opts.onUnauthorized && attempt === 0) {
            const fresh = await opts.onUnauthorized();
            if (fresh) {
                h = {...h, ...fresh};
                continue;
            }
        }
        if ((r.status === 429 || r.status >= 500) && attempt < 4) {
            const wait = Number(r.headers.get("retry-after")) * 1000 || 500 * 2 ** attempt;
            await sleep(Math.min(wait, 30000));
            continue;
        }
        throw new Error(`${new URL(url).host} ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
}

export const getJson = (url: string, headers: Record<string, string>, opts: {
    onUnauthorized?: () => Promise<Record<string, string> | null>
} = {}) => requestJson("GET", url, headers, undefined, opts);
export const postJson = (url: string, headers: Record<string, string>, body: unknown) => requestJson("POST", url, headers, body);

/** "Today" for live data: AS_OF when pinned, else the wall clock. */
const today = () => process.env.AS_OF || new Date().toISOString().slice(0, 10);
const toDate = (v: any) => new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v);
const day = (v: any) => {
    if (!v) return "";
    const d = toDate(v);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
};

/** Timestamp in the data room's time zone (US Central unless DATA_TIMEZONE says otherwise): "2026-10-01 05:30:00". */
export function local(v: any): string {
    if (!v) return "";
    const d = toDate(v);
    if (Number.isNaN(d.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: env("DATA_TIMEZONE") || "America/Chicago",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
    }).formatToParts(d);
    const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

const vocab = (map: Record<string, string>, v: unknown) => {
    const s = String(v ?? "").trim();
    return s ? map[s.toLowerCase()] ?? map[s.toLowerCase().replace(/_/g, " ")] ?? s : "";
};
/**
 * Start of the window a connector pulls. During an incremental sync (lib/data/warehouse.ts) the window starts at the
 * last sync instead, so Zendesk tickets, Stripe charges and Gong calls fetch only what changed.
 */
export const syncWindow = new AsyncLocalStorage<Date | null>();
const since = (days: number) => {
    const d = new Date(Date.parse(today()) - days * 864e5), w = syncWindow.getStore();
    return w && w > d ? w : d;
};

// One fetch per object per data load: QuickBooks invoices feed invoices, AR ageing and receipts;
// HubSpot owners and companies feed several datasets. Cleared on every reload (and after a minute).
const memo = new Map<string, { at: number; p: Promise<any> }>();

function once<T>(key: string, f: () => Promise<T>): Promise<T> {
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.p;
    const p = f();
    memo.set(key, {at: Date.now(), p});
    p.catch(() => memo.delete(key));
    return p;
}

export const resetConnectorCache = () => memo.clear();

// ---------- HubSpot (CRM v3, private app token) ----------
const HS_SOURCE: Record<string, string> = {
    ORGANIC_SEARCH: "Organic search",
    PAID_SEARCH: "Paid search",
    PAID_SOCIAL: "Paid social",
    SOCIAL_MEDIA: "Organic social",
    REFERRALS: "Referral",
    DIRECT_TRAFFIC: "Direct",
    EMAIL_MARKETING: "Email",
    OFFLINE: "Events",
    OTHER_CAMPAIGNS: "Other campaigns",
    AI_REFERRALS: "Referral"
};
const HS_LEAD_STATUS: Record<string, string> = {
    NEW: "new",
    OPEN: "working",
    IN_PROGRESS: "working",
    ATTEMPTED_TO_CONTACT: "working",
    CONNECTED: "working",
    OPEN_DEAL: "converted",
    UNQUALIFIED: "disqualified",
    BAD_TIMING: "not_now"
};
// Segment in the sales playbook's terms: under 200 staff to Nick or Leila, 200 and over to Owen or Grace.
const segmentOf = (n: number | null) => (n === null ? "" : n >= 200 ? "200+ staff" : "Under 200 staff");
/** Lead form size band ("50-199"), as the data room's leads carry it. */
const bandOf = (n: number | null) => (n === null ? "" : n < 10 ? "1-9" : n < 20 ? "10-19" : n < 50 ? "20-49" : n < 200 ? "50-199" : n < 500 ? "200-499" : "500+");
const hsAuth = () => ({Authorization: `Bearer ${env("HUBSPOT_TOKEN")}`});
const firstAssoc = (r: any, type: string) => r.associations?.[type]?.results?.[0]?.id as string | undefined;

export const hubspot = {
    name: "HubSpot",
    configured: () => Boolean(env("HUBSPOT_TOKEN")),
    async objects(type: string, properties: string[], extra = ""): Promise<any[]> {
        const out: any[] = [];
        let after = "";
        do {
            const d = await getJson(`https://api.hubapi.com/crm/v3/objects/${type}?limit=100&properties=${properties.join(",")}${extra}${after ? `&after=${after}` : ""}`, hsAuth());
            out.push(...(d.results ?? []));
            after = d.paging?.next?.after ?? "";
        } while (after && out.length < 100000);
        return out;
    },
    /** Stage ids -> labels ("appointmentscheduled" -> "Demo"), owner ids -> names. Loaded once per data load. */
    lookups() {
        return once("hs:lookups", async () => {
            const stages = new Map<string, string>(), owners = new Map<string, string>();
            try {
                const p = await getJson("https://api.hubapi.com/crm/v3/pipelines/deals", hsAuth());
                for (const pl of p.results ?? []) for (const st of pl.stages ?? []) stages.set(st.id, st.label);
            } catch (e) {
                console.warn("[hubspot] pipelines", String(e));
            }
            try {
                let after = "";
                do {
                    const o = await getJson(`https://api.hubapi.com/crm/v3/owners?limit=100${after ? `&after=${after}` : ""}`, hsAuth());
                    for (const x of o.results ?? []) owners.set(String(x.id), `${x.firstName ?? ""} ${x.lastName ?? ""}`.trim() || x.email);
                    after = o.paging?.next?.after ?? "";
                } while (after);
            } catch (e) {
                console.warn("[hubspot] owners", String(e));
            }
            return {
                stage: (id: string) => stages.get(id) ?? id,
                owner: (id: string) => (id ? owners.get(String(id)) ?? id : "")
            };
        });
    },
    /** Companies by id: name, domain, size, whether they are a customer. */
    companies() {
        return once("hs:companies", async () => {
            const m = new Map<string, {
                name: string;
                domain: string;
                employees: number | null;
                industry: string;
                customer: boolean
            }>();
            try {
                for (const c of await this.objects("companies", ["name", "domain", "numberofemployees", "industry", "lifecyclestage"])) {
                    const p = c.properties ?? {};
                    m.set(String(c.id), {
                        name: p.name ?? "",
                        domain: p.domain ?? "",
                        employees: p.numberofemployees ? Number(p.numberofemployees) : null,
                        industry: p.industry ?? "",
                        customer: /customer|evangelist/i.test(p.lifecyclestage ?? "")
                    });
                }
            } catch (e) {
                console.warn("[hubspot] companies", String(e));
            }
            return m;
        });
    },
    /** Leads = contacts that came in through a form, have a lead status or a sales lifecycle stage; not every contact. */
    async leads(): Promise<Lead[]> {
        const L = await this.lookups();
        const rows = await this.objects("contacts", ["email", "firstname", "lastname", "company", "jobtitle", "createdate", "hs_lead_status", "lifecyclestage", "num_conversion_events", "hubspot_owner_id", "message", "hs_analytics_source", "numemployees", "company_size", "industry", "country", "recent_conversion_event_name", "first_conversion_event_name", "hs_sa_first_engagement_date", "disqualification_reason", "hs_analytics_first_url"], "&associations=deals");
        return rows.filter((r) => {
            const p = r.properties ?? {};
            return Number(p.num_conversion_events ?? 0) > 0 || Boolean(p.hs_lead_status) || /^(lead|marketingqualifiedlead|salesqualifiedlead|opportunity)$/i.test(p.lifecyclestage ?? "");
        }).map((r) => {
            const p = r.properties, deal = firstAssoc(r, "deals");
            const status = p.hs_lead_status ? HS_LEAD_STATUS[p.hs_lead_status] ?? vocab(LEAD_STATUS, p.hs_lead_status) : /opportunity|customer/i.test(p.lifecyclestage ?? "") ? "converted" : "new";
            return {
                lead_id: `HS-${r.id}`,
                created_at: local(p.createdate),
                first_name: p.firstname ?? "",
                last_name: p.lastname ?? "",
                email: p.email ?? "",
                company: p.company ?? "",
                job_title: p.jobtitle ?? "",
                company_size: p.numemployees ? Number(p.numemployees) : p.company_size ? sizeFromBand(String(p.company_size)) : null,
                size_band: p.company_size ? String(p.company_size) : bandOf(p.numemployees ? Number(p.numemployees) : null),
                industry: p.industry ?? "",
                source: HS_SOURCE[p.hs_analytics_source] ?? vocab(CHANNEL, p.hs_analytics_source),
                form: p.first_conversion_event_name || p.recent_conversion_event_name || "",
                message: p.message ?? "",
                status,
                owner: L.owner(p.hubspot_owner_id ?? ""),
                first_response_at: local(p.hs_sa_first_engagement_date),
                converted_opportunity_id: deal ? `HS-${deal}` : "",
                country: p.country ?? "",
                // A custom "disqualification reason" property (the SDR's dropdown) when the portal has one.
                disqualified_reason: p.disqualification_reason ?? "", ...({_first_url: p.hs_analytics_first_url ?? ""} as any)
            };
        });
    },
    async opportunities(): Promise<Opportunity[]> {
        const [L, companies] = await Promise.all([this.lookups(), this.companies()]);
        const rows = await this.objects("deals", ["dealname", "amount", "dealstage", "closedate", "createdate", "hubspot_owner_id", "dealtype", "closed_lost_reason", "notes_last_updated", "hs_analytics_source", "competitor", "plan"], "&associations=companies,contacts");
        return rows.map((r) => {
            const p = r.properties, coId = firstAssoc(r, "companies") ?? "", co = companies.get(coId),
                contact = firstAssoc(r, "contacts");
            const type = OPP_TYPE[(p.dealtype ?? "").toLowerCase()] ?? "new",
                stage = vocab(OPP_STAGE, L.stage(p.dealstage ?? ""));
            // A deal belongs to a customer when it is a renewal, it was won, or its company is a customer; a prospect's deal has none.
            const isCustomer = Boolean(co) && (type !== "new" || /won/i.test(stage) || co!.customer);
            return {
                opportunity_id: `HS-${r.id}`,
                account_name: co?.name || p.dealname || "",
                customer_id: isCustomer ? `HS-C${coId}` : "",
                type,
                stage,
                amount: p.amount ? Number(p.amount) : null,
                owner: L.owner(p.hubspot_owner_id ?? ""),
                created_date: day(p.createdate),
                close_date: day(p.closedate),
                original_close_date: "",
                last_activity_date: day(p.notes_last_updated),
                source: type === "new" ? HS_SOURCE[p.hs_analytics_source] ?? vocab(CHANNEL, p.hs_analytics_source) : "Existing customer",
                segment: segmentOf(co?.employees ?? null),
                lost_reason: p.closed_lost_reason ?? "",
                competitor: p.competitor ?? "",
                lead_id: contact ? `HS-${contact}` : "",
                plan: p.plan ?? "",
                prior_arr: null,
                employees: co?.employees ?? null,
                industry: co?.industry ?? "", ...(isCustomer ? {_customer_name: co!.name} : {})
            } as Opportunity;
        });
    },
    /** Notes, logged emails and call notes on deals. */
    async dealNotes(): Promise<DealNote[]> {
        const L = await this.lookups();
        const kinds: [string, string, string[], (p: any) => string][] = [
            ["notes", "note", ["hs_note_body"], (p) => p.hs_note_body],
            ["emails", "email", ["hs_email_subject", "hs_email_text"], (p) => [p.hs_email_subject, p.hs_email_text].filter(Boolean).join("\n\n")],
            ["calls", "call", ["hs_call_title", "hs_call_body"], (p) => [p.hs_call_title, p.hs_call_body].filter(Boolean).join("\n\n")],
        ];
        const out: DealNote[] = [];
        for (const [obj, type, props, text] of kinds) {
            for (const r of await this.objects(obj, [...props, "hs_timestamp", "hubspot_owner_id"], "&associations=deals")) {
                const deal = firstAssoc(r, "deals");
                if (!deal) continue;
                out.push({
                    note_id: `HS-${obj}-${r.id}`,
                    opportunity_id: `HS-${deal}`,
                    date: day(r.properties.hs_timestamp),
                    type,
                    author: L.owner(r.properties.hubspot_owner_id ?? ""),
                    text: String(text(r.properties) ?? "").replace(/<[^>]+>/g, " ").replace(/[ \t]+\n/g, "\n").trim()
                });
            }
        }
        return out;
    },
    /** Contacts at customers (billing, admins, sponsors), not leads. */
    async contacts(): Promise<Contact[]> {
        const companies = await this.companies();
        const rows = await this.objects("contacts", ["email", "firstname", "lastname", "jobtitle", "associatedcompanyid", "lifecyclestage", "notes_last_updated", "hs_email_hard_bounce_reason_enum", "contact_status"]);
        return rows.filter((r) => {
            const p = r.properties ?? {};
            return /customer|evangelist/i.test(p.lifecyclestage ?? "") || Boolean(p.associatedcompanyid && companies.get(p.associatedcompanyid)?.customer);
        }).map((r) => {
            const p = r.properties, co = companies.get(p.associatedcompanyid ?? "");
            return {
                contact_id: `HS-${r.id}`,
                customer_id: p.associatedcompanyid ? `HS-C${p.associatedcompanyid}` : "",
                name: `${p.firstname ?? ""} ${p.lastname ?? ""}`.trim(),
                email: p.email ?? "",
                role: vocab(CONTACT_ROLE, p.jobtitle),
                is_billing_contact: /billing|finance|accounts/i.test(p.jobtitle ?? ""),
                last_activity_date: day(p.notes_last_updated),
                // "left the firm" when the portal says so; a hard bounce usually means the same thing.
                status: /left/i.test(p.contact_status ?? "") ? "left the firm; still on invoice emails" : p.hs_email_hard_bounce_reason_enum ? "email bounces" : "active", ...(co ? {_customer_name: co.name} : {})
            } as Contact;
        });
    },
};

// ---------- Gong (call notes on deals; access key + secret) ----------
export const gong = {
    name: "Gong",
    configured: () => Boolean(env("GONG_ACCESS_KEY") && env("GONG_ACCESS_KEY_SECRET")),
    auth: () => ({Authorization: `Basic ${Buffer.from(`${env("GONG_ACCESS_KEY")}:${env("GONG_ACCESS_KEY_SECRET")}`).toString("base64")}`}),
    base: () => env("GONG_BASE_URL") || "https://api.gong.io",
    /** Gong's call brief and key points, on the HubSpot deal the call is linked to. */
    async dealNotes(): Promise<DealNote[]> {
        const out: DealNote[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 100; page++) {
            const d = await postJson(`${this.base()}/v2/calls/extensive`, this.auth(), {
                filter: {fromDateTime: since(Number(env("GONG_DAYS") || 365)).toISOString()},
                contentSelector: {
                    context: "Extended",
                    exposedFields: {parties: true, content: {brief: true, keyPoints: true}}
                }, ...(cursor ? {cursor} : {})
            });
            for (const c of d.calls ?? []) {
                const deal = (c.context ?? []).flatMap((x: any) => x.objects ?? []).find((o: any) => /deal|opportunity/i.test(o.objectType ?? ""));
                if (!deal) continue;
                const rep = (c.parties ?? []).find((p: any) => p.affiliation === "Internal")?.name ?? "";
                const points = (c.content?.keyPoints ?? []).map((k: any) => `- ${k.text}`).join("\n");
                out.push({
                    note_id: `GONG-${c.metaData?.id}`,
                    opportunity_id: `HS-${deal.objectId}`,
                    date: day(c.metaData?.started),
                    type: "call",
                    author: rep,
                    text: [c.metaData?.title, c.content?.brief, points].filter(Boolean).join("\n\n")
                });
            }
            cursor = d.records?.cursor;
            if (!cursor) break;
        }
        return out;
    },
};

// ---------- Zendesk (Support + Guide, API token) ----------
const ZD_SYSTEM_TAG = /^(web|email|api|closed_by|via_|vip|sla_|merged|voice|chat|zopim|intercom)/;
const zdCategory = (tag: string) => TICKET_CATEGORY[tag.replace(/_/g, " ")] ?? TICKET_CATEGORY[tag.replace(/_/g, "-")] ?? "";
export const zendesk = {
    name: "Zendesk",
    configured: () => Boolean(env("ZENDESK_SUBDOMAIN") && env("ZENDESK_EMAIL") && env("ZENDESK_API_TOKEN")),
    auth: () => ({Authorization: `Basic ${Buffer.from(`${env("ZENDESK_EMAIL")}/token:${env("ZENDESK_API_TOKEN")}`).toString("base64")}`}),
    base: () => `https://${env("ZENDESK_SUBDOMAIN")}.zendesk.com`,
    async groups(): Promise<Map<string, string>> {
        const m = new Map<string, string>();
        try {
            const d = await getJson(`${this.base()}/api/v2/groups.json?per_page=100`, this.auth());
            for (const g of d.groups ?? []) m.set(String(g.id), g.name);
        } catch (e) {
            console.warn("[zendesk] groups", String(e));
        }
        return m;
    },
    async tickets(): Promise<Ticket[]> {
        const groups = await this.groups();
        const out: Ticket[] = [];
        const start = Math.floor(since(Number(env("ZENDESK_DAYS") || 120)).getTime() / 1000);
        let url = `${this.base()}/api/v2/incremental/tickets/cursor.json?start_time=${start}&include=users,organizations,metric_sets`;
        for (let page = 0; url && page < 50; page++) {
            const d = await getJson(url, this.auth());
            const users = new Map((d.users ?? []).map((u: any) => [u.id, u]));
            const orgs = new Map((d.organizations ?? []).map((o: any) => [o.id, o]));
            const metrics = new Map((d.metric_sets ?? []).map((m: any) => [m.ticket_id, m]));
            for (const t of d.tickets ?? []) {
                if (t.status === "deleted") continue;
                const req: any = users.get(t.requester_id) ?? {}, asg: any = users.get(t.assignee_id) ?? {},
                    org: any = orgs.get(t.organization_id) ?? {}, m: any = metrics.get(t.id) ?? {};
                const replyMin = m.reply_time_in_minutes?.calendar;
                // Category = the agent's tag (how_to, billing, bug, account_change) in the data room's words; else the first non-system tag. Untagged stays blank.
                const tags: string[] = t.tags ?? [];
                const tag = tags.find((x) => zdCategory(x)) ?? tags.find((x) => !ZD_SYSTEM_TAG.test(x)) ?? "";
                const via = t.via?.channel ?? "";
                out.push({
                    ticket_id: `T-${t.id}`,
                    customer_id: org.external_id ?? "",
                    created_at: local(t.created_at),
                    requester_email: req.email ?? "",
                    requester_name: req.name ?? "",
                    organization: org.name ?? "",
                    subject: t.subject ?? "",
                    description: t.description ?? "",
                    category: zdCategory(tag) || tag,
                    priority: t.priority ?? "normal",
                    channel: /web|form|api/.test(via) ? "web" : /chat|messag/.test(via) ? "chat" : via,
                    assignee: asg.name ?? "",
                    group: groups.get(String(t.group_id ?? "")) ?? String(t.group_id ?? ""),
                    status: t.status,
                    first_response_at: replyMin != null ? local(new Date(new Date(t.created_at).getTime() + replyMin * 60000)) : "",
                    solved_at: local(m.solved_at),
                    reassignments: m.assignee_stations != null ? Math.max(0, m.assignee_stations - 1) : null,
                    csat: t.satisfaction_rating?.score === "good" ? 5 : t.satisfaction_rating?.score === "bad" ? 1 : null, ...({_customer_name: org.name ?? ""} as any)
                });
            }
            url = d.end_of_stream ? "" : d.after_url;
        }
        return out;
    },
    async articles(): Promise<Article[]> {
        const sections = new Map<string, string>();
        try {
            let u = `${this.base()}/api/v2/help_center/sections.json?per_page=100`;
            while (u) {
                const d = await getJson(u, this.auth());
                for (const s of d.sections ?? []) sections.set(String(s.id), s.name);
                u = d.next_page ?? "";
            }
        } catch (e) {
            console.warn("[zendesk] sections", String(e));
        }
        const out: Article[] = [];
        let url = `${this.base()}/api/v2/help_center/articles.json?per_page=100`;
        while (url) {
            const d = await getJson(url, this.auth());
            for (const a of d.articles ?? []) if (!a.draft) out.push({
                article_id: `A-${a.id}`,
                section: sections.get(String(a.section_id)) ?? String(a.section_id ?? ""),
                title: a.title,
                body: String(a.body ?? "").replace(/<[^>]+>/g, " "),
                last_updated: day(a.edited_at ?? a.updated_at),
                views_30d: null
            });
            url = d.next_page ?? "";
        }
        return out;
    },
};

// ---------- Intercom (website chat; access token) ----------
export const intercom = {
    name: "Intercom",
    configured: () => Boolean(env("INTERCOM_ACCESS_TOKEN")),
    auth: () => ({Authorization: `Bearer ${env("INTERCOM_ACCESS_TOKEN")}`, "Intercom-Version": "2.11"}),
    /** Chat conversations as tickets (channel "chat", untagged: triage classifies them). */
    async tickets(): Promise<Ticket[]> {
        const admins = new Map<string, string>();
        try {
            const a = await getJson("https://api.intercom.io/admins", this.auth());
            for (const x of a.admins ?? []) admins.set(String(x.id), x.name);
        } catch (e) {
            console.warn("[intercom] admins", String(e));
        }
        const out: Ticket[] = [];
        let starting_after: string | undefined;
        for (let page = 0; page < 100; page++) {
            const d = await postJson("https://api.intercom.io/conversations/search", this.auth(), {
                query: {
                    field: "created_at",
                    operator: ">",
                    value: Math.floor(since(Number(env("ZENDESK_DAYS") || 120)).getTime() / 1000)
                }, pagination: {per_page: 150, ...(starting_after ? {starting_after} : {})}
            });
            for (const c of d.conversations ?? []) {
                const a = c.source?.author ?? {}, st = c.statistics ?? {};
                const text = String(c.source?.body ?? "").replace(/<[^>]+>/g, " ").trim();
                out.push({
                    ticket_id: `IC-${c.id}`,
                    customer_id: "",
                    created_at: local(c.created_at),
                    requester_email: a.email ?? "",
                    requester_name: a.name ?? "",
                    organization: "",
                    subject: c.source?.subject || c.title || text.slice(0, 80),
                    description: text,
                    category: "",
                    priority: c.priority === "priority" ? "high" : "normal",
                    channel: "chat",
                    assignee: admins.get(String(c.admin_assignee_id ?? "")) ?? "",
                    group: "",
                    status: c.state === "closed" ? "solved" : c.state === "snoozed" ? "pending" : "open",
                    first_response_at: local(st.first_admin_reply_at),
                    solved_at: c.state === "closed" ? local(st.last_close_at) : "",
                    reassignments: st.count_assignments != null ? Math.max(0, st.count_assignments - 1) : null,
                    csat: c.conversation_rating?.rating ?? null
                });
            }
            starting_after = d.pages?.next?.starting_after;
            if (!starting_after) break;
        }
        return out;
    },
};

// ---------- QuickBooks Online (OAuth 2) ----------
let qboAccess = "";

/** Intuit access tokens last an hour: refresh with QBO_REFRESH_TOKEN + client credentials when set. */
export async function qboRefresh(): Promise<Record<string, string> | null> {
    if (!env("QBO_REFRESH_TOKEN") || !env("QBO_CLIENT_ID") || !env("QBO_CLIENT_SECRET")) return null;
    const r = await fetch("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", {
        method: "POST",
        headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Basic ${Buffer.from(`${env("QBO_CLIENT_ID")}:${env("QBO_CLIENT_SECRET")}`).toString("base64")}`
        },
        body: new URLSearchParams({grant_type: "refresh_token", refresh_token: env("QBO_REFRESH_TOKEN")}),
    });
    if (!r.ok) {
        console.warn("[quickbooks] token refresh failed", r.status);
        return null;
    }
    const t: any = await r.json();
    qboAccess = t.access_token;
    if (t.refresh_token && t.refresh_token !== env("QBO_REFRESH_TOKEN")) {
        process.env.QBO_REFRESH_TOKEN = t.refresh_token;
        console.warn("[quickbooks] Intuit issued a new refresh token: copy it to QBO_REFRESH_TOKEN in .env before the old one expires.");
    }
    return {Authorization: `Bearer ${qboAccess}`};
}

const qboId = (i: any) => (i.DocNumber ? `INV-${String(i.DocNumber).replace(/^INV-/i, "")}` : `QB-${i.Id}`);
const methodOf = (name: string) => (/card|visa|master|amex|stripe/i.test(name) ? "card" : /ach|bank transfer|eft/i.test(name) ? "ach" : /wire/i.test(name) ? "wire" : /check|cheque/i.test(name) ? "check" : name.toLowerCase());
const bucketOf = (dpd: number) => (dpd <= 0 ? "current" : dpd <= 30 ? "1-30" : dpd <= 60 ? "31-60" : dpd <= 90 ? "61-90" : "90+");

export const quickbooks = {
    name: "QuickBooks",
    configured: () => Boolean(env("QBO_REALM_ID") && (env("QBO_ACCESS_TOKEN") || env("QBO_REFRESH_TOKEN"))),
    base: () => `https://${env("QBO_ENV") === "sandbox" ? "sandbox-" : ""}quickbooks.api.intuit.com/v3/company/${env("QBO_REALM_ID")}`,
    async token() {
        if (!qboAccess && !env("QBO_ACCESS_TOKEN")) await qboRefresh();
        return {Authorization: `Bearer ${qboAccess || env("QBO_ACCESS_TOKEN")}`};
    },
    /** Every row of one entity, paged; fetched once per data load however many datasets use it. */
    query(entity: string): Promise<any[]> {
        return once(`qbo:${entity}`, async () => {
            const out: any[] = [];
            for (let start = 1; start < 200000; start += 1000) {
                const q = encodeURIComponent(`select *
                                              from ${entity} STARTPOSITION ${start} MAXRESULTS 1000`);
                const d = await getJson(`${this.base()}/query?query=${q}&minorversion=73`, await this.token(), {onUnauthorized: qboRefresh});
                const rows = d.QueryResponse?.[entity] ?? [];
                out.push(...rows);
                if (rows.length < 1000) break;
            }
            return out;
        });
    },
    async report(name: string, params: Record<string, string>) {
        return getJson(`${this.base()}/reports/${name}?${new URLSearchParams({
            ...params,
            minorversion: "73"
        })}`, await this.token(), {onUnauthorized: qboRefresh});
    },
    async paymentMethods(): Promise<Map<string, string>> {
        const m = new Map<string, string>();
        for (const p of await this.query("PaymentMethod").catch(() => [])) if (p?.Id) m.set(String(p.Id), p.Name ?? "");
        return m;
    },
    async invoices(): Promise<Invoice[]> {
        const asOf = today();
        const methods = await this.paymentMethods();
        // Paid date and method = the last payment applied to the invoice.
        const paidOn = new Map<string, { date: string; method: string }>();
        for (const p of await this.query("Payment").catch(() => [])) {
            for (const line of p.Line ?? []) for (const lt of line.LinkedTxn ?? []) if (lt.TxnType === "Invoice") {
                const prev = paidOn.get(lt.TxnId);
                if (!prev || p.TxnDate > prev.date) paidOn.set(lt.TxnId, {
                    date: p.TxnDate,
                    method: methodOf(methods.get(String(p.PaymentMethodRef?.value ?? "")) ?? p.PaymentMethodRef?.name ?? "")
                });
            }
        }
        return (await this.query("Invoice")).map((i) => {
            const settled = Number(i.Balance) === 0;
            const linked: string[] = (i.LinkedTxn ?? []).map((x: any) => x.TxnType);
            // Closed by a credit memo or journal entry and never paid = written off (the data room's "written_off").
            const writtenOff = settled && linked.length > 0 && !linked.includes("Payment") && linked.some((t) => /CreditMemo|JournalEntry/.test(t));
            const pay = paidOn.get(String(i.Id));
            const implementation = (i.Line ?? []).some((l: any) => /implementation|onboarding|setup/i.test(`${l.SalesItemLineDetail?.ItemRef?.name ?? ""} ${l.Description ?? ""}`));
            return {
                invoice_id: qboId(i), customer_id: `QB-${i.CustomerRef?.value}`, contract_id: "",
                issue_date: i.TxnDate, due_date: i.DueDate, amount: Number(i.TotalAmt),
                status: writtenOff ? "written_off" : settled ? "paid" : i.DueDate < asOf ? "overdue" : "open",
                paid_date: settled && !writtenOff ? pay?.date ?? "" : "", payment_method: pay?.method ?? "",
                type: implementation ? "implementation" : "subscription", customer_name: i.CustomerRef?.name ?? "",
                ...({_customer_name: i.CustomerRef?.name ?? ""} as any),
            };
        });
    },
    /** Customer payments recorded in QuickBooks. Stripe charges synced into QuickBooks are dropped in favour of Stripe's own rows (mergePayments). */
    async receipts(): Promise<Payment[]> {
        const [invoices, methods] = await Promise.all([this.query("Invoice"), this.paymentMethods()]);
        const num = new Map(invoices.map((i) => [String(i.Id), qboId(i)]));
        return (await this.query("Payment")).map((p) => {
            const inv = (p.Line ?? []).flatMap((l: any) => l.LinkedTxn ?? []).find((lt: any) => lt.TxnType === "Invoice");
            const method = methodOf(methods.get(String(p.PaymentMethodRef?.value ?? "")) ?? p.PaymentMethodRef?.name ?? "");
            return {
                payment_id: `QBP-${p.Id}`,
                received_date: p.TxnDate,
                amount: Number(p.TotalAmt),
                source: method === "card" ? "stripe" : "bank",
                status: "succeeded",
                payer_name: p.CustomerRef?.name ?? "",
                reference: `${p.PaymentRefNum ?? ""} ${p.PrivateNote ?? ""}`.trim(),
                invoice_id: inv ? num.get(String(inv.TxnId)) ?? "" : "",
                method,
                applied_date: inv ? p.TxnDate : "", ...({_customer_name: p.CustomerRef?.name ?? ""} as any)
            };
        });
    },
    /** AR ageing as QuickBooks reports it: every invoice with an open balance. */
    async arAging(): Promise<ArRow[]> {
        const asOf = today();
        return (await this.query("Invoice")).filter((i) => Number(i.Balance) > 0).map((i) => {
            const dpd = Math.max(0, Math.round((Date.parse(asOf) - Date.parse(i.DueDate)) / 864e5));
            return {
                invoice_id: qboId(i),
                customer_id: `QB-${i.CustomerRef?.value}`,
                customer_name: i.CustomerRef?.name ?? "",
                issue_date: i.TxnDate,
                due_date: i.DueDate,
                amount_open: Number(i.Balance),
                days_past_due: dpd,
                bucket: bucketOf(dpd),
                status: i.DueDate < asOf ? "overdue" : "open", ...({_customer_name: i.CustomerRef?.name ?? ""} as any)
            };
        });
    },
    /** Vendor bills, plus card and expense purchases (Expensify and the corporate card post here as Purchases). */
    async bills(): Promise<VendorBill[]> {
        const line = (b: any) => b.Line?.find((l: any) => l.AccountBasedExpenseLineDetail)?.AccountBasedExpenseLineDetail ?? {};
        const bills = (await this.query("Bill")).map((b) => ({
            bill_id: `QB-${b.Id}`,
            vendor: b.VendorRef?.name ?? "",
            bill_date: b.TxnDate,
            amount: Number(b.TotalAmt),
            category: line(b).AccountRef?.name ?? "",
            gl_account: line(b).AccountRef?.name ?? "",
            description: b.PrivateNote ?? b.Line?.[0]?.Description ?? "",
            department: b.DepartmentRef?.name ?? line(b).ClassRef?.name ?? ""
        }));
        const purchases = (await this.query("Purchase").catch(() => [])).map((p) => ({
            bill_id: `QBX-${p.Id}`,
            vendor: p.EntityRef?.name ?? "Corporate card",
            bill_date: p.TxnDate,
            amount: Number(p.TotalAmt),
            category: line(p).AccountRef?.name ?? "",
            gl_account: line(p).AccountRef?.name ?? "",
            description: p.PrivateNote ?? "",
            department: p.DepartmentRef?.name ?? line(p).ClassRef?.name ?? ""
        }));
        return [...bills, ...purchases];
    },
};

// QuickBooks reports: the ledger's P&L and balance sheet by month. The data room's P&L is the management P&L,
// built from the ledger: name the GL accounts like its lines (Subscription revenue, Sales payroll...) or switch
// this off with QBO_REPORTS=off to keep the management P&L file.
const reportMonths = (rep: any): string[] => (rep.Columns?.Column ?? []).map((c: any) => (c.MetaData ?? []).find((m: any) => m.Name === "StartDate")?.Value?.slice(0, 7) ?? "");

function reportRows(rows: any[], section: string, out: { section: string; name: string; values: string[] }[]) {
    for (const r of rows ?? []) {
        const head = r.Header?.ColData?.[0]?.value ?? section;
        if (r.Rows?.Row) reportRows(r.Rows.Row, head, out);
        if (r.ColData) out.push({section, name: r.ColData[0]?.value ?? "", values: r.ColData.map((c: any) => c.value)});
        if (r.Summary?.ColData) out.push({
            section: head,
            name: r.Summary.ColData[0]?.value ?? "",
            values: r.Summary.ColData.map((c: any) => c.value)
        });
    }
    return out;
}

export const quickbooksReports = {
    name: "QuickBooks reports",
    // On whenever QuickBooks is set up (QBO_REPORTS=off keeps the management P&L and balance sheet from the files).
    configured: () => quickbooks.configured() && !/^(0|off|false|no)$/i.test(env("QBO_REPORTS")),
    async pnl(): Promise<PnlLine[]> {
        const rep = await quickbooks.report("ProfitAndLoss", {
            start_date: env("QBO_REPORTS_FROM") || "2023-01-01",
            end_date: today(),
            summarize_column_by: "Month",
            accounting_method: "Accrual"
        });
        const months = reportMonths(rep), out: PnlLine[] = [];
        for (const r of reportRows(rep.Rows?.Row ?? [], "", [])) r.values.forEach((v, i) => {
            if (i > 0 && months[i] && v !== "") out.push({
                month: months[i],
                line: r.name,
                amount: Number(v), ...({section: r.section} as any)
            });
        });
        return out;
    },
    async balanceSheet(): Promise<BalanceRow[]> {
        const rep = await quickbooks.report("BalanceSheet", {
            start_date: env("QBO_REPORTS_FROM") || "2023-01-01",
            end_date: today(),
            summarize_column_by: "Month",
            accounting_method: "Accrual"
        });
        const months = reportMonths(rep), rows = reportRows(rep.Rows?.Row ?? [], "", []);
        const pick = (re: RegExp, i: number) => {
            const r = rows.find((x) => re.test(x.name));
            return r && r.values[i] !== "" && r.values[i] !== undefined ? Number(r.values[i]) : null;
        };
        const out: BalanceRow[] = [];
        months.forEach((m, i) => {
            if (i > 0 && m) out.push({
                month: m,
                cash: pick(/^total bank accounts/i, i),
                accounts_receivable: pick(/^total accounts receivable/i, i),
                deferred_revenue: pick(/deferred revenue|unearned/i, i),
                accounts_payable: pick(/^total accounts payable/i, i),
                net_cash_movement: null, ...({
                    other_assets: pick(/^total other (current )?assets/i, i), total_assets: pick(/^total assets/i, i),
                    unapplied_cash_receipts: pick(/unapplied/i, i), accrued_liabilities: pick(/accrued/i, i),
                    total_liabilities: pick(/^total liabilities$/i, i), equity: pick(/^total equity/i, i)
                } as any)
            });
        });
        out.forEach((r, i) => {
            if (i > 0 && r.cash !== null && out[i - 1].cash !== null) r.net_cash_movement = r.cash - (out[i - 1].cash as number);
        });
        return out;
    },
};

// ---------- Stripe (restricted key: read charges, invoices, customers) ----------
export const stripe = {
    name: "Stripe",
    configured: () => Boolean(env("STRIPE_API_KEY")),
    /** Card and ACH charges, failed ones included (FIN-1 must not chase a failed card as if nobody tried). Net of refunds. */
    async payments(): Promise<Payment[]> {
        const out: Payment[] = [];
        let after = "";
        const from = Math.floor(since(Number(env("STRIPE_DAYS") || 1500)).getTime() / 1000);
        for (let page = 0; page < 500; page++) {
            const d = await getJson(`https://api.stripe.com/v1/charges?limit=100&created[gte]=${from}&expand[]=data.invoice&expand[]=data.customer${after ? `&starting_after=${after}` : ""}`, {Authorization: `Bearer ${env("STRIPE_API_KEY")}`});
            for (const ch of d.data ?? []) {
                const inv = typeof ch.invoice === "object" && ch.invoice ? ch.invoice : null,
                    cust = typeof ch.customer === "object" && ch.customer ? ch.customer : null;
                // Ledgerline puts the QuickBooks invoice number on the charge ("Stripe charge INV-20013") or in metadata.
                const invoice_id = String(ch.metadata?.invoice_id || inv?.metadata?.invoice_id || (`${ch.description ?? ""} ${inv?.description ?? ""}`.match(/INV-\d+/i)?.[0] ?? "")).toUpperCase();
                const type = String(ch.payment_method_details?.type ?? "");
                out.push({
                    payment_id: ch.id,
                    received_date: day(ch.created),
                    amount: Math.round(ch.amount - (ch.amount_refunded ?? 0)) / 100,
                    source: "stripe",
                    status: ch.status,
                    payer_name: ch.billing_details?.name || cust?.name || "",
                    reference: `Stripe charge ${invoice_id || ch.description || ""}`.trim(),
                    invoice_id,
                    method: /bank|ach/.test(type) ? "ach" : type || "card",
                    applied_date: invoice_id && ch.status === "succeeded" ? day(ch.created) : "", ...({_customer_name: cust?.name ?? ""} as any)
                });
            }
            if (!d.has_more) break;
            after = d.data.at(-1).id;
        }
        return out;
    },
};

// ---------- Gusto (payroll; OAuth access token + company uuid) ----------
const gustoBase = () => (env("GUSTO_ENV") === "demo" ? "https://api.gusto-demo.com" : "https://api.gusto.com");
const gustoAuth = () => ({
    Authorization: `Bearer ${env("GUSTO_ACCESS_TOKEN")}`,
    "X-Gusto-API-Version": env("GUSTO_API_VERSION") || "2024-04-01"
});
const amt = (v: any) => Number(v ?? 0) || 0;
export const gusto = {
    name: "Gusto",
    configured: () => Boolean(env("GUSTO_ACCESS_TOKEN") && env("GUSTO_COMPANY_UUID")),
    employeesRaw(): Promise<any[]> {
        return once("gusto:employees", async () => {
            const out: any[] = [];
            for (const terminated of [false, true]) for (let page = 1; page < 50; page++) {
                const d = await getJson(`${gustoBase()}/v1/companies/${env("GUSTO_COMPANY_UUID")}/employees?terminated=${terminated}&page=${page}&per=100`, gustoAuth());
                out.push(...(d ?? []));
                if (!d?.length || d.length < 100) break;
            }
            return out;
        });
    },
    async employees(): Promise<Employee[]> {
        const raw = await this.employeesRaw();
        const name = new Map(raw.map((e) => [e.uuid, `${e.first_name} ${e.last_name}`]));
        const PER: Record<string, number> = {Year: 1, Month: 12, Week: 52, Hour: 2080, Paycheck: 26};
        return raw.map((e) => {
            const job = e.jobs?.find((j: any) => j.primary) ?? e.jobs?.[0] ?? {}, comp = job.compensations?.[0] ?? {};
            return {
                employee_id: `G-${e.uuid}`,
                name: `${e.first_name} ${e.last_name}`,
                email: e.work_email ?? e.email ?? "",
                title: job.title ?? "",
                department: e.department ?? "",
                manager_id: name.get(e.manager_uuid) ?? "",
                start_date: job.hire_date ?? "",
                end_date: e.terminations?.[0]?.effective_date ?? "",
                base_salary: comp.rate ? Math.round(Number(comp.rate) * (PER[comp.payment_unit] ?? 1)) : null,
                location: e.work_address?.city ?? ""
            };
        });
    },
    /** Monthly cost per department: gross pay + employer taxes + company benefit contributions, by check date. */
    async payroll(): Promise<PayrollRow[]> {
        const dept = new Map((await this.employeesRaw()).map((e) => [e.uuid, e.department || "Unassigned"]));
        const cost = new Map<string, { cost: number; people: Set<string> }>();
        const thisYear = Number(today().slice(0, 4));
        for (let y = Number((env("GUSTO_FROM") || "2023-01-01").slice(0, 4)); y <= thisYear; y++) {
            const list = await getJson(`${gustoBase()}/v1/companies/${env("GUSTO_COMPANY_UUID")}/payrolls?processed=true&start_date=${y}-01-01&end_date=${y === thisYear ? today() : `${y}-12-31`}`, gustoAuth());
            for (const p of list ?? []) {
                const full = await getJson(`${gustoBase()}/v1/companies/${env("GUSTO_COMPANY_UUID")}/payrolls/${p.payroll_uuid ?? p.uuid}?include=benefits,taxes`, gustoAuth());
                const month = String(full.check_date ?? p.check_date ?? "").slice(0, 7);
                if (!month || month > today().slice(0, 7)) continue;
                for (const ec of full.employee_compensations ?? []) {
                    const employer = (ec.taxes ?? []).filter((t: any) => t.employer).reduce((s: number, t: any) => s + amt(t.amount), 0) + (ec.benefits ?? []).reduce((s: number, b: any) => s + amt(b.company_contribution), 0);
                    const k = `${month}|${dept.get(ec.employee_uuid) ?? "Unassigned"}`;
                    const cur = cost.get(k) ?? {cost: 0, people: new Set<string>()};
                    cur.cost += amt(ec.gross_pay) + employer;
                    cur.people.add(ec.employee_uuid);
                    cost.set(k, cur);
                }
            }
        }
        return [...cost].map(([k, v]) => {
            const [month, department] = k.split("|");
            return {month, department, headcount: v.people.size, total_cost: Math.round(v.cost)};
        }).sort((a, b) => a.month.localeCompare(b.month) || a.department.localeCompare(b.department));
    },
};

// ---------- Product usage ----------
// The tool stack says the admin panel has no API; engineering exports usage_monthly.csv by hand. If an
// internal endpoint is ever added (JSON rows in the export's shape), point PRODUCT_USAGE_URL at it.
export const product = {
    name: "Product",
    configured: () => Boolean(env("PRODUCT_USAGE_URL")),
    async usage(): Promise<UsageRow[]> {
        const rows = await getJson(env("PRODUCT_USAGE_URL"), env("PRODUCT_API_TOKEN") ? {Authorization: `Bearer ${env("PRODUCT_API_TOKEN")}`} : {});
        return (Array.isArray(rows) ? rows : rows.rows ?? rows.data ?? []).map((r: any) => ({
            customer_id: String(r.customer_id ?? ""),
            month: String(r.month ?? "").slice(0, 7),
            seats_purchased: r.seats_purchased ?? r.seats_licensed ?? null,
            active_users: r.active_users ?? null,
            invoices_created: r.invoices_created ?? r.invoices_sent ?? null,
            integrations_connected: r.integrations_connected ?? (r.accounting_integration ? (/^none$/i.test(r.accounting_integration) ? 0 : 1) : null),
            logins: r.logins ?? null,
            feature_requests_higher_plan: r.feature_requests_higher_plan ?? null
        }));
    },
};

type Connector = { name: string; configured: () => boolean };
type Loader = { connector: Connector; load: () => Promise<any[]> };

/** The same event seen by two systems: keep one row. */
const near = (a: string, b: string, days: number) => Boolean(a && b) && Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) <= days * 864e5;

export function mergePayments(parts: { name: string; rows: Payment[] }[]): Payment[] {
    const stripeRows = parts.filter((p) => p.name === "Stripe").flatMap((p) => p.rows);
    const out = [...stripeRows];
    const byInvoice = new Map<string, Payment[]>();
    for (const s of stripeRows) if (s.invoice_id) (byInvoice.get(s.invoice_id) ?? byInvoice.set(s.invoice_id, []).get(s.invoice_id)!).push(s);
    for (const p of parts.filter((x) => x.name !== "Stripe")) for (const r of p.rows) {
        // A Stripe charge recorded again in QuickBooks against the same invoice and amount is one receipt.
        const dup = (byInvoice.get(r.invoice_id) ?? []).some((s) => s.status === "succeeded" && Math.abs((s.amount ?? 0) - (r.amount ?? 0)) < 0.01 && near(s.received_date, r.received_date, 7));
        if (!dup) out.push(r);
    }
    return out;
}

export function mergeTickets(parts: { name: string; rows: Ticket[] }[]): Ticket[] {
    const zd = parts.filter((p) => p.name === "Zendesk").flatMap((p) => p.rows);
    const key = (t: Ticket) => `${t.requester_email.toLowerCase()}|${t.created_at.slice(0, 10)}`;
    const seen = new Set(zd.map(key));
    // A chat handed over to Zendesk is already a Zendesk ticket: keep Intercom-only conversations.
    return [...zd, ...parts.filter((p) => p.name !== "Zendesk").flatMap((p) => p.rows.filter((t) => !t.requester_email || !seen.has(key(t))))];
}

export function mergeNotes(parts: { name: string; rows: DealNote[] }[]): DealNote[] {
    const hs = parts.filter((p) => p.name === "HubSpot").flatMap((p) => p.rows);
    // Gong pushes call summaries into HubSpot when that sync is on: keep Gong's copy only for calls HubSpot lacks.
    const calls = new Set(hs.filter((n) => n.type === "call").map((n) => `${n.opportunity_id}|${n.date}`));
    return [...hs, ...parts.filter((p) => p.name !== "HubSpot").flatMap((p) => p.rows.filter((n) => !calls.has(`${n.opportunity_id}|${n.date}`)))];
}

/**
 * dataset -> live loaders. Every configured loader is called; rows are merged (merge() removes the same
 * event seen in two systems). If every configured loader fails, the hub falls back to the data room file
 * and records why.
 * The rest of the data room (customers, contracts, NPS, blog posts, reviews, documents) is in connectors-more.ts;
 * datasets derived from these rows (ARR bridge, ticket stats, marketing spend, web funnel) in derive.ts.
 * sources.ts combines them.
 */
export const API_SOURCES: Record<string, {
    connectors: Loader[];
    merge?: (parts: { name: string; rows: any[] }[]) => any[]
}> = {
    leads: {connectors: [{connector: hubspot, load: () => hubspot.leads()}]},
    opportunities: {connectors: [{connector: hubspot, load: () => hubspot.opportunities()}]},
    deal_notes: {
        connectors: [{connector: hubspot, load: () => hubspot.dealNotes()}, {
            connector: gong,
            load: () => gong.dealNotes()
        }], merge: mergeNotes
    },
    contacts: {connectors: [{connector: hubspot, load: () => hubspot.contacts()}]},
    tickets: {
        connectors: [{connector: zendesk, load: () => zendesk.tickets()}, {
            connector: intercom,
            load: () => intercom.tickets()
        }], merge: mergeTickets
    },
    articles: {connectors: [{connector: zendesk, load: () => zendesk.articles()}]},
    invoices: {connectors: [{connector: quickbooks, load: () => quickbooks.invoices()}]},
    ar_aging: {connectors: [{connector: quickbooks, load: () => quickbooks.arAging()}]},
    vendor_bills: {connectors: [{connector: quickbooks, load: () => quickbooks.bills()}]},
    payments: {
        connectors: [{connector: stripe, load: () => stripe.payments()}, {
            connector: quickbooks,
            load: () => quickbooks.receipts()
        }], merge: mergePayments
    },
    pnl: {connectors: [{connector: quickbooksReports, load: () => quickbooksReports.pnl()}]},
    balance_sheet: {connectors: [{connector: quickbooksReports, load: () => quickbooksReports.balanceSheet()}]},
    payroll: {connectors: [{connector: gusto, load: () => gusto.payroll()}]},
    employees: {connectors: [{connector: gusto, load: () => gusto.employees()}]},
    usage: {connectors: [{connector: product, load: () => product.usage()}]},
};

/** One cheap request per configured system, for "Test connections" and `npm run connections`. */
export const PING: Record<string, () => Promise<unknown>> = {
    HubSpot: () => getJson("https://api.hubapi.com/crm/v3/objects/contacts?limit=1", hsAuth()),
    Gong: () => getJson(`${gong.base()}/v2/users?limit=1`, gong.auth()),
    Zendesk: () => getJson(`${zendesk.base()}/api/v2/users/me.json`, zendesk.auth()),
    Intercom: () => getJson("https://api.intercom.io/me", intercom.auth()),
    QuickBooks: async () => getJson(`${quickbooks.base()}/companyinfo/${env("QBO_REALM_ID")}?minorversion=73`, await quickbooks.token(), {onUnauthorized: qboRefresh}),
    "QuickBooks reports": () => quickbooks.report("ProfitAndLoss", {
        start_date: `${today().slice(0, 8)}01`,
        end_date: today()
    }),
    Stripe: () => getJson("https://api.stripe.com/v1/balance", {Authorization: `Bearer ${env("STRIPE_API_KEY")}`}),
    Gusto: () => getJson(`${gustoBase()}/v1/companies/${env("GUSTO_COMPANY_UUID")}`, gustoAuth()),
    Product: () => getJson(env("PRODUCT_USAGE_URL"), env("PRODUCT_API_TOKEN") ? {Authorization: `Bearer ${env("PRODUCT_API_TOKEN")}`} : {}),
};

/** What each system needs in platform/.env (shown when it is not set up). */
export const SETUP: Record<string, string> = {
    HubSpot: "HUBSPOT_TOKEN (private app: crm.objects.contacts/companies/deals.read, crm.objects.owners.read, sales-email-read)",
    Gong: "GONG_ACCESS_KEY + GONG_ACCESS_KEY_SECRET (api:calls:read:extended)",
    Zendesk: "ZENDESK_SUBDOMAIN, ZENDESK_EMAIL, ZENDESK_API_TOKEN",
    Intercom: "INTERCOM_ACCESS_TOKEN (read conversations and admins)",
    QuickBooks: "QBO_REALM_ID + QBO_ACCESS_TOKEN, or QBO_REFRESH_TOKEN + QBO_CLIENT_ID + QBO_CLIENT_SECRET",
    "QuickBooks reports": "QuickBooks set up (on by default; QBO_REPORTS=off keeps the management P&L and balance sheet files)",
    Stripe: "STRIPE_API_KEY (restricted key: read charges, invoices, customers, balance)",
    Gusto: "GUSTO_ACCESS_TOKEN + GUSTO_COMPANY_UUID (payrolls:read, employees:read)",
    Product: "PRODUCT_USAGE_URL (+ PRODUCT_API_TOKEN); there is no product API today, so the monthly export is used",
};

export const CONNECTORS = [hubspot, gong, zendesk, intercom, quickbooks, quickbooksReports, stripe, gusto, product];
