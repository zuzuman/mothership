// SAL-1 lead rules against the SDR's own decisions on all 14,573 leads since 2023 (the answer key the data room
// gives), the SAL-4 proposal in the house format, and what the SAL-3/SAL-5 deal views show and send to AI.
import { describe, expect, it } from "vitest";
import { data } from "../lib/data/hub.js";

const { app } = await import("../sales/server.js");
const { classifyLead, triagedLeads } = await import("../sales/sal1-leads.js");
const { firmSize } = await import("../sales/pipeline.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;

describe("SAL-1 classification", () => {
  it("agrees with the SDR on spam, students, vendors and competitors, and never filters out a lead that became a deal", async () => {
    const h = await get("/sal1/history");
    const row = (k: string) => h.vs_sdr.find((r: any) => r.sdr_decision === k);
    expect(row("Spam or test").share).toBeGreaterThan(0.99);
    expect(row("Student or researcher").share).toBe(1);
    expect(row("Vendor pitch").share).toBeGreaterThan(0.85);
    expect(row("Vendor pitch").routed_to_sales_by_rules).toBeLessThan(100);
    expect(row("Suspected competitor").routed_to_sales_by_rules).toBe(0);
    expect(row("Existing customer").share).toBe(1);
    expect(row("Converted to a deal").share).toBe(1);
  });
  it("names the reason: disposable email, seller's title, below the ICP", async () => {
    const base: any = { email: "a@firm.example", company: "Firm LLP", job_title: "Finance Director", message: "", first_name: "A", last_name: "B", company_size: 40, size_band: "20-49", country: "United States", form: "Demo request" };
    expect(classifyLead({ ...base, email: "x@mailinator.example", company: "n/a", job_title: "" }, false).class).toBe("spam");
    expect(classifyLead({ ...base, job_title: "Partnerships" }, false).class).toBe("vendor");
    expect(classifyLead({ ...base, company: "Marsh Design Partnership" }, false).class).toBe("prospect");
    expect(classifyLead({ ...base, company_size: 5, size_band: "1-9" }, false)).toMatchObject({ class: "not a fit" });
    expect(classifyLead({ ...base, country: "Brazil" }, false).class).toBe("not a fit");
    expect(classifyLead(base, false).class).toBe("prospect");
  });
  it("routes by the playbook: spam disqualified, not-a-fit to nurture, prospects to an account executive", async () => {
    const rows = await triagedLeads(14);
    for (const r of rows) {
      if (r.class === "spam") expect(r.route).toBe("Disqualify, no reply");
      if (r.class === "not a fit") expect(r.route).toBe("Nurture (not ICP)");
      if (r.class === "prospect" && r.company_size !== null) expect(r.route).toMatch(/Nick|Leila|Owen|Grace/);
    }
  });
});

describe("SAL-4 proposal", () => {
  it("fills the house format with the price list's numbers; AI writes only what the prospect asked for", async () => {
    const hub = await data();
    const deal = hub.opportunities.find((o) => o.type === "new" && o.plan === "Growth" && o.employees)!;
    const r = await (await app.request(`/sal4/proposal?plan=Growth&seats=14&account=${encodeURIComponent(deal.account_name)}`, { method: "POST" })).json() as any;
    expect(r.body).toContain("## What you asked for");
    expect(r.body).toContain("| Ledgerline Growth | 14 seats at $68 per seat per month | $11,424 |");
    expect(r.body).toContain("| Implementation (one-off) | Data import, configuration, training | $2,500 |");
  });
});

describe("SAL-3 and SAL-5 deals", () => {
  it("reads a size band as a range: 94 staff agrees with a form that said 50-199", () => {
    expect(firmSize(94, "50-199")).toBe("94 staff (the form said 50-199)");
    expect(firmSize(30, "50-199")).toContain("does not match");
    expect(firmSize(1500, "1000+")).not.toContain("does not match");
  });
  it("each open deal names its contact by email (people share names across firms) and says how the lead came in", async () => {
    const deals = await get("/sal5/deals");
    const d = deals.find((x: any) => x.opportunity_id === "OPP-42036");
    expect(d.contact).toBe("Marcus Pemberton <marcus.pemberton@devlinreyesadvisory.example>");
    expect(d.came_in).toBe("Demo request via paid search on 2026-07-27");
    expect(d.firm).toBe("Management consultancy · Canada · 94 staff (the form said 50-199)");
    expect(deals.filter((x: any) => /does not match/.test(x.firm))).toEqual([]);
    // A different Marcus Pemberton (Studio Zeller) has a ticket; it is not this deal's contact.
    const hub = await data();
    expect(hub.tickets.some((t) => t.requester_email === "marcus.pemberton@studiozeller.example")).toBe(true);
  });
  it("the demo brief gets the contact and the size as a range, not a prospect's empty customer id", async () => {
    const p = await get("/sal3/pack/OPP-42036");
    expect(p.contact.email).toBe("marcus.pemberton@devlinreyesadvisory.example");
    expect(p.deal.firm_size).toBe("94 staff (the form said 50-199)");
    expect(p.deal).not.toHaveProperty("customer_id");
    expect(JSON.stringify(p)).not.toContain("company_size");
  });
});
