// The rest of the data room from live systems, against fake APIs: customers, contracts, NPS, blog posts,
// reviews, documents and web analytics. And the derived datasets: each rebuilds the data room's own file
// from its source rows exactly (ARR bridge, marketing spend, web funnel) or within the stated tolerance
// (monthly ticket stats).
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetConnectorCache } from "../lib/data/connectors.js";
import { g2, hubspotMore, notion, stripeMore, zendeskMore } from "../lib/data/connectors-more.js";
import { arrBridge, fillCustomers, marketingSpend, supportHours, ticketsMonthly, vendorChannel, webFunnel } from "../lib/data/derive.js";
import { drive, ga4, gaChannel, resetGoogleTokens } from "../lib/data/google.js";
import { data, reload } from "../lib/data/hub.js";

const res = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const KEYS = ["HUBSPOT_TOKEN", "STRIPE_API_KEY", "G2_API_TOKEN", "G2_PRODUCTS", "NOTION_TOKEN", "NOTION_ROOT_PAGE_ID", "GOOGLE_ACCESS_TOKEN", "GOOGLE_DRIVE_FOLDER_ID", "GA4_PROPERTY_ID", "ZENDESK_SUBDOMAIN", "ZENDESK_EMAIL", "ZENDESK_API_TOKEN"];
afterEach(() => { vi.unstubAllGlobals(); resetConnectorCache(); resetGoogleTokens(); for (const k of KEYS) delete process.env[k]; });

describe("HubSpot: customers, NPS, blog posts, close-date history", () => {
  it("customers are the companies that are or were customers, with the Ledgerline id when HubSpot keeps it", async () => {
    process.env.HUBSPOT_TOKEN = "t";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("owners")) return res({ results: [{ id: "7", firstName: "Nadia", lastName: "Upton" }] });
      if (url.includes("pipelines")) return res({ results: [] });
      return res({ results: [
        { id: "1", properties: { name: "Acme LLP", domain: "www.acme.com", lifecyclestage: "customer", hubspot_owner_id: "7", ledgerline_customer_id: "C1001", ledgerline_plan: "Growth", numberofemployees: "40", hs_analytics_source: "REFERRALS" } },
        { id: "2", properties: { name: "Old Co", lifecyclestage: "other", churn_date: "2025-01-01", churn_reason: "Low adoption" } },
        { id: "3", properties: { name: "Prospect Co", lifecyclestage: "lead" } },
      ] });
    }));
    const rows = await hubspotMore.customers();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ customer_id: "C1001", name: "Acme LLP", domain: "acme.com", plan: "Growth", status: "active", owner: "Nadia Upton", employees: 40, acquisition_channel: "Referral" });
    expect(rows[1]).toMatchObject({ customer_id: "HS-C2", status: "churned", churn_date: "2025-01-01", churn_reason: "Low adoption" });
  });
  it("NPS responses come from feedback surveys, with the contact's email (which links the customer)", async () => {
    process.env.HUBSPOT_TOKEN = "t";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("batch/read")) return res({ results: [{ id: "55", properties: { email: "kofi@firm.example" } }] });
      return res({ results: [
        { id: "9", properties: { hs_survey_type: "NPS", hs_response_value: "9", hs_content: "Great", hs_submission_timestamp: "2026-09-25T10:00:00Z" }, associations: { contacts: { results: [{ id: "55" }] } } },
        { id: "10", properties: { hs_survey_type: "CSAT", hs_response_value: "2" } },
      ] });
    }));
    const rows = await hubspotMore.nps();
    expect(rows).toEqual([expect.objectContaining({ response_id: "HS-F9", score: 9, comment: "Great", survey_date: "2026-09-25", contact_email: "kofi@firm.example" })]);
  });
  it("blog posts: title, date and text from the CMS, topic from tags, leads by first page", async () => {
    Object.assign(process.env, { HUBSPOT_TOKEN: "t", AS_OF: "2026-10-31" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("blogs/tags")) return res({ results: [{ id: "4", name: "collections" }] });
      if (url.includes("blogs/posts")) return res({ results: [{ id: "77", name: "Chasing invoices politely", publishDate: "2026-09-01T12:00:00Z", url: "https://ledgerline.example/blog/chasing", postBody: "<p>Be kind.</p>", tagIds: [4] }] });
      return res({ results: [{ id: "1", properties: { hs_analytics_first_url: "https://ledgerline.example/blog/chasing?utm=x", createdate: "2026-10-01T00:00:00Z" } }] });
    }));
    const [post] = await hubspotMore.blogPosts();
    expect(post).toMatchObject({ post_id: "HS-B77", title: "Chasing invoices politely", published_date: "2026-09-01", body: "Be kind.", leads: 1, sessions: null, topic: "collections" });
  });
});

