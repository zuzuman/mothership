// PPL-2: one software list from every source, seats per person (known and assumed), syncing seats from Zendesk and
// HubSpot, approving seat changes, and the seats that cost money for nothing. Dry run: changes land in the outbox.
import { describe, expect, it } from "vitest";
import { putRecord } from "../lib/store.js";

const { app } = await import("../software-requests/server.js");
const inv = await import("../software-requests/inventory.js");
const seats = await import("../software-requests/seats.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
const decide = async (kind: string, match: (i: any) => boolean, body: Record<string, unknown>) => {
  const item = ((await get(`/work/items?kind=${encodeURIComponent(kind)}`)) as any[]).find(match);
  expect(item, `a ${kind} item`).toBeTruthy();
  return post(`/work/items/${encodeURIComponent(item.id)}/decide`, body);
};

describe("one software list from every source", () => {
  it("joins the bills, the tool list, the processes, card purchases and approved requests", async () => {
    await putRecord("finance", "card-line", "t-1", { id: "t-1", date: "2026-09-03", merchant: "MIRO.COM", amount: 96, cardholder: "Tom Okafor", source: "test" });
    await putRecord("finance", "card-line", "t-2", { id: "t-2", date: "2026-10-03", merchant: "MIRO.COM", amount: 96, cardholder: "Tom Okafor", source: "test" });
    await putRecord("finance", "software", "Miro", { vendor: "Miro", listed: true, owner: "Marketing" });
    const list = await inv.inventory();
    const by = (n: string) => list.find((p) => p.name === n)!;
    expect(by("Stripe").sources).toEqual(expect.arrayContaining(["tool list", "processes"])); // no bill: fees come out of payouts
    expect(by("Stripe").pricing).toBe("usage");
    expect(by("Ledgerline admin panel")).toMatchObject({ pricing: "no cost", teams: ["customer_success", "support"] });
    expect(by("Jira").vendor).toMatch(/Atlassian/);
    expect(by("Confluence")).toMatchObject({ pricing: "included", included_in: "Jira" });
    expect(by("Zendesk Guide").included_in).toBe("Zendesk");
    expect(by("Zendesk").teams).not.toContain("finance"); // "Finance has no access to Zendesk" (tool list)
    expect(by("Slack").everyone).toBe(true);
    expect(by("Gusto").admin).toBe("Odette Whitlock");
    expect(by("Miro")).toMatchObject({ annual_cost: 1152, teams: ["marketing"] });
    expect(by("Miro").sources[0]).toMatch(/card statement/);
    expect(by("Drift").status).toBe("stopped");
    expect(inv.systemsByTeam("### FIN-1: Collections\n\n- **Owner:** AR\n- **Systems:** QuickBooks Online, Gmail, Google Sheets\n").get("Google Workspace")).toEqual(new Set(["finance"]));
  });
  it("offers new starters every system their team works in, priced per person", async () => {
    const opts = (await get("/people/software-options?department=Finance")) as any[];
    const ticked = opts.filter((o) => o.suggested).map((o) => o.value);
    expect(ticked).toEqual(expect.arrayContaining(["QuickBooks Online", "Stripe", "Bank portal", "Google Workspace", "Slack", "Expensify"]));
    expect(ticked).not.toContain("Zendesk");
    expect(opts.find((o) => o.value === "Gong").amount).toBeGreaterThan(100);
  });
});

describe("seats per person", () => {
  it("assumes each person's team tools until a tool or a person says otherwise, and lists leavers never offboarded", async () => {
    const ppl = (await get("/seats/people")) as any[];
    const sam = ppl.find((p) => p.name === "Sam Whitfield");
    expect(sam.tool_names).toEqual(expect.arrayContaining(["Zendesk (assumed)", "Slack (assumed)"]));
    expect(sam.monthly).toBeGreaterThan(0);
    const issues = (await get("/seats/issues")) as any[];
    expect(issues.filter((i) => i.kind === "left, no offboarding record").map((i) => i.person).sort()).toEqual(["Amara Prior", "Anders Marsh", "Leo Kowalczyk", "Maria Devlin", "Pablo Thorne", "Renee Whitlock"]);
  });
  it("reads who really has Zendesk, prices seats from them, and flags leavers and people HR does not know", async () => {
    const r = await seats.syncSeats("zendesk", [
      { email: "sam.whitfield@ledgerline.com", name: "Sam Whitfield", level: "admin", id: "1", last_login: new Date().toISOString(), active: true },
      { email: "maria.devlin@ledgerline.com", name: "Maria Devlin", level: "agent", id: "2", last_login: "2025-10-01T00:00:00Z", active: true },
      { email: "temp.agent@outsource.example", name: "Temp Agent", level: "agent", id: "3", last_login: new Date().toISOString(), active: true },
    ]);
    expect(r).toMatchObject({ count: 3, matched: 2, not_in_hr: 1 });
    const z = ((await get("/seats/products")) as any[]).find((p) => p.name === "Zendesk");
    expect(z).toMatchObject({ seats: 3, known: 3, assumed: 0, seat_price_basis: "bill / 3 seats in use", leavers: ["Maria Devlin"], not_in_hr: ["temp.agent@outsource.example"] });
    const issues = (await get("/seats/issues")) as any[];
    expect(issues.some((i) => i.kind === "left, still has a seat" && i.person === "Maria Devlin" && i.product === "Zendesk")).toBe(true);
    expect(issues.some((i) => i.kind === "not in HR" && i.email === "temp.agent@outsource.example")).toBe(true);
    // Removing the leaver's seat: approved on Today, done by the app in Zendesk (a file until ZENDESK_WRITE=on).
    expect((await decide("seat-problem", (i) => i.key.startsWith("left:") && /Maria Devlin/.test(i.title), { action: "remove" })).status).toBe(200);
    const log = (await get("/actions/log?process=PPL-2")) as any[];
    expect(log.some((l) => l.channel === "zendesk" && l.summary === "remove agent seat" && l.target === "maria.devlin@ledgerline.com" && l.status === "dry-run")).toBe(true);
    expect(((await get("/seats?product=Zendesk")) as any[]).find((x) => x.name === "Maria Devlin").status).toBe("removed");
  });
  it("adds a seat in a tool the app cannot change: approved, then the admin does it and marks it done", async () => {
    const ch = await post("/seats/changes", { action: "add", product: "Gong", person: "Owen Castellano", reason: "Joins the enterprise team" });
    expect(ch.body).toMatchObject({ status: "to approve", how: "admin", admin: "Renata Kowalczyk" });
    expect((await decide("seat-change", (i) => i.key === ch.body.id, { action: "approve" })).status).toBe(200);
    expect((await decide("seat-task", (i) => i.key === `task:${ch.body.id}`, { action: "done" })).status).toBe(200);
    const owen = ((await get("/seats/people")) as any[]).find((p) => p.name === "Owen Castellano");
    expect(owen.seats.find((s: any) => s.tool === "Gong").source).toMatch(/^added/);
  });
  it("turns an access plan into seat changes when it is sent", async () => {
    const r = await post("/people/onboard", { name: "Ivy Novak", title: "Support Agent", department: "Support", manager: "Sam Whitfield", start_date: "2026-12-14" });
    const item = ((await get("/work/items?kind=access-plan")) as any[]).find((i) => i.key === r.body.id);
    expect((await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve" })).status).toBe(200);
    const changes = ((await get("/seats/changes")) as any[]).filter((c) => c.plan_id === r.body.id);
    expect(changes.length).toBe(r.body.software.length);
    expect(changes.find((c) => c.product === "Zendesk")).toMatchObject({ how: "zendesk", status: "done" }); // the app adds the agent
    expect(changes.find((c) => c.product === "Slack")).toMatchObject({ how: "admin", status: "with admin" }); // IT does it
  });
});
