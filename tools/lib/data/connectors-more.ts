// The rest of the data room, from the systems in the tool stack, so every file in platform/data/room has a
// live source. Each loader returns the same canonical rows (lib/data/schema.ts) as the export it replaces.
//
//   HubSpot         customers (companies), NPS (feedback surveys), blog posts (CMS), deal close-date history
//   Stripe          contracts (subscriptions and their schedules: one row per annual term)
//   G2              reviews of Ledgerline and the five competitors (review syndication API)
//   Notion          company documents (policies, templates, battlecards) when they live in Notion
//   Zendesk         support macros (docs/templates/support_macro.md), help-article votes
//   Google          Analytics (sessions) and Drive (documents): see google.ts
//
// Datasets no system holds as such are derived from the live rows (derive.ts): the ARR bridge from
// contracts, monthly ticket stats from tickets, marketing spend from vendor bills, the web funnel from
// sessions + leads + deals. Nothing is ever written back to these systems.
import { CHANNEL, sizeFromBand, type BlogPost, type Contract, type Customer, type NpsResponse, type Opportunity, type Review } from "./schema.js";
import { getJson, hubspot, zendesk } from "./connectors.js";
import { ga4, normPath, slug, type LiveDoc } from "./google.js";

const env = (k: string) => process.env[k]?.trim() || "";
const today = () => process.env.AS_OF || new Date().toISOString().slice(0, 10);
const day = (v: any) => { if (v === null || v === undefined || v === "") return ""; const d = new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v); return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10); };
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
const hsAuth = () => ({ Authorization: `Bearer ${env("HUBSPOT_TOKEN")}` });
const num = (v: any) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
/** Property names can be changed per account: HUBSPOT_COMPANY_PROPS='{"plan":"subscription_plan"}'. */
const props = (envKey: string, defaults: Record<string, string>): Record<string, string> => { try { return { ...defaults, ...(JSON.parse(env(envKey) || "{}") as Record<string, string>) }; } catch { return defaults; } };

// ---------- HubSpot: customers, NPS, blog posts, deal history ----------
const COMPANY = () => props("HUBSPOT_COMPANY_PROPS", {
  customer_id: "ledgerline_customer_id", plan: "ledgerline_plan", status: "customer_status", signup_date: "hs_lifecyclestage_customer_date",
  churn_date: "churn_date", churn_reason: "churn_reason", seats: "current_seats", acv: "current_arr", renewal_date: "renewal_date",
  billing_frequency: "billing_frequency", payment_method: "payment_method", accounting_integration: "accounting_integration",
});
const HS_CHANNEL: Record<string, string> = { ORGANIC_SEARCH: "Organic search", PAID_SEARCH: "Paid search", PAID_SOCIAL: "Paid social", SOCIAL_MEDIA: "Paid social", REFERRALS: "Referral", DIRECT_TRAFFIC: "Direct", EMAIL_MARKETING: "Email", OFFLINE: "Events", OTHER_CAMPAIGNS: "Outbound" };

