// Live connectors against fake APIs: mapping, retries, token refresh, linking.
import { afterEach, describe, expect, it, vi } from "vitest";
import { getJson, hubspot, quickbooks, zendesk } from "../lib/data/connectors.js";
import { linkCustomers } from "../lib/data/crosswalk.js";

const res = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
afterEach(() => { vi.unstubAllGlobals(); for (const k of ["ZENDESK_SUBDOMAIN", "ZENDESK_EMAIL", "ZENDESK_API_TOKEN", "HUBSPOT_TOKEN", "QBO_REALM_ID", "QBO_ACCESS_TOKEN", "QBO_REFRESH_TOKEN", "QBO_CLIENT_ID", "QBO_CLIENT_SECRET"]) delete process.env[k]; });

describe("getJson", () => {
  it("retries 429 with Retry-After, then succeeds", async () => {
    const f = vi.fn().mockResolvedValueOnce(res("slow down", 429, { "retry-after": "0" })).mockResolvedValueOnce(res({ ok: 1 }));
    vi.stubGlobal("fetch", f);
    expect(await getJson("https://x.test/a", {})).toEqual({ ok: 1 });
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("gives up on 4xx with the API's message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res("bad token", 403)));
    await expect(getJson("https://x.test/a", {})).rejects.toThrow(/403: bad token/);
  });
});

describe("Zendesk", () => {
  it("maps tickets: group names, category from tags, reassignments, first reply", async () => {
    Object.assign(process.env, { ZENDESK_SUBDOMAIN: "acme", ZENDESK_EMAIL: "a@b.c", ZENDESK_API_TOKEN: "t" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("groups.json")
      ? res({ groups: [{ id: 7, name: "Billing" }] })
      : res({ end_of_stream: true, tickets: [{ id: 1, created_at: "2026-10-01T10:00:00Z", subject: "Invoice wrong", description: "x", tags: ["web_widget", "billing"], group_id: 7, status: "open", requester_id: 5, organization_id: 9, via: { channel: "email" } }], users: [{ id: 5, email: "p@acme.com", name: "P" }], organizations: [{ id: 9, name: "Acme LLP" }], metric_sets: [{ ticket_id: 1, reply_time_in_minutes: { calendar: 90 }, assignee_stations: 3 }] })));
    const [t] = await zendesk.tickets();
    expect(t.group).toBe("Billing");
    expect(t.category).toBe("billing");
    expect(t.reassignments).toBe(2);
    // 11:30 UTC = 06:30 US Central (CDT), the data room's time zone
    expect(t.first_response_at).toBe("2026-10-01 06:30:00");
    expect(t.created_at).toBe("2026-10-01 05:00:00");
    expect((t as any)._customer_name).toBe("Acme LLP");
  });
});

describe("HubSpot", () => {
  it("shows stage labels and owner names, not ids", async () => {
    process.env.HUBSPOT_TOKEN = "t";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("pipelines") ? res({ results: [{ stages: [{ id: "appointmentscheduled", label: "Demo" }] }] })
      : url.includes("owners") ? res({ results: [{ id: 11, firstName: "Wen", lastName: "Rosales" }] })
      : res({ results: [{ id: "99", properties: { dealname: "Acme", amount: "1000", dealstage: "appointmentscheduled", hubspot_owner_id: "11", closedate: "2026-12-01T00:00:00Z" } }] })));
    const [o] = await hubspot.opportunities();
    expect(o.stage).toBe("Demo");
    expect(o.owner).toBe("Wen Rosales");
  });
});

describe("QuickBooks", () => {
  it("refreshes an expired token once and fills paid dates from payments", async () => {
    Object.assign(process.env, { QBO_REALM_ID: "1", QBO_ACCESS_TOKEN: "old", QBO_REFRESH_TOKEN: "r", QBO_CLIENT_ID: "c", QBO_CLIENT_SECRET: "s", AS_OF: "2026-10-31" });
    let refreshed = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      if (url.includes("oauth.platform.intuit.com")) { refreshed = true; return res({ access_token: "new", refresh_token: "r" }); }
      if (init?.headers?.Authorization === "Bearer old") return res("expired", 401);
      if (decodeURIComponent(url).includes("from Payment")) return res({ QueryResponse: { Payment: [{ TxnDate: "2026-10-05", Line: [{ LinkedTxn: [{ TxnId: "42", TxnType: "Invoice" }] }] }] } });
      return res({ QueryResponse: { Invoice: [
        { Id: "42", DocNumber: "1001", CustomerRef: { value: "58", name: "Acme LLP" }, TxnDate: "2026-09-01", DueDate: "2026-10-01", TotalAmt: 100, Balance: 0 },
        { Id: "43", DocNumber: "1002", CustomerRef: { value: "58", name: "Acme LLP" }, TxnDate: "2026-09-01", DueDate: "2026-10-01", TotalAmt: 100, Balance: 100 },
      ] } });
    }));
    const inv = await quickbooks.invoices();
    expect(refreshed).toBe(true);
    expect(inv[0]).toMatchObject({ invoice_id: "INV-1001", status: "paid", paid_date: "2026-10-05" });
    expect(inv[1].status).toBe("overdue");
  });
});

describe("customer id crosswalk", () => {
  it("maps foreign ids by explicit map, then name, then email domain", () => {
    const d: any = {
      customers: [{ customer_id: "C-1", name: "Acme LLP", domain: "acme.com" }, { customer_id: "C-2", name: "Beta Law", domain: "beta.law" }],
      invoices: [{ customer_id: "QB-58", _customer_name: "Acme, LLP" }, { customer_id: "QB-99", _customer_name: "Unknown Co" }, { customer_id: "QB-7" }],
      contacts: [{ customer_id: "HS-5", email: "ann@beta.law" }],
    };
    const stats = linkCustomers(d, new Map([["QB-7", "C-2"]]));
    expect(d.invoices.map((i: any) => i.customer_id)).toEqual(["C-1", "QB-99", "C-2"]);
    expect(d.contacts[0].customer_id).toBe("C-2");
    expect(stats.invoices).toEqual({ relinked: 2, unlinked: 1 });
  });
});