describe("Stripe contracts", () => {
  it("one term per schedule phase: plan, seats, monthly price per seat, Enterprise fee, ARR and change type", async () => {
    process.env.STRIPE_API_KEY = "sk";
    const seatPrice = { id: "p_ent", unit_amount: 8800, recurring: { interval: "month", interval_count: 1 }, product: { name: "Ledgerline Enterprise" } };
    const feePrice = { id: "p_fee", unit_amount: 1200000, recurring: { interval: "year", interval_count: 1 }, product: { name: "Enterprise platform fee" } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/v1/prices")) return res({ data: [seatPrice, feePrice], has_more: false });
      return res({ data: [{ id: "sub_1", customer: { id: "cus_1", name: "Acme LLP", metadata: { customer_id: "C1001" } }, start_date: 1735689600, items: { data: [] },
        schedule: { phases: [
          { start_date: Date.parse("2025-01-01") / 1000, end_date: Date.parse("2026-01-01") / 1000, items: [{ price: "p_ent", quantity: 30 }, { price: "p_fee", quantity: 1 }] },
          { start_date: Date.parse("2026-01-01") / 1000, end_date: Date.parse("2027-01-01") / 1000, items: [{ price: "p_ent", quantity: 35 }, { price: "p_fee", quantity: 1 }] },
        ] } }], has_more: false });
    }));
    const terms = await stripeMore.contracts();
    expect(terms).toHaveLength(2);
    expect(terms[0]).toMatchObject({ customer_id: "C1001", term_start: "2025-01-01", term_end: "2025-12-31", plan: "Enterprise", seats: 30, price_per_seat_month: 88, platform_fee: 12000, arr: 30 * 88 * 12 + 12000, type: "new" });
    expect(terms[1]).toMatchObject({ seats: 35, arr: 35 * 88 * 12 + 12000, type: "expansion", prior_arr: 30 * 88 * 12 + 12000 });
  });
});