export const hubspotMore = {
  name: "HubSpot",
  configured: () => hubspot.configured(),
  /** Customers = companies that are or were customers. Plan, seats, ARR and renewal come from Stripe contracts when HubSpot lacks them (enrich). */
  async customers(): Promise<Customer[]> {
    const P = COMPANY();
    const L = await hubspot.lookups();
    const rows = await hubspot.objects("companies", ["name", "domain", "industry", "country", "numberofemployees", "lifecyclestage", "hubspot_owner_id", "hs_analytics_source", ...Object.values(P)]);
    return rows.filter((r) => {
      const p = r.properties ?? {};
      return Boolean(p[P.customer_id]) || /customer|evangelist/i.test(p.lifecyclestage ?? "") || Boolean(p[P.churn_date]);
    }).map((r) => {
      const p = r.properties ?? {};
      const churned = Boolean(p[P.churn_date]) && p[P.churn_date] <= today();
      return {
        customer_id: p[P.customer_id] || `HS-C${r.id}`, name: p.name ?? "", domain: String(p.domain ?? "").replace(/^www\./, ""), industry: p.industry ?? "",
        employees: num(p.numberofemployees), plan: p[P.plan] ?? "", seats: num(p[P.seats]), acv: num(p[P.acv]),
        start_date: day(p[P.signup_date]), renewal_date: day(p[P.renewal_date]),
        status: String(p[P.status] || (churned ? "churned" : /customer|evangelist/i.test(p.lifecyclestage ?? "") ? "active" : "churned")).toLowerCase(),
        churn_date: day(p[P.churn_date]), owner: L.owner(p.hubspot_owner_id ?? ""), region: p.country ?? "",
        billing_frequency: String(p[P.billing_frequency] ?? "").toLowerCase(), payment_method: String(p[P.payment_method] ?? "").toLowerCase(),
        churn_reason: p[P.churn_reason] ?? "", acquisition_channel: HS_CHANNEL[p.hs_analytics_source] ?? "", accounting_integration: p[P.accounting_integration] ?? "",
      } as Customer;
    });
  },
  /** NPS responses from HubSpot feedback surveys (read-only API). The contact's email links each response to its customer. */
  async nps(): Promise<NpsResponse[]> {
    const rows = await hubspot.objects("feedback_submissions", ["hs_survey_type", "hs_survey_name", "hs_response_value", "hs_value", "hs_rating", "hs_content", "hs_response", "hs_submission_timestamp", "hs_createdate"], "&associations=contacts");
    const nps = rows.filter((r) => /nps/i.test(`${r.properties?.hs_survey_type ?? ""} ${r.properties?.hs_survey_name ?? ""}`));
    const contactIds = [...new Set(nps.map((r) => r.associations?.contacts?.results?.[0]?.id).filter(Boolean))] as string[];
    const email = new Map<string, string>();
    for (let i = 0; i < contactIds.length; i += 100) {
      const d = await hubspotBatchRead("contacts", contactIds.slice(i, i + 100), ["email"]);
      for (const c of d) email.set(String(c.id), c.properties?.email ?? "");
    }
    return nps.map((r) => {
      const p = r.properties ?? {};
      const contact = r.associations?.contacts?.results?.[0]?.id;
      const e = contact ? email.get(String(contact)) ?? "" : "";
      return { response_id: `HS-F${r.id}`, customer_id: "", contact_email: e, survey_date: day(p.hs_submission_timestamp || p.hs_createdate), score: num(p.hs_response_value ?? p.hs_value ?? p.hs_rating), comment: p.hs_content ?? p.hs_response ?? "", ...({ _email: e } as any) };
    });
  },
  /** Blog posts from HubSpot CMS; sessions per post from GA4 (last 90 days), leads = contacts whose first page was the post. */
  async blogPosts(): Promise<BlogPost[]> {
    const out: BlogPost[] = [];
    const tags = new Map<string, string>();
    try { for (const t of await cmsList("https://api.hubapi.com/cms/v3/blogs/tags?limit=100")) tags.set(String(t.id), t.name); } catch (e) { console.warn("[hubspot] blog tags", String(e)); }
    const from = addDays(today(), -90);
    const sessions = ga4.configured() ? await ga4.sessionsByPage(from, today()).catch((e) => { console.warn("[ga4] page sessions", String(e)); return new Map<string, number>(); }) : null;
    const leadsByUrl = new Map<string, number>();
    try {
      for (const c of await hubspot.objects("contacts", ["hs_analytics_first_url", "createdate"], "")) {
        const p = c.properties ?? {};
        if (!p.hs_analytics_first_url || day(p.createdate) < from) continue;
        const k = normPath(p.hs_analytics_first_url);
        leadsByUrl.set(k, (leadsByUrl.get(k) ?? 0) + 1);
      }
    } catch (e) { console.warn("[hubspot] first-page leads", String(e)); }
    for (const b of await cmsList("https://api.hubapi.com/cms/v3/blogs/posts?limit=100&state=PUBLISHED")) {
      const path = normPath(b.url ?? "");
      out.push({ post_id: `HS-B${b.id}`, published_date: day(b.publishDate), title: b.name ?? b.htmlTitle ?? "", sessions: sessions ? sessions.get(path) ?? 0 : null, leads: leadsByUrl.get(path) ?? 0,
        body: String(b.postBody ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), ...({ topic: (b.tagIds ?? []).map((t: any) => tags.get(String(t)) ?? "").filter(Boolean).join(", "), summary: b.metaDescription ?? "" } as any) });
    }
    return out;
  },
  /** Deals with the close date they first had (HubSpot keeps property history), so slipped dates show. */
  async opportunities(): Promise<Opportunity[]> {
    const rows = await hubspot.opportunities();
    const first = new Map<string, string>();
    try {
      let after = "";
      do {
        const d = await getJson(`https://api.hubapi.com/crm/v3/objects/deals?limit=50&propertiesWithHistory=closedate${after ? `&after=${after}` : ""}`, hsAuth());
        for (const r of d.results ?? []) {
          const hist: any[] = r.propertiesWithHistory?.closedate ?? [];
          const oldest = hist.filter((h) => h.value).sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))[0];
          if (oldest) first.set(`HS-${r.id}`, day(oldest.value));
        }
        after = d.paging?.next?.after ?? "";
      } while (after);
    } catch (e) { console.warn("[hubspot] close-date history", String(e)); }
    for (const o of rows) if (!o.original_close_date) o.original_close_date = first.get(o.opportunity_id) ?? o.close_date;
    return rows;
  },
};

