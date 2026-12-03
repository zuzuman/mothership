// The shared store (lib/data/warehouse.ts): row keys, and incremental pulls through the connectors' sync window.
// The Postgres side (one sync leader, unchanged files skipped, the store version) runs against a real database in
// `npm run dev` with DATABASE_URL; these tests need none.
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripe, syncWindow, zendesk } from "../lib/data/connectors.js";
import { keyRows, storeOn } from "../lib/data/warehouse.js";

const res = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
afterEach(() => { vi.unstubAllGlobals(); for (const k of ["STRIPE_API_KEY", "ZENDESK_SUBDOMAIN", "ZENDESK_EMAIL", "ZENDESK_API_TOKEN", "DATA_STORE"]) delete process.env[k]; });

describe("row keys", () => {
  it("keys rows by their id fields and keeps duplicates apart", () => {
    expect(keyRows("pnl", [{ month: "2026-10", line: "EBITDA" }, { month: "2026-10", line: "EBITDA" }, { month: "2026-09", line: "EBITDA" }])).toEqual(["2026-10|EBITDA", "2026-10|EBITDA#2", "2026-09|EBITDA"]);
    expect(keyRows("invoices", [{ invoice_id: "" }, { invoice_id: "INV-1" }])).toEqual(["#0", "INV-1"]);
  });
  it("is off without a database or with DATA_STORE=off", () => {
    expect(storeOn()).toBe(Boolean(process.env.DATABASE_URL));
    process.env.DATA_STORE = "off";
    expect(storeOn()).toBe(false);
  });
});

describe("incremental pulls", () => {
  it("Stripe asks only for charges since the last sync", async () => {
    process.env.STRIPE_API_KEY = "sk_test";
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { urls.push(url); return res({ data: [], has_more: false }); }));
    const last = new Date("2026-10-30T12:00:00Z");
    await syncWindow.run(last, () => stripe.payments());
    expect(urls[0]).toContain(`created[gte]=${Math.floor(last.getTime() / 1000)}`);
    await stripe.payments();
    expect(Number(/created\[gte\]=(\d+)/.exec(urls[1])![1])).toBeLessThan(Math.floor(last.getTime() / 1000) - 86400 * 365);
  });
  it("Zendesk starts its incremental export at the last sync", async () => {
    Object.assign(process.env, { ZENDESK_SUBDOMAIN: "acme", ZENDESK_EMAIL: "a@b.c", ZENDESK_API_TOKEN: "t" });
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { urls.push(url); return res(url.includes("groups.json") ? { groups: [] } : { end_of_stream: true, tickets: [] }); }));
    const last = new Date("2026-10-31T08:00:00Z");
    await syncWindow.run(last, () => zendesk.tickets());
    expect(urls.find((u) => u.includes("incremental/tickets"))).toContain(`start_time=${Math.floor(last.getTime() / 1000)}`);
  });
});