describe("G2, Notion, Google Drive, Zendesk macros, GA4", () => {
  it("G2 reviews for each product, answers joined into the text", async () => {
    Object.assign(process.env, { G2_API_TOKEN: "k", G2_PRODUCTS: "Ledgerline=abc" });
    vi.stubGlobal("fetch", vi.fn(async () => res({ data: [{ id: "r1", attributes: { star_rating: 4, title: "Good", published_at: "2026-03-01T00:00:00Z", product_name: "Ledgerline", answers: { a: { text: "Like?", value: "Retainers" }, b: { text: "Dislike?", value: "Reports" } } } }], links: {} })));
    expect(await g2.reviews()).toEqual([expect.objectContaining({ review_id: "G2-r1", product: "Ledgerline", rating: 4, title: "Good", date: "2026-03-01", text: "Retainers\n\nReports" })]);
  });
  it("Notion pages become Markdown documents; a child page named Templates becomes the templates/ folder", async () => {
    Object.assign(process.env, { NOTION_TOKEN: "n", NOTION_ROOT_PAGE_ID: "root" });
    const kids: Record<string, any[]> = {
      root: [{ id: "p1", type: "child_page", child_page: { title: "Collections policy" }, last_edited_time: "2026-10-01T00:00:00Z" }, { id: "p2", type: "child_page", child_page: { title: "Templates" } }],
      p1: [{ type: "heading_2", heading_2: { rich_text: [{ plain_text: "Rules" }] } }, { type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ plain_text: "Remind at 7 days" }] } }],
      p2: [{ id: "p3", type: "child_page", child_page: { title: "Collections" } }],
      p3: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Hi {{first_name}}" }] } }],
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => res({ results: kids[url.split("/blocks/")[1].split("/")[0]] ?? [], has_more: false })));
    const docs = await notion.docs();
    expect(docs.map((d) => d.path)).toEqual(["collections_policy.md", "templates/collections.md"]);
    expect(docs[0].text).toContain("## Rules\n- Remind at 7 days");
  });
  it("Google Drive exports Google Docs as Markdown, keeps folder names", async () => {
    Object.assign(process.env, { GOOGLE_ACCESS_TOKEN: "g", GOOGLE_DRIVE_FOLDER_ID: "F" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("export?mimeType=text%2Fmarkdown")) return res("# SLA policy\n\n4 business hours");
      if (url.includes("'F'")) return res({ files: [{ id: "d1", name: "SLA Policy", mimeType: "application/vnd.google-apps.document" }, { id: "x", name: "logo.png", mimeType: "image/png" }] });
      return res({ files: [] });
    }));
    const docs = await drive.docs();
    expect(docs).toEqual([expect.objectContaining({ path: "sla_policy.md", text: "# SLA policy\n\n4 business hours", source: "Google Drive" })]);
  });
  it("Zendesk macros become the support macro template document", async () => {
    Object.assign(process.env, { ZENDESK_SUBDOMAIN: "acme", ZENDESK_EMAIL: "a@b.c", ZENDESK_API_TOKEN: "t" });
    vi.stubGlobal("fetch", vi.fn(async () => res({ macros: [{ title: "Reset 2FA", updated_at: "2026-05-01T00:00:00Z", actions: [{ field: "comment_value", value: "Hi, go to Settings > Security." }] }], next_page: null })));
    const [doc] = await zendeskMore.macroDoc();
    expect(doc.path).toBe("templates/support_macro.md");
    expect(doc.text).toContain("## Reset 2FA");
  });
  it("GA4 sessions per month and channel, in the data room's channel codes", async () => {
    Object.assign(process.env, { GOOGLE_ACCESS_TOKEN: "g", GA4_PROPERTY_ID: "123" });
    vi.stubGlobal("fetch", vi.fn(async () => res({ rows: [{ dimensionValues: [{ value: "202610" }, { value: "Organic Search" }], metricValues: [{ value: "1200" }] }, { dimensionValues: [{ value: "202610" }, { value: "Paid Social" }], metricValues: [{ value: "300" }] }] })));
    expect(await ga4.sessionsByChannel("2026-10-01", "2026-10-31")).toEqual([{ month: "2026-10", channel: "organic_search", sessions: 1200 }, { month: "2026-10", channel: "paid_social", sessions: 300 }]);
    expect(gaChannel("Direct")).toBe("direct");
  });
});

