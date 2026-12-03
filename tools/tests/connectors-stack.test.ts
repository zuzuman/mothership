// One connector per system in the tool stack, against fake APIs: what each
// maps, how rows seen in two systems are counted once, and the value
// vocabulary shared with the data room files.
import { afterEach, describe, expect, it, vi } from "vitest";
import { gusto, hubspot, intercom, local, mergeNotes, mergePayments, mergeTickets, quickbooks, resetConnectorCache, stripe } from "../lib/data/connectors.js";
import { nextPlan, priceList, priceMap } from "../lib/pricing.js";

const res = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const KEYS = ["HUBSPOT_TOKEN", "STRIPE_API_KEY", "GUSTO_ACCESS_TOKEN", "GUSTO_COMPANY_UUID", "INTERCOM_ACCESS_TOKEN", "QBO_REALM_ID", "QBO_ACCESS_TOKEN", "DATA_TIMEZONE"];
afterEach(() => { vi.unstubAllGlobals(); resetConnectorCache(); for (const k of KEYS) delete process.env[k]; });

describe("time zone", () => {
  it("API times (UTC) become the data room's US Central", () => {
    expect(local("2026-07-01T15:00:00Z")).toBe("2026-07-01 10:00:00"); // CDT
    expect(local("2026-01-15T15:00:00Z")).toBe("2026-01-15 09:00:00"); // CST
    expect(local(1782918000)).toBe(local("2026-07-01T15:00:00Z")); // unix seconds
  });
});

describe("HubSpot", () => {
  it("loads form fills and sales-stage contacts as leads, not every contact; maps source and status", async () => {
    process.env.HUBSPOT_TOKEN = "t";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("pipelines") || url.includes("owners")) return res({ results: [] });
      return res({ results: [
        { id: "1", properties: { email: "a@firm.com", createdate: "2026-10-01T15:00:00Z", num_conversion_events: "1", first_conversion_event_name: "Demo request", hs_analytics_source: "PAID_SEARCH", hs_lead_status: "BAD_TIMING" }, associations: { deals: { results: [{ id: "77" }] } } },
        { id: "2", properties: { email: "billing@customer.com", lifecyclestage: "customer", num_conversion_events: "0" } },
      ] });
    }));
    const leads = await hubspot.leads();
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ lead_id: "HS-1", source: "Paid search", status: "not_now", form: "Demo request", converted_opportunity_id: "HS-77", created_at: "2026-10-01 10:00:00" });
  });
  it("deals: renewals are linked to the customer by company name, prospects are not; type and stage use the data room's words", async () => {
    process.env.HUBSPOT_TOKEN = "t";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("pipelines")) return res({ results: [{ stages: [{ id: "s1", label: "Closed won" }, { id: "s2", label: "Demo done" }] }] });
      if (url.includes("owners")) return res({ results: [] });
      if (url.includes("objects/companies")) return res({ results: [{ id: "9", properties: { name: "Acme LLP", numberofemployees: "45", lifecyclestage: "customer" } }, { id: "8", properties: { name: "Prospect Co", numberofemployees: "12", lifecyclestage: "lead" } }] });
      return res({ results: [
        { id: "1", properties: { dealtype: "existingbusiness", dealstage: "s1" }, associations: { companies: { results: [{ id: "9" }] } } },
        { id: "2", properties: { dealtype: "newbusiness", dealstage: "s2", hs_analytics_source: "ORGANIC_SEARCH" }, associations: { companies: { results: [{ id: "8" }] } } },
      ] });
    }));
    const [renewal, prospect] = await hubspot.opportunities();
    expect(renewal).toMatchObject({ type: "renewal", stage: "Closed Won", customer_id: "HS-C9", source: "Existing customer", segment: "Under 200 staff" });
    expect((renewal as any)._customer_name).toBe("Acme LLP");
    expect(prospect).toMatchObject({ type: "new", stage: "Demo", customer_id: "", source: "Organic search", segment: "Under 200 staff" });
  });
});

