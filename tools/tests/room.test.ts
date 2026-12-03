// A data room export with other file and column names: files are mapped,
// files nobody reads are listed, and datasets not provided are reported missing.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { reload } from "../lib/data/hub.js";
import { docSource, inspectAll } from "../lib/data/files.js";

const before = process.env.DATA_ROOM_DIR;
afterAll(async () => { process.env.DATA_ROOM_DIR = before; await reload(); });

describe("real data room", () => {
  it("maps renamed files and columns, lists unread files, reports the rest as missing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "room-"));
    mkdirSync(path.join(dir, "room", "Customers"), { recursive: true });
    // "accounts.csv" with alias column names (account_id, customer_name, tier, csm...)
    writeFileSync(path.join(dir, "room", "Customers", "accounts.csv"), "account_id,customer_name,website,vertical,company_size,tier,licensed_seats,contract_value,customer_since,next_renewal,state,churned_at,csm,country\nC-1,Acme LLP,acme.com,legal,40,Growth,20,14000,2024-01-01,2027-01-01,active,,Rosa Prior,US\nC-2,Beta CPAs,beta.com,accounting,12,Starter,6,2700,2025-03-01,2026-03-01,churned,2026-03-01,Liam Nair,UK\n");
    writeFileSync(path.join(dir, "room", "mystery_export.csv"), "a,b\n1,2\n");
    writeFileSync(path.join(dir, "room", "collections_policy.md"), "# Real policy\n");
    process.env.DATA_ROOM_DIR = path.join(dir, "room");
    const hub = await reload();
    const r = hub.reports.find((x) => x.entity === "customers")!;
    expect(r.source).toBe("room");
    expect(r.rows).toBe(2);
    expect(r.missing).toEqual([]);
    expect(hub.customers[0]).toMatchObject({ customer_id: "C-1", name: "Acme LLP", plan: "Growth", seats: 20, owner: "Rosa Prior" });
    expect(hub.reports.find((x) => x.entity === "invoices")!).toMatchObject({ source: "missing", rows: 0, note: "not in the data room" });
    const room = inspectAll().filter((f) => f.source === "room").map((f) => f.file);
    expect(room).toContain("mystery_export.csv");
    expect(docSource("collections_policy.md")).toBe("room");
    expect(docSource("sla_policy.md")).toBe("missing");
  });
});