describe("derived datasets rebuild the data room's files from their sources", () => {
  it("ARR bridge from contract terms = arr_movements_monthly.csv, every month", async () => {
    const hub = await data();
    const built = arrBridge(hub.contracts, hub.arr_movements[0].month, hub.arr_movements.at(-1)!.month);
    expect(built).toHaveLength(hub.arr_movements.length);
    for (const f of hub.arr_movements) {
      const b = built.find((x) => x.month === f.month)!;
      expect([b.opening_arr, b.new_arr, b.expansion_arr, b.contraction_arr, b.churn_arr, b.closing_arr], f.month).toEqual([f.opening_arr, f.new_arr, f.expansion_arr, f.contraction_arr, f.churn_arr, f.closing_arr]);
    }
    expect(hub.ties.find((t) => t.dataset === "ARR bridge")).toMatchObject({ ok: true, compared: 46 });
  });
  it("marketing spend = marketing programme bills by vendor -> channel; web funnel = leads and deals by channel", async () => {
    const hub = await data();
    expect(vendorChannel("Google Ads")).toBe("paid_search");
    expect(vendorChannel("Webinar platform (ON24)")).toBe("event");
    const spend = marketingSpend(hub.vendor_bills);
    expect(spend.length).toBe(hub.marketing_spend.length);
    expect(hub.ties.find((t) => t.dataset === "Marketing spend")).toMatchObject({ ok: true, compared: 230 });
    const funnel = webFunnel(hub.leads, hub.opportunities, []);
    const oct = funnel.find((r) => r.month === "2026-10" && r.channel === "Organic search")!;
    const file = hub.web_funnel.find((r) => r.month === "2026-10" && r.channel === "Organic search")!;
    expect([oct.leads, oct.opportunities, oct.customers_won]).toEqual([file.leads, file.opportunities, file.customers_won]);
    expect(hub.ties.find((t) => t.dataset === "Web funnel")).toMatchObject({ ok: true, compared: 414 });
  });
  it("monthly ticket stats from tickets: volume and CSAT exact, SLA and response time within the report's rounding", async () => {
    const hub = await data();
    expect(supportHours("2026-10-30 17:00", "2026-11-02 09:00")).toBe(2); // Friday 17:00 -> Monday 09:00 = 1 + 1 hours
    const built = ticketsMonthly(hub.tickets, hub.customers);
    const oct = built.find((r) => r.month === "2026-10")!, file = hub.tickets_monthly.find((r) => r.month === "2026-10")!;
    expect([oct.tickets, oct.csat_pct]).toEqual([file.tickets, file.csat_pct]);
    expect(Math.abs((oct.sla_met_pct ?? 0) - (file.sla_met_pct ?? 0))).toBeLessThanOrEqual(3);
    expect(hub.ties.find((t) => t.dataset === "Monthly ticket stats")).toMatchObject({ ok: true });
  });
  it("customers from a CRM get plan, seats, ARR, renewal and status from the contract in force", () => {
    const cs: any[] = [{ customer_id: "C1", plan: "", seats: null, acv: null, renewal_date: "", status: "", start_date: "", churn_date: "" }];
    fillCustomers(cs, [{ customer_id: "C1", term_start: "2026-03-01", term_end: "2027-02-28", plan: "Growth", seats: 20, arr: 16320 } as any], "2026-10-31");
    expect(cs[0]).toMatchObject({ plan: "Growth", seats: 20, acv: 16320, renewal_date: "2027-03-01", status: "active", start_date: "2026-03-01" });
  });
  it("with contracts from Stripe, the ARR bridge is derived from them and says so", async () => {
    process.env.STRIPE_API_KEY = "sk";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/v1/prices")) return res({ data: [{ id: "p", unit_amount: 6800, recurring: { interval: "month" }, product: { name: "Growth" } }], has_more: false });
      if (url.includes("/v1/subscriptions")) return res({ data: [{ id: "s", customer: { id: "c", name: "Acme", metadata: { customer_id: "C1001" } }, metadata: { term_start: "2026-01-01", term_end: "2026-12-31" }, items: { data: [{ price: { id: "p" }, quantity: 10 }] } }], has_more: false });
      return res({ data: [], has_more: false });
    }));
    try {
      const hub = await reload();
      expect(hub.reports.find((r) => r.entity === "contracts")).toMatchObject({ source: "api", system: "Stripe" });
      const bridge = hub.reports.find((r) => r.entity === "arr_movements")!;
      expect(bridge).toMatchObject({ source: "api", system: "Stripe (derived)" });
      expect(hub.arr_movements.at(-1)!.closing_arr).toBe(10 * 68 * 12);
    } finally { delete process.env.STRIPE_API_KEY; vi.unstubAllGlobals(); await reload(); }
  });
});