async function hubspotBatchRead(type: string, ids: string[], properties: string[]) {
  const r = await fetch(`https://api.hubapi.com/crm/v3/objects/${type}/batch/read`, { method: "POST", headers: { ...hsAuth(), "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ properties, inputs: ids.map((id) => ({ id })) }), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`api.hubapi.com ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return ((await r.json()) as any).results ?? [];
}
async function cmsList(url: string): Promise<any[]> {
  const out: any[] = [];
  let after = "";
  do {
    const d = await getJson(`${url}${after ? `&after=${after}` : ""}`, hsAuth());
    out.push(...(d.results ?? []));
    after = d.paging?.next?.after ?? "";
  } while (after && out.length < 20000);
  return out;
}

// ---------- Stripe: contracts ----------
// Ledgerline bills subscriptions in Stripe: a seat item (plan product: Core, Growth or Enterprise; quantity = seats) and,
// on Enterprise, a platform-fee item. An annual term is a subscription-schedule phase, or the metadata
// term_start/term_end on the subscription, or else the year from each anniversary of the start date.
const stripeAuth = () => ({ Authorization: `Bearer ${env("STRIPE_API_KEY")}` });
async function stripeList(url: string): Promise<any[]> {
  const out: any[] = [];
  let after = "";
  for (let page = 0; page < 500; page++) {
    const d = await getJson(`${url}${url.includes("?") ? "&" : "?"}limit=100${after ? `&starting_after=${after}` : ""}`, stripeAuth());
    out.push(...(d.data ?? []));
    if (!d.has_more || !d.data?.length) break;
    after = d.data.at(-1).id;
  }
  return out;
}
const PLAN = /\b(core|growth|enterprise|starter)\b/i;
const perMonth = (price: any) => {
  const unit = Number(price?.unit_amount ?? 0) / 100, rec = price?.recurring ?? {};
  const n = Number(rec.interval_count ?? 1) || 1;
  return rec.interval === "year" ? unit / (12 * n) : rec.interval === "week" ? (unit * 52) / 12 / n : rec.interval === "day" ? (unit * 365) / 12 / n : unit / n;
};
export const stripeMore = {
  name: "Stripe",
  configured: () => Boolean(env("STRIPE_API_KEY")),
  async contracts(): Promise<Contract[]> {
    const prices = new Map<string, any>();
    for (const p of await stripeList("https://api.stripe.com/v1/prices?expand[]=data.product")) prices.set(p.id, p);
    const subs = await stripeList("https://api.stripe.com/v1/subscriptions?status=all&expand[]=data.customer&expand[]=data.schedule");
    const terms: (Contract & { _customer_name?: string; _email?: string })[] = [];
    for (const s of subs) {
      const cust = typeof s.customer === "object" ? s.customer : { id: s.customer };
      const cid = cust.metadata?.customer_id || cust.metadata?.ledgerline_id || `ST-${cust.id}`;
      const discount = Number(s.discount?.coupon?.percent_off ?? s.discounts?.[0]?.coupon?.percent_off ?? 0) || 0;
      const termOf = (items: { price: any; quantity: number }[], start: string, end: string) => {
        const seat = items.find((i) => PLAN.test(`${i.price?.product?.name ?? ""} ${i.price?.nickname ?? ""} ${i.price?.metadata?.plan ?? ""}`)) ?? items[0];
        const fee = items.filter((i) => i !== seat && /platform/i.test(`${i.price?.product?.name ?? ""} ${i.price?.nickname ?? ""}`)).reduce((t, i) => t + perMonth(i.price) * 12 * (i.quantity || 1), 0);
        const plan = (PLAN.exec(`${seat?.price?.product?.name ?? ""} ${seat?.price?.nickname ?? ""} ${seat?.price?.metadata?.plan ?? ""}`)?.[1] ?? "").replace(/^./, (c) => c.toUpperCase());
        const ppm = Math.round(perMonth(seat?.price) * 100) / 100, seats = seat?.quantity ?? 0;
        const arr = Math.round(seats * ppm * 12 * (1 - discount / 100) + fee);
        terms.push({ contract_id: `ST-${s.id}-${start}`, customer_id: cid, term_start: start, term_end: end, plan, seats, list_price_per_seat: ppm * 12, discount_pct: discount, arr, billing_frequency: "", type: "", platform_fee: fee, prior_arr: null, price_per_seat_month: ppm, _customer_name: cust.name ?? "", _email: cust.email ?? "" });
      };
      const items = (s.items?.data ?? []).map((i: any) => ({ price: prices.get(i.price?.id) ?? i.price, quantity: i.quantity ?? 1 }));
      const phases = typeof s.schedule === "object" && s.schedule ? s.schedule.phases ?? [] : [];
      if (phases.length) {
        for (const ph of phases) termOf((ph.items ?? []).map((i: any) => ({ price: prices.get(typeof i.price === "string" ? i.price : i.price?.id) ?? i.price, quantity: i.quantity ?? 1 })), day(ph.start_date), addDays(day(ph.end_date), -1));
      } else if (s.metadata?.term_start) {
        termOf(items, day(s.metadata.term_start), day(s.metadata.term_end) || addDays(day(s.metadata.term_start), 364));
      } else {
        // One term per year since the start, up to the current one (or the end of a cancelled subscription).
        const start = day(s.start_date), stop = day(s.ended_at) || today();
        for (let y = 0; y < 50; y++) {
          const from = addYears(start, y);
          if (from > stop) break;
          termOf(items, from, addDays(addYears(start, y + 1), -1));
        }
      }
    }
    // Change type per term, as the ARR bridge reads it: first term new, then expansion / contraction / renewal.
    const byCust = new Map<string, typeof terms>();
    for (const t of terms) (byCust.get(t.customer_id) ?? byCust.set(t.customer_id, []).get(t.customer_id)!).push(t);
    for (const list of byCust.values()) {
      list.sort((a, b) => a.term_start.localeCompare(b.term_start));
      list.forEach((t, i) => {
        const prev = list[i - 1];
        t.prior_arr = prev ? prev.arr : null;
        t.type = !prev ? "new" : (t.arr ?? 0) > (prev.arr ?? 0) ? "expansion" : (t.arr ?? 0) < (prev.arr ?? 0) ? "contraction" : "renewal";
      });
    }
    return terms;
  },
};
const addYears = (d: string, n: number) => `${Number(d.slice(0, 4)) + n}${d.slice(4)}`;

// ---------- G2 (review syndication API) ----------
// G2_API_TOKEN and G2_PRODUCTS="Ledgerline=<g2 product id>,Billwright=<id>,...". Competitor reviews need G2's
// syndication or data-solutions access for those products; without it only Ledgerline's own reviews load.
export const g2 = {
  name: "G2",
  configured: () => Boolean(env("G2_API_TOKEN") && env("G2_PRODUCTS")),
  products: () => env("G2_PRODUCTS").split(",").map((x) => x.split("=").map((s) => s.trim())).filter(([n, id]) => n && id) as [string, string][],
  async reviews(): Promise<Review[]> {
    const out: Review[] = [];
    for (const [product, id] of this.products()) {
      let url = `https://data.g2.com/api/2018-01-01/syndication/reviews?api_token=${encodeURIComponent(env("G2_API_TOKEN"))}&filter[product_id]=${encodeURIComponent(id)}&page[size]=100`;
      for (let page = 0; url && page < 200; page++) {
        const d = await getJson(url, { Accept: "application/vnd.api+json" });
        for (const r of d.data ?? []) {
          const a = r.attributes ?? {};
          const answers = Object.values(a.answers ?? {}) as { text?: string; value?: string }[];
          out.push({ review_id: `G2-${r.id}`, date: day(a.published_at || a.submitted_at), product: a.product_name || product, rating: num(a.star_rating), title: a.title ?? "", text: answers.map((x) => String(x.value ?? "")).filter(Boolean).join("\n\n"),
            ...({ reviewer_role: [a.user?.title, a.user?.industry].filter(Boolean).join(", "), firm_size: a.user?.company_segment ?? "" } as any) });
        }
        url = d.links?.next ? (String(d.links.next).includes("api_token=") ? d.links.next : `${d.links.next}&api_token=${encodeURIComponent(env("G2_API_TOKEN"))}`) : "";
      }
    }
    return out;
  },
  ping: async () => { const [, id] = g2.products()[0] ?? []; return getJson(`https://data.g2.com/api/2018-01-01/syndication/reviews?api_token=${encodeURIComponent(env("G2_API_TOKEN"))}&filter[product_id]=${encodeURIComponent(id ?? "")}&page[size]=1`, { Accept: "application/vnd.api+json" }); },
};

// ---------- Notion (documents) ----------
// NOTION_TOKEN (an internal integration) and NOTION_ROOT_PAGE_ID: the page the policies, templates and battlecards
// sit under. Child pages become files; a child page named "Templates" becomes the templates/ folder.
const notionAuth = () => ({ Authorization: `Bearer ${env("NOTION_TOKEN")}`, "Notion-Version": "2022-06-28" });
const rich = (t: any[]) => (t ?? []).map((x) => { const s = x.plain_text ?? ""; const a = x.annotations ?? {}; return a.code ? `\`${s}\`` : a.bold ? `**${s}**` : a.italic ? `*${s}*` : s; }).join("");
async function notionChildren(id: string): Promise<any[]> {
  const out: any[] = [];
  let cursor = "";
  do {
    const d = await getJson(`https://api.notion.com/v1/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`, notionAuth());
    out.push(...(d.results ?? []));
    cursor = d.has_more ? d.next_cursor : "";
  } while (cursor);
  return out;
}
/** Notion blocks as Markdown: headings, paragraphs, lists, quotes, code, dividers and tables. */
export async function notionMarkdown(blocks: any[], depth = 0): Promise<string> {
  const lines: string[] = [];
  let n = 0;
  for (const b of blocks) {
    const t = b.type, v = b[t] ?? {};
    n = t === "numbered_list_item" ? n + 1 : 0;
    const pad = "  ".repeat(depth);
    if (t === "heading_1") lines.push(`# ${rich(v.rich_text)}`);
    else if (t === "heading_2") lines.push(`## ${rich(v.rich_text)}`);
    else if (t === "heading_3") lines.push(`### ${rich(v.rich_text)}`);
    else if (t === "paragraph") lines.push(`${pad}${rich(v.rich_text)}`);
    else if (t === "bulleted_list_item") lines.push(`${pad}- ${rich(v.rich_text)}`);
    else if (t === "numbered_list_item") lines.push(`${pad}${n}. ${rich(v.rich_text)}`);
    else if (t === "quote" || t === "callout") lines.push(`> ${rich(v.rich_text)}`);
    else if (t === "code") lines.push("```" + (v.language ?? ""), rich(v.rich_text), "```");
    else if (t === "divider") lines.push("---");
    else if (t === "table") {
      const rows = await notionChildren(b.id);
      rows.forEach((r, i) => { lines.push(`| ${(r.table_row?.cells ?? []).map((c: any[]) => rich(c)).join(" | ")} |`); if (i === 0) lines.push(`|${(r.table_row?.cells ?? []).map(() => "---").join("|")}|`); });
    }
    if (b.has_children && t !== "table" && t !== "child_page") lines.push(await notionMarkdown(await notionChildren(b.id), depth + 1));
  }
  return lines.join("\n");
}
export const notion = {
  name: "Notion",
  configured: () => Boolean(env("NOTION_TOKEN") && env("NOTION_ROOT_PAGE_ID")),
  async docs(): Promise<LiveDoc[]> {
    const out: LiveDoc[] = [];
    const walk = async (pageId: string, prefix: string, depth: number) => {
      for (const b of await notionChildren(pageId)) {
        if (b.type !== "child_page") continue;
        const title = b.child_page?.title ?? "";
        const kids = await notionChildren(b.id);
        const hasPages = kids.some((k) => k.type === "child_page");
        const text = await notionMarkdown(kids.filter((k) => k.type !== "child_page"));
        if (text.trim()) out.push({ name: `${slug(title)}.md`, path: `${prefix}${slug(title)}.md`, text: `# ${title}\n\n${text}`, updated: day(b.last_edited_time), source: "Notion" });
        if (hasPages && depth < 3) await walk(b.id, `${prefix}${slug(title)}/`, depth + 1);
      }
    };
    await walk(env("NOTION_ROOT_PAGE_ID"), "", 0);
    return out;
  },
  ping: async () => getJson(`https://api.notion.com/v1/pages/${env("NOTION_ROOT_PAGE_ID")}`, notionAuth()),
};

// ---------- Zendesk: support macros and article votes ----------
export const zendeskMore = {
  name: "Zendesk",
  configured: () => zendesk.configured(),
  /** Active macros as the support_macro.md template document. */
  async macroDoc(): Promise<LiveDoc[]> {
    const out: string[] = ["# Support macros", "", "The macros in use today, from Zendesk."];
    let url = `${zendesk.base()}/api/v2/macros.json?active=true&per_page=100`;
    let updated = "";
    while (url) {
      const d = await getJson(url, zendesk.auth());
      for (const m of d.macros ?? []) {
        const body = (m.actions ?? []).filter((a: any) => /comment_value/.test(a.field)).map((a: any) => (Array.isArray(a.value) ? a.value.at(-1) : a.value)).join("\n\n");
        if (!body) continue;
        out.push("", `## ${m.title}`, "", `*Last updated ${day(m.updated_at)}*`, "", String(body).replace(/<[^>]+>/g, " ").trim(), "", "---");
        if (day(m.updated_at) > updated) updated = day(m.updated_at);
      }
      url = d.next_page ?? "";
    }
    return [{ name: "support_macro.md", path: "templates/support_macro.md", text: out.join("\n"), updated, source: "Zendesk" }];
  },
};

/** Lead form size bands ("50-199") from HubSpot's numberofemployees or a band property. */
export const bandOf = (v: string | number | null | undefined) => {
  const n = typeof v === "number" ? v : sizeFromBand(String(v ?? ""));
  if (n === null) return "";
  return n < 10 ? "1-9" : n < 20 ? "10-19" : n < 50 ? "20-49" : n < 200 ? "50-199" : n < 500 ? "200-499" : "500+";
};
export const channelLabel = (code: string) => CHANNEL[String(code ?? "").toLowerCase()] ?? code;
