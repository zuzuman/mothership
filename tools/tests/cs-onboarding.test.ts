// CS-1: the data request, the import mapper (CSV and .xlsx, the customer's own column names), totals against their
// receivables, the set-up the files imply, and the specialist's two choices. Sample files: samples/cs1/.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAiCache } from "../lib/llm.js";
import { getRecord } from "../lib/store.js";

const { app } = await import("../customer-success/server.js");
const imp = await import("../customer-success/cs1-import.js");
const { readTable } = await import("../lib/sheets.js");
const S = path.resolve(import.meta.dirname, "../samples/cs1");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
afterEach(() => { vi.unstubAllGlobals(); process.env.ANTHROPIC_API_KEY = ""; process.env.AI_PROVIDER = "none"; clearAiCache(); });

describe("reading what customers send", () => {
  it("reads an .xlsx export: first sheet, shared strings, date cells as dates", async () => {
    const t = await readTable({ name: "open-invoices.xlsx", base64: readFileSync(path.join(S, "open-invoices.xlsx")).toString("base64") });
    expect(t.sheet).toBe("Open AR");
    expect(t.headers).toEqual(["Inv #", "Client", "Invoice Date", "Due", "Total", "Balance", "Memo"]);
    expect(t.rows[0]).toEqual(["1001", "Harbor Point Marine", "2026-09-15", "15/10/2026", "$1,250.00", "1250", "September bookkeeping"]);
  });
  it("reads CSV with any delimiter and a title above the header", async () => {
    const t = await readTable("Export from Practice Manager\nName;Email;Terms\nA & Co;a@a.example;30 days\n");
    expect(t).toMatchObject({ headers: ["Name", "Email", "Terms"], rows: [["A & Co", "a@a.example", "30 days"]] });
    await expect(readTable({ name: "old.xls", base64: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2]).toString("base64") })).rejects.toThrow(/save it as \.xlsx/);
  });
  it("cleans amounts, dates and terms the way the importer wants them", () => {
    expect(imp.parseMoney("$1,250.00")).toEqual({ value: 1250, currency: "$" });
    expect(imp.parseMoney("1.250,50 €")).toEqual({ value: 1250.5, currency: "EUR" });
    expect(imp.parseMoney("(300.00)").value).toBe(-300);
    expect(imp.parseMoney("USD 2,000")).toEqual({ value: 2000, currency: "USD" });
    expect(imp.parseMoney("").value).toBeNull();
    expect(imp.dateOrder(["13/02/2026", "01/02/2026"])).toBe("dmy");
    expect(imp.dateOrder(["02/13/2026"])).toBe("mdy");
    expect(imp.dateOrder(["01/02/2026"])).toBeNull();
    expect(imp.parseDate("01/02/2026", "dmy")).toBe("2026-02-01");
    expect(imp.parseDate("5 Jan 2026", "mdy")).toBe("2026-01-05");
    expect(imp.parseDate("Jan 5, 2026", "mdy")).toBe("2026-01-05");
    expect(imp.parseDate("46000", "mdy")).toBe("2025-12-09");
    expect(imp.parseDate("31/02/2026", "dmy")).toBeNull();
    expect(imp.cleanTerms("30 days")).toBe("Net 30");
    expect(imp.cleanTerms("due on receipt")).toBe("Due on receipt");
    expect(imp.detectKind(["Staff", "Hourly Rate", "Client", "From"]).kind).toBe("rates");
    expect(imp.detectKind(["Inv #", "Client", "Due", "Total"]).kind).toBe("invoices");
    expect(imp.detectKind(["Customer", "E-mail", "Terms"]).kind).toBe("clients");
  });
  it("lets AI match odd column names from their shapes, never the customer's values", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    delete process.env.AI_PROVIDER;
    let sent = "";
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: any) => {
      sent = String(init.body);
      return new Response(JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text: JSON.stringify({ kind: "clients", mapping: [{ field: "Email", column: "Where invoices go", why: "emails" }, { field: "Client name", column: "Who", why: "names" }] }) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
    }));
    const r = await post("/cs1/imports", { customer_id: "C1507", kind: "clients", file: { name: "odd.csv", text: "Who,Where invoices go,Terms\nPine & Gale Studio,books@pinegale.example,Net 15\n" } });
    expect(r.status).toBe(201);
    expect(r.body.mapping).toMatchObject({ "Client name": "Who", Email: "Where invoices go", "Payment terms": "Terms" });
    expect(r.body.rows_out).toBe(1);
    expect(sent).toMatch(/Where invoices go/);
    expect(sent).toMatch(/email/);
    expect(sent).not.toMatch(/pinegale|Pine & Gale/);
  });
});