describe("QuickBooks", () => {
  it("fetches invoices once for invoices, AR ageing and receipts; spots write-offs", async () => {
    Object.assign(process.env, { QBO_REALM_ID: "1", QBO_ACCESS_TOKEN: "t", AS_OF: "2026-10-31" });
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const q = decodeURIComponent(url).match(/from (\w+)/)?.[1] ?? "";
      calls.push(q);
      if (q === "Invoice") return res({ QueryResponse: { Invoice: [
        { Id: "1", DocNumber: "20001", TxnDate: "2026-01-01", DueDate: "2026-01-31", TotalAmt: 900, Balance: 0, CustomerRef: { value: "5", name: "Acme" }, LinkedTxn: [{ TxnId: "3", TxnType: "CreditMemo" }] },
        { Id: "2", DocNumber: "20002", TxnDate: "2026-09-01", DueDate: "2026-10-01", TotalAmt: 500, Balance: 500, CustomerRef: { value: "5", name: "Acme" } },
      ] } });
      return res({ QueryResponse: {} });
    }));
    const [inv, ar, rc] = await Promise.all([quickbooks.invoices(), quickbooks.arAging(), quickbooks.receipts()]);
    expect(inv.map((i) => i.status)).toEqual(["written_off", "overdue"]);
    expect(ar).toHaveLength(1);
    expect(ar[0]).toMatchObject({ invoice_id: "INV-20002", bucket: "1-30", status: "overdue" });
    expect(rc).toEqual([]);
    expect(calls.filter((c) => c === "Invoice")).toHaveLength(1);
  });
});

describe("Stripe", () => {
  it("reads card and ACH charges, failed ones too, with the QuickBooks invoice number, net of refunds", async () => {
    process.env.STRIPE_API_KEY = "sk";
    vi.stubGlobal("fetch", vi.fn(async () => res({ has_more: false, data: [
      { id: "ch_1", created: 1790000000, amount: 50000, amount_refunded: 0, status: "succeeded", description: "Stripe charge INV-20013", payment_method_details: { type: "card" }, customer: { name: "Acme LLP" } },
      { id: "ch_2", created: 1790000000, amount: 30000, amount_refunded: 10000, status: "failed", metadata: { invoice_id: "INV-20014" }, payment_method_details: { type: "us_bank_account" } },
    ] })));
    const [a, b] = await stripe.payments();
    expect(a).toMatchObject({ invoice_id: "INV-20013", amount: 500, method: "card", source: "stripe", status: "succeeded" });
    expect(b).toMatchObject({ invoice_id: "INV-20014", amount: 200, method: "ach", status: "failed", applied_date: "" });
  });
  it("a Stripe charge also recorded in QuickBooks is one receipt", () => {
    const s = { payment_id: "ch_1", invoice_id: "INV-1", amount: 100, status: "succeeded", received_date: "2026-10-01" } as any;
    const q1 = { payment_id: "QBP-1", invoice_id: "INV-1", amount: 100, status: "succeeded", received_date: "2026-10-03" } as any;
    const q2 = { payment_id: "QBP-2", invoice_id: "INV-2", amount: 100, status: "succeeded", received_date: "2026-10-03" } as any;
    expect(mergePayments([{ name: "Stripe", rows: [s] }, { name: "QuickBooks", rows: [q1, q2] }]).map((p) => p.payment_id)).toEqual(["ch_1", "QBP-2"]);
  });
});

