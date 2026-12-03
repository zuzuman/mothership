// PPL-1 onboarding and offboarding; the software request form without an account.
import { afterEach, describe, expect, it, vi } from "vitest";
import { setConfig } from "../lib/platform.js";

const { app } = await import("../software-requests/server.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };

describe("PPL-1 people and access", () => {
  it("lists everyone in HR, and every tool with a cost per person and who grants access", async () => {
    const dir = (await get("/people/directory")) as any[];
    expect(dir.length).toBe(46);
    const opts = (await get("/people/software-options?department=Support")) as any[];
    const zendesk = opts.find((o) => o.value === "Zendesk");
    expect(zendesk.suggested).toBe(true);
    expect(zendesk.amount).toBeGreaterThan(0);
    expect(opts.find((o) => o.value === "Slack").admin).toBe("Oscar Mbeki");
    expect(opts.find((o) => o.value === "AWS").amount).toBe(0); // usage-based: no per-person cost
    expect(opts.find((o) => o.value === "Zendesk Guide").label).toMatch(/included in Zendesk/);
  });
  it("onboards: the team's tools, the monthly cost, and one email to the manager copying every admin", async () => {
    const r = await post("/people/onboard", { name: "Ana Petrova", title: "Support Agent", department: "Support", manager: "Sam Whitfield", start_date: "2026-12-07" });
    expect(r.status).toBe(201);
    expect(r.body.software.map((t: any) => t.vendor)).toEqual(expect.arrayContaining(["Zendesk", "Slack"]));
    expect(r.body.monthly).toBeGreaterThan(0);
    expect(r.body.email.to).toMatch(/Sam Whitfield/);
    expect(r.body.email.cc).toMatch(/oscar\.mbeki@/);
    expect(r.body.email.body).toContain("2026-12-05");
    expect(((await get("/people/directory")) as any[]).some((p) => p.name === "Ana Petrova" && p.status === "starting")).toBe(true);
    const item = ((await get("/work/items?kind=access-plan")) as any[]).find((i) => i.key === r.body.id);
    const sent = await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve" });
    expect(sent.status).toBe(200);
    const log = (await get("/actions/log?process=PPL-1")) as any[];
    expect(log.some((l) => l.channel === "email" && l.status === "dry-run")).toBe(true);
  });
  it("offboards: what to remove, by whom, and the seats freed", async () => {
    const r = await post("/people/offboard", { person: "Harriet Hume", last_day: "2026-12-18" });
    expect(r.status).toBe(201);
    expect(r.body.type).toBe("offboarding");
    expect(r.body.email.subject).toMatch(/Leaver: Harriet Hume/);
    expect(r.body.reassign_to).toBeTruthy();
    expect((await post("/people/offboard", { person: "Nobody Here", last_day: "2026-12-18" })).status).toBe(400);
  });
});

describe("software request form without an account", () => {
  afterEach(() => { setConfig({ req_public_access: "open" }); vi.unstubAllGlobals(); delete process.env.SENDGRID_API_KEY; });
  it("opens at the plain address for anyone with a company email", async () => {
    const f = await app.request("/public/form");
    expect(f.status).toBe(200);
    expect(((await f.json()) as any).domains).toContain("ledgerline.com");
    expect((await post("/public/requests", { name: "X", email: "x@gmail.com", tool_name: "Miro", reason: "boards" })).status).toBe(400);
    const ok = await post("/public/requests", { name: "Noah Yardley", email: "noah.yardley@ledgerline.com", tool_name: "Miro", url: "https://miro.com", reason: "Workshop boards", seats: 1, est_monthly_cost: 10 });
    expect(ok.status).toBe(201);
    expect(ok.body.known_requester).toBe(true);
    const rec = ((await get("/requests")) as any[]).find((r) => r.id === ok.body.id);
    expect(rec.email_checked).toBe(false); // email is not set up in tests: nobody could confirm the address
    const link = await get("/requests/public-link");
    expect(link.url).toMatch(/\/production\/request\.html$/);
  });
  it("works only with the current link when finance says so, and not at all when it is off", async () => {
    setConfig({ req_public_access: "link" });
    expect((await app.request("/public/form?t=nope")).status).toBe(403);
    const link = await post("/requests/public-link", { action: "create" });
    const t = new URL(link.body.url).searchParams.get("t")!;
    expect((await app.request(`/public/form?t=${t}`)).status).toBe(200);
    await post("/requests/public-link", { action: "disable" });
    expect((await app.request(`/public/form?t=${t}`)).status).toBe(403);
    setConfig({ req_public_access: "off" });
    expect((await app.request("/public/form")).status).toBe(403);
  });
  it("asks the person to confirm their address once email is set up", async () => {
    process.env.SENDGRID_API_KEY = "SG.test";
    const sent: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: any) => { sent.push(JSON.parse(init.body)); return new Response("", { status: 202, headers: { "x-message-id": "m1" } }); }));
    const r = await post("/public/requests", { name: "Noah Yardley", email: "noah.yardley@ledgerline.com", tool_name: "Lucidchart", url: "https://lucid.app", reason: "Diagrams", est_monthly_cost: 9 });
    expect(r.body.status).toBe("confirm");
    const link = /(\/public\/confirm\/\S+)/.exec(sent[0].content[0].value)![1];
    const before = ((await get("/requests")) as any[]).filter((x) => x.tool_name === "Lucidchart").length;
    const page = await app.request(link);
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/Request sent/);
    const after = ((await get("/requests")) as any[]).filter((x) => x.tool_name === "Lucidchart");
    expect(after.length).toBe(before + 1);
    expect(after[0].email_checked).toBe(true);
    expect(await (await app.request(link)).text()).toMatch(/Already sent/); // a second click sends nothing
    expect((await app.request("/public/confirm/forged.token")).status).toBe(404);
  });
});
