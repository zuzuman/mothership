// Live systems that fail must never blank a screen: the hub falls back to the
// data room file and says why. New QuickBooks loaders map correctly.
import { afterEach, describe, expect, it, vi } from "vitest";
import { quickbooks } from "../lib/data/connectors.js";
import { connectorStatus, reload, testConnections } from "../lib/data/hub.js";

const res = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const KEYS = ["ZENDESK_SUBDOMAIN", "ZENDESK_EMAIL", "ZENDESK_API_TOKEN", "QBO_REALM_ID", "QBO_ACCESS_TOKEN", "AS_OF"];
afterEach(() => { vi.unstubAllGlobals(); for (const k of KEYS) delete process.env[k]; });

describe("QuickBooks receipts and AR ageing", () => {
  it("maps payments to their invoice numbers and open balances to ageing buckets", async () => {
    Object.assign(process.env, { QBO_REALM_ID: "1", QBO_ACCESS_TOKEN: "t", AS_OF: "2026-10-31" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const q = decodeURIComponent(url);
      if (q.includes("from Invoice")) return res({ QueryResponse: { Invoice: [{ Id: "11", DocNumber: "12345", TxnDate: "2026-08-01", DueDate: "2026-08-31", TotalAmt: 500, Balance: 500, CustomerRef: { value: "9", name: "Acme LLP" } }] } });
      if (q.includes("from Payment")) return res({ QueryResponse: { Payment: [{ Id: "70", TxnDate: "2026-10-30", TotalAmt: 200, PaymentRefNum: "ACH 61119", CustomerRef: { name: "Acme LLP" }, Line: [{ LinkedTxn: [{ TxnId: "11", TxnType: "Invoice" }] }] }] } });
      return res({});
    }));
    const [p] = await quickbooks.receipts();
    expect(p).toMatchObject({ payment_id: "QBP-70", invoice_id: "INV-12345", source: "bank", reference: "ACH 61119" });
    const [a] = await quickbooks.arAging();
    expect(a).toMatchObject({ invoice_id: "INV-12345", amount_open: 500, days_past_due: 61, bucket: "61-90" });
  });
});

describe("fallback when a live system fails", () => {
  it("uses the files, keeps every row and says why", async () => {
    Object.assign(process.env, { ZENDESK_SUBDOMAIN: "acme", ZENDESK_EMAIL: "a@b.c", ZENDESK_API_TOKEN: "wrong" });
    vi.stubGlobal("fetch", vi.fn(async () => res("Couldn't authenticate you", 401)));
    const hub = await reload();
    expect(hub.tickets.length).toBeGreaterThan(500);
    const r = hub.reports.find((x) => x.entity === "tickets")!;
    expect(r.source).not.toBe("api");
    expect(r.note).toMatch(/live API failed \(Zendesk\)/);
    const z = connectorStatus().find((c) => c.connector === "Zendesk")!;
    expect(z.state).toBe("failed: using files");
    expect(z.error).toMatch(/401/);
    expect(connectorStatus().find((c) => c.connector === "HubSpot")!.state).toBe("not set up");
    const t = await testConnections();
    expect(t.find((x) => x.connector === "Zendesk")!.ok).toBe(false);
    expect(t.find((x) => x.connector === "Stripe")!.ok).toBeNull();
  });
});