describe("Intercom and Gong merge with Zendesk and HubSpot", () => {
  it("maps chats; a chat already in Zendesk counts once", async () => {
    process.env.INTERCOM_ACCESS_TOKEN = "t";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/admins") ? res({ admins: [{ id: 1, name: "Sam" }] }) : res({ conversations: [
      { id: "c1", created_at: 1790000000, state: "closed", admin_assignee_id: 1, source: { subject: "", body: "<p>How do I export?</p>", author: { email: "x@a.com", name: "X" } }, statistics: { first_admin_reply_at: 1790000600, last_close_at: 1790001000 }, conversation_rating: { rating: 4 } },
    ] })));
    const [t] = await intercom.tickets();
    expect(t).toMatchObject({ ticket_id: "IC-c1", channel: "chat", status: "solved", assignee: "Sam", csat: 4, description: "How do I export?" });
    const zd = { ...t, ticket_id: "T-1" };
    expect(mergeTickets([{ name: "Zendesk", rows: [zd] }, { name: "Intercom", rows: [t, { ...t, ticket_id: "IC-c2", requester_email: "y@b.com" }] }]).map((x) => x.ticket_id)).toEqual(["T-1", "IC-c2"]);
  });
  it("Gong calls already synced to HubSpot are not doubled", () => {
    const hs = { note_id: "HS-calls-1", opportunity_id: "HS-9", date: "2026-10-01", type: "call" } as any;
    const g1 = { note_id: "GONG-1", opportunity_id: "HS-9", date: "2026-10-01", type: "call" } as any;
    const g2 = { note_id: "GONG-2", opportunity_id: "HS-9", date: "2026-10-08", type: "call" } as any;
    expect(mergeNotes([{ name: "HubSpot", rows: [hs] }, { name: "Gong", rows: [g1, g2] }]).map((n) => n.note_id)).toEqual(["HS-calls-1", "GONG-2"]);
  });
});

describe("Gusto", () => {
  it("payroll cost per department and month = gross + employer taxes + benefits", async () => {
    Object.assign(process.env, { GUSTO_ACCESS_TOKEN: "t", GUSTO_COMPANY_UUID: "co", AS_OF: "2023-02-28", GUSTO_FROM: "2023-01-01" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/employees")) return res(url.includes("terminated=false") ? [{ uuid: "e1", first_name: "A", last_name: "B", department: "Sales", jobs: [{ title: "AE", hire_date: "2022-01-01", compensations: [{ rate: "8000", payment_unit: "Month" }] }] }] : []);
      if (url.includes("/payrolls/p1")) return res({ check_date: "2023-01-31", employee_compensations: [{ employee_uuid: "e1", gross_pay: "8000", taxes: [{ employer: true, amount: "600" }, { employer: false, amount: "1500" }], benefits: [{ company_contribution: "400" }] }] });
      return res([{ payroll_uuid: "p1", check_date: "2023-01-31" }]);
    }));
    expect(await gusto.payroll()).toEqual([{ month: "2023-01", department: "Sales", headcount: 1, total_cost: 9000 }]);
    expect((await gusto.employees())[0]).toMatchObject({ name: "A B", title: "AE", department: "Sales", base_salary: 96000 });
  });
});

describe("price list", () => {
  it("reads the real list (per seat per month, platform fee) and a per-year list", () => {
    const real = "| Plan | Per seat per month, from 1 Jan 2025 | Before 2025 | Annual platform fee | Minimum seats |\n|---|---|---|---|---|\n| Core | $47 | $45 | none | 8 |\n| Growth | $68 | $65 | none | 12 |\n| Enterprise | $88 | $85 | $12,000 | 20 |";
    expect(priceList(real)[2]).toEqual({ plan: "Enterprise", per_seat_year: 1056, previous_per_seat_year: 1020, min_seats: 20, platform_fee: 12000 });
    expect(nextPlan(real, "Core")).toBe("Growth");
    const perYear = "| Plan | Price per seat per year | Minimum seats | Includes |\n|---|---|---|---|\n| Starter | $450 | 5 | x |\n| Growth | $700 | 10 | y |";
    expect(priceMap(perYear)).toEqual({ Starter: 450, Growth: 700 });
  });
});

describe("data room vocabulary", () => {
  it("real files are mapped onto the words the engines use", async () => {
    const { data } = await import("../lib/data/hub.js");
    const hub = await data();
    expect(new Set(hub.opportunities.map((o) => o.type))).toEqual(new Set(["new", "renewal"].filter((t) => hub.opportunities.some((o) => o.type === t))));
    expect(hub.tickets.every((t) => !/[A-Z ]/.test(t.category))).toBe(true);
    expect(hub.contracts.every((k) => k.contract_id)).toBe(true);
    expect(hub.payments.every((p) => ["stripe", "bank"].includes(p.source))).toBe(true);
  });
});