describe("CS-1 onboarding", () => {
  it("writes the data request for new customers, to their admin, from their owner", async () => {
    const k = (await get("/cs1/kickoff")) as any[];
    const c = k.find((x) => x.customer_id === "C1508");
    expect(c.draft.to).toMatch(/<[^>]+@yatespriorcpas\.example>/);
    expect(c.from).toMatch(/ledgerline\.com>$/);
    expect(c.draft.body).toMatch(/aged receivables/);
    expect(c.draft.body).toMatch(/Retainers and milestone projects/); // Growth plan
    const item = ((await get("/work/items?kind=onboarding-kickoff")) as any[]).find((i) => i.key === "kickoff:C1508");
    expect((await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve" })).status).toBe(200);
    const log = (await get("/actions/log?process=CS-1")) as any[];
    expect(log.some((l) => l.channel === "email" && /yatespriorcpas/.test(l.target))).toBe(true);
  });
  it("imports the sample files: clients, then open invoices (.xlsx) checked against their receivables, then rates", async () => {
    const clients = await post("/cs1/imports", { customer_id: "C1508", file: { name: "clients.csv", text: readFileSync(path.join(S, "clients.csv"), "utf8") } });
    expect(clients.body).toMatchObject({ kind: "clients", rows_in: 8, rows_out: 6, blocked: 2, mapped_by: "rules" });
    expect(clients.body.mapping).toMatchObject({ "Client name": "Customer", Email: "E-mail", "Tax number": "VAT No", "Payment terms": "Terms" });
    const ex = clients.body.exceptions.map((e: any) => `${e.row} ${e.level} ${e.problem}`).join("\n");
    expect(ex).toMatch(/6 check Same email as row 5/);
    expect(ex).toMatch(/7 blocked Not an email address/);
    expect(clients.body.config.join(" ")).toMatch(/Default payment terms: Net 30.*multi-currency/s);
    const csv = (await getRecord<any>("customer_success", "cs1-import", clients.body.id)).clean_csv as string;
    expect(csv.split("\r\n")[0]).toBe("Client name,Billing contact,Email,Phone,Address,Tax number,Currency,Payment terms");
    expect(csv).toMatch(/Kessler Dental Group,Mark Kessler,mark@kesslerdental\.example,.*,USD,Net 45/);

    const inv = await post("/cs1/imports", { customer_id: "C1508", expected_total: "7,500.00", file: { name: "open-invoices.xlsx", base64: readFileSync(path.join(S, "open-invoices.xlsx")).toString("base64") } });
    expect(inv.body).toMatchObject({ kind: "invoices", rows_in: 7, rows_out: 4, total_difference: -450 });
    expect(inv.body.totals).toEqual(expect.arrayContaining([{ currency: "USD", open: 7050, invoices: 3 }, { currency: "CAD", open: 2100, invoices: 1 }]));
    const iex = inv.body.exceptions.map((e: any) => `${e.row} ${e.level} ${e.problem}`).join("\n");
    expect(iex).toMatch(/2 fixed Spelled "Harbor Point Marine, LLC"/);
    expect(iex).toMatch(/6 blocked Same invoice number as row 5/);
    expect(iex).toMatch(/7 blocked Not in the clients file/);
    expect(iex).toMatch(/exactly the blocked row\(s\) 7/);
    expect(inv.body.config.join(" ")).toMatch(/approves invoices over 5000/);
    const dl = await app.request(`/cs1/imports/${inv.body.id}/files/clean.csv`);
    expect(dl.headers.get("content-disposition")).toMatch(/C1508-open-invoices\.csv/);
    expect(await dl.text()).toMatch(/Northfield Pediatrics,1006,2026-10-20,2026-11-19,2100\.00,0\.00,CAD/);

    const rates = await post("/cs1/imports", { customer_id: "C1508", file: { name: "rates.csv", text: readFileSync(path.join(S, "rates.csv"), "utf8") } });
    expect(rates.body).toMatchObject({ kind: "rates", rows_out: 5 });
    expect(rates.body.exceptions.some((e: any) => /could be either way round/.test(e.problem) && e.ask_customer)).toBe(true);
  });
  it("puts each file on Today: approve it, or send the customer the questions only they can answer", async () => {
    const items = ((await get("/work/items?kind=import-review")) as any[]).filter((i) => /Yates & Prior/.test(i.title));
    expect(items.length).toBe(3);
    const inv = items.find((i) => /open invoices/.test(i.title));
    expect(inv.draft.to).toMatch(/yatespriorcpas\.example/);
    expect(inv.draft.body).toMatch(/Riverside Cafe/);
    const ask = await post(`/work/items/${encodeURIComponent(inv.id)}/decide`, { action: "ask" });
    expect(ask.status).toBe(200);
    expect((await getRecord<any>("customer_success", "cs1-import", inv.key)).status).toBe("asked customer");
    const rates = items.find((i) => /rates/.test(i.title));
    expect((await post(`/work/items/${encodeURIComponent(rates.id)}/decide`, { action: "done" })).status).toBe(200);
    expect((await getRecord<any>("customer_success", "cs1-import", rates.key)).status).toBe("approved");
  });
  it("sends the stuck-onboarding check-in to a person at the customer", async () => {
    const item = ((await get("/work/items?kind=onboarding")) as any[])[0];
    expect(item.draft.to).toMatch(/<[^>]+@[^>]+>/);
    expect((await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve" })).status).toBe(200);
  });
});
