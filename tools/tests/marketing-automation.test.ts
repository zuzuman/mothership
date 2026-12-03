// MKT-1 writer, watched topics and Google Trends; MKT-2 budget plan; MKT-3 attendee reports; MKT-4 sequences, sending,
// engagement and hand-off. Dry run: everything lands in the outbox and the action log.
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getRecord, putRecord } from "../lib/store.js";

const { app } = await import("../marketing/server.js");
const trends = await import("../lib/trends.js");
const seq = await import("../marketing/mkt4-sequences.js");
const { markdownToHtml } = await import("../marketing/mkt1-writer.js");
const { data } = await import("../lib/data/hub.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
const decide = async (kind: string, match: (i: any) => boolean, body: Record<string, unknown>) => {
  const item = ((await get(`/work/items?kind=${kind}`)) as any[]).find(match);
  expect(item, `a ${kind} item`).toBeTruthy();
  return { item, res: await post(`/work/items/${encodeURIComponent(item.id)}/decide`, body) };
};

describe("MKT-1 writer, watched topics, Google Trends", () => {
  it("imports a trends.google.com CSV and reads the last 3 months against the 3 before", async () => {
    const weeks = Array.from({ length: 52 }, (_, i) => new Date(Date.UTC(2025, 11, 7) + i * 7 * 864e5).toISOString().slice(0, 10));
    const csv = ["Category: All categories", "", "Week,retainer billing: (United States),legal billing software: (United States)", ...weeks.map((w, i) => `${w},${i < 39 ? 40 : 60},${i % 3 ? 20 : "<1"}`)].join("\n");
    const r = await trends.importTrendsCsv(csv);
    expect(r).toEqual({ terms: ["retainer billing", "legal billing software"], points: 52 });
    const [s] = await trends.interest(["retainer billing"]);
    expect(s.source).toMatch(/export/);
    expect(trends.momentum(s)).toBeCloseTo(0.5, 5);
    expect(trends.trendsLink(["retainer billing"])).toBe("https://trends.google.com/trends/explore?date=today%2012-m&geo=US&q=retainer%20billing");
    await expect(trends.importTrendsCsv("a,b\n1,2")).rejects.toThrow(/not a Google Trends export/);
  });
  it("watches a topic across sources and writes a whole draft that goes to HubSpot as a draft", async () => {
    expect((await post("/mkt1/watch", { name: "retainer billing", keywords: "retainer, drawdown" })).status).toBe(201);
    const w = ((await get("/mkt1/watch")) as any[]).find((x) => x.name === "retainer billing");
    expect(w.mentions_6m).toBeGreaterThan(20);
    expect(w.by_source).toMatch(/support \d+/);
    expect(w.search_trend).toMatch(/^\+50%/);
    const d = await post("/mkt1/write", { watch_id: w.id });
    expect(d.status).toBe(201);
    expect(d.body.body).toMatch(/## /);
    expect(d.body.questions_used).toBeGreaterThan(3);
    // Every retainer article predates the March 2026 billing rewrite: the editor is told.
    expect(d.body.to_check.join(" ")).toMatch(/before the March 2026 billing rewrite/);
    const { res } = await decide("blog-draft", (i) => i.key === d.body.id, { action: "approve" });
    expect(res.status).toBe(200);
    expect((await getRecord<any>("marketing", "blog-draft", d.body.id)).status).toBe("sent");
    expect(((await get("/actions/log?process=MKT-1")) as any[]).some((l) => l.channel === "hubspot" && l.status === "dry-run")).toBe(true);
  });
  it("turns Markdown into the HTML HubSpot takes", () => {
    expect(markdownToHtml("## A & B\n\n- x\n- y\n\nSee [docs](https://x.io) **now**")).toBe('<h2>A &amp; B</h2>\n<ul><li>x</li><li>y</li></ul>\n<p>See <a href="https://x.io">docs</a> <strong>now</strong></p>');
  });
});

describe("MKT-2 budget plan", () => {
  it("moves money from paid social to the channels that win revenue, capped, and tells finance when approved", async () => {
    const p = await get("/mkt2/plan");
    const social = p.rows.find((r: any) => r.channel === "Paid social");
    expect(social.arr_per_dollar).toBeLessThan(0.1);
    expect(social.change_per_quarter).toBeLessThan(0);
    expect(-social.change_per_quarter).toBeLessThanOrEqual(social.quarterly_spend * 0.15 + 1); // one win: half the 30% cap
    expect(p.rows.filter((r: any) => r.change_per_quarter > 0).map((r: any) => r.channel).sort()).toEqual(["Organic search", "Referral"]);
    expect(Math.abs(p.rows.reduce((t: number, r: any) => t + r.change_per_quarter, 0))).toBeLessThan(1); // moved, not added
    expect(p.expected_arr_change_per_quarter).toBeGreaterThan(0);
    const { res } = await decide("budget-plan", () => true, { action: "approve" });
    expect(res.status).toBe(200);
    expect(((await get("/actions/log?process=MKT-2")) as any[]).length).toBeGreaterThan(0);
  });
});

describe("MKT-3 attendee reports", () => {
  it("reads a Zoom report with a summary block and re-joins, segments people, and routes them", async () => {
    const hub = await data();
    const cust = hub.customers.find((c) => hub.contactsOf(c.customer_id).length && c.owner)!;
    const contact = hub.contactsOf(cust.customer_id)[0];
    const csv = [
      "Attendee Report,,", "Topic,Retainers webinar,", "",
      "User Name (Original Name),User Email,Join Time,Leave Time,Time in Session (minutes),Registration Time,Attended,Company,Job Title,Questions,Email Status",
      "Ana Lee,ana@lee-law.example,2026-11-20 10:00:00,2026-11-20 10:40:00,40,2026-11-10 09:00:00,Yes,Lee Law,Practice Manager,How do retainers draw down?,",
      "Ana Lee,ana@lee-law.example,2026-11-20 10:45:00,2026-11-20 11:00:00,15,2026-11-10 09:00:00,Yes,Lee Law,Practice Manager,,",
      "Bo Chan,bo@chan-arch.example,2026-11-20 10:00:00,2026-11-20 10:12:00,12,2026-11-11 09:00:00,Yes,Chan Architects,Office Manager,,",
      "Cy Dee,cy@dee.example,,,,2026-11-12 09:00:00,No,Dee Consulting,COO,,",
      "Ed Fox,ed@fox.example,,,,2026-11-12 09:00:00,No,Fox Partners,CFO,,Bounced",
      "Gil Ray,gil@ray-cpa.example,2026-11-20 10:05:00,2026-11-20 11:00:00,55,,Yes,Ray CPA,Partner,,",
      `${contact.name},${contact.email},2026-11-20 10:00:00,2026-11-20 11:00:00,60,2026-11-12 09:00:00,Yes,${cust.name.replace(/,/g, "")},Finance Director,,`,
    ].join("\n");
    const r = await post("/mkt3/events/import", { name: "Retainers webinar", date: "2026-11-20", minutes: 60, recording_url: "https://ledgerline.io/webinars/retainers", file: { name: "zoom.csv", text: csv } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ people: 6, stayed: 3, left_early: 1, no_show: 1, never_got_email: 1, asked_questions: 1, customers: 1, told_account_managers: 1, to_sdr: 2, address_tasks: 1, new_contacts: 1 });
    const people = (await get(`/mkt3/attendees?event=${r.body.event.id}`)) as any[];
    const ana = people.find((p) => p.email === "ana@lee-law.example");
    expect(ana).toMatchObject({ segment: "stayed", minutes: 55, engaged: true });
    expect(ana.draft.body).toMatch(/You asked: "How do retainers draw down\?"/);
    expect(ana.draft.body).toMatch(/ledgerline\.io\/webinars\/retainers/);
    expect(people.find((p) => p.email === "bo@chan-arch.example").draft.subject).toMatch(/you missed/);
    expect(people.find((p) => p.email === "gil@ray-cpa.example").segment).toBe("joined without registering");
    expect(people.find((p) => p.email === contact.email.toLowerCase()).customer).toBe(cust.name);
    // The bounced invitation gets no email; the others are on Today.
    const items = ((await get("/work/items?kind=attendee-followup")) as any[]).filter((i) => i.key.startsWith(r.body.event.id));
    expect(items).toHaveLength(5);
    const { res } = await decide("attendee-followup", (i) => i.key === ana.id, { action: "approve" });
    expect(res.status).toBe(200);
    expect((await getRecord<any>("marketing", "attendee", ana.id)).status).toBe("sent");
    const log = (await get("/actions/log?process=MKT-3")) as any[];
    expect(log.some((l) => l.channel === "email" && l.target.includes("ana@lee-law.example") && l.mode === "approved")).toBe(true);
    expect(log.filter((l) => l.channel === "hubspot").length).toBeGreaterThanOrEqual(4); // 2 SDR tasks, address task, new contact (+ email logged)
  });
});

describe("MKT-4 sequences", () => {
  it("knows the kind of firm", () => {
    expect(seq.segmentFor({ company: "Hartley & Stone Attorneys" })).toBe("Law firms");
    expect(seq.segmentFor({ company: "Brightside", email: "x@brightsidecpa.example" })).toBe("Accounting firms");
    expect(seq.segmentFor({ company: "Northwind IT" })).toBe("IT services");
    expect(seq.segmentFor({ company: "Paper Kite Creative" })).toBe("Agencies");
    expect(seq.segmentFor({ company: "Acme" })).toBe("General");
    expect(seq.segmentFor({ industry: "Architecture practice", company: "X" })).toBe("Architecture and engineering");
  });
  it("imports the 2023 templates as drafts and says what is wrong with them", async () => {
    const general = ((await get("/mkt4/sequences?status=draft")) as any[]).find((s) => s.segment === "General");
    expect(general.steps).toHaveLength(3);
    expect(general.notes.join(" ")).toMatch(/price.*\$47/);
    expect(general.notes.join(" ")).toMatch(/downloading our guide/);
    expect(seq.parseSteps(seq.formatSteps(general.steps))).toEqual(general.steps);
    expect(() => seq.parseSteps("no markers")).toThrow(/No emails found/);
  });
  it("sends nothing before the copy is approved, and a price needs a lead", async () => {
    const lead = ((await get("/mkt4/leads")) as any[]).find((r) => r.firm_type === "General" && !r.already_with_sales);
    expect((await post("/mkt4/enrol", { lead_id: lead.lead_id })).body.error).toMatch(/No approved sequence/);
    const blocked = await decide("nurture-sequence", (i) => i.title.startsWith("General"), { action: "approve" });
    expect(blocked.res.status).toBe(409);
    expect(JSON.stringify(blocked.res.body.checks)).toMatch(/\$47/);
    const body = blocked.item.draft.body.replace(/\n*P\.S\. Plans start at[^\n]*/, "");
    const ok = await post(`/work/items/${encodeURIComponent(blocked.item.id)}/decide`, { action: "approve", draft: { body } });
    expect(ok.status).toBe(200); // {{first_name}} and friends are merge fields, not leftovers
    expect((await seq.approvedFor("General"))!.steps[2].body).not.toMatch(/\$47/);
  });
  it("sends on business days with tracked links, stops on a reply and hands the lead to the SDR", async () => {
    process.env.MOTHERSHIP_URL = "https://ops.ledgerline.example";
    const rows = ((await get("/mkt4/leads")) as any[]).filter((r) => r.firm_type === "General" && !r.already_with_sales);
    const ids: string[] = [];
    for (const r of rows) { if (ids.length === 3) break; const e = await post("/mkt4/enrol", { lead_id: r.lead_id }); if (e.status === 201) ids.push(r.lead_id); }
    expect(ids).toHaveLength(3);
    for (const id of ids) { const e = await getRecord<any>("marketing", "nurture-enrol", id); await putRecord("marketing", "nurture-enrol", id, { ...e, next_at: "2026-11-30T00:00:00.000Z" }); }
    expect(seq.sendingHours(new Date("2026-11-29T16:00:00Z"))).toBe(false); // Sunday
    const run = await seq.runSequences(async () => [], new Date("2026-11-30T16:00:00Z")); // Monday 10:00 Central
    expect(run.sent).toBe(3);
    const e1 = await getRecord<any>("marketing", "nurture-enrol", ids[0]);
    expect(e1).toMatchObject({ step: 1, status: "active" });
    expect(e1.next_at.slice(0, 10)).toBe("2026-12-07");
    // Links go through the app, signed; a forged one is refused.
    const tracked = seq.trackLinks("Book here: https://ledgerline.io/book-a-demo.", ids[0], 1);
    const path = /https:\/\/ops\.ledgerline\.example\/api\/public\/marketing(\/public\/r\/\S+?)\.$/.exec(tracked)![1];
    const click = await app.request(path);
    expect(click.status).toBe(302);
    expect(click.headers.get("location")).toBe("https://ledgerline.io/book-a-demo");
    expect((await app.request(path.replace(/.$/, path.endsWith("A") ? "B" : "A"))).status).toBe(404);
    expect((await getRecord<any>("marketing", "nurture-enrol", ids[0])).clicks).toBe(1);
    // A reply: emails stop, the SDR is told, the lead is OPEN in HubSpot.
    expect((await post(`/mkt4/enrolments/${ids[0]}/replied`)).status).toBe(200);
    expect((await getRecord<any>("marketing", "nurture-enrol", ids[0])).status).toBe("with sales");
    const log = (await get("/actions/log?process=MKT-4")) as any[];
    expect(log.filter((l) => l.channel === "email" && l.status === "dry-run").length).toBeGreaterThanOrEqual(3);
    expect(log.some((l) => l.channel === "hubspot" && /task/i.test(JSON.stringify(l)))).toBe(true);
    // Unsubscribe: a page first (mail scanners only GET), then the POST; never emailed again.
    const token = seq.token([ids[1], "u"]);
    expect((await app.request(`/public/u/${token}`)).status).toBe(200);
    expect((await getRecord<any>("marketing", "nurture-enrol", ids[1])).status).toBe("active");
    expect((await app.request(`/public/u/${token}`, { method: "POST" })).status).toBe(200);
    expect((await getRecord<any>("marketing", "nurture-enrol", ids[1])).status).toBe("unsubscribed");
    expect((await post("/mkt4/enrol", { lead_id: ids[1] })).body.error).toMatch(/unsubscribed|already/);
    // Signed SendGrid events only.
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    process.env.SENDGRID_WEBHOOK_PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const payload = JSON.stringify([{ email: e1.email, event: "open", timestamp: Math.floor(Date.now() / 1000), process: "MKT-4", ref: `${ids[2]}#1`, sg_event_id: "sg-1" }, { email: "x@y.example", event: "delivered" }]);
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = (sig: string) => ({ "content-type": "application/json", "x-twilio-email-event-webhook-signature": sig, "x-twilio-email-event-webhook-timestamp": ts });
    expect((await app.request("/public/sendgrid-events", { method: "POST", headers: headers("MEUCIQ=="), body: payload })).status).toBe(401);
    const good = await app.request("/public/sendgrid-events", { method: "POST", headers: headers(sign("sha256", Buffer.from(ts + payload), privateKey).toString("base64")), body: payload });
    expect(good.status).toBe(200);
    expect((await good.json() as any).recorded).toBe(1);
    expect((await getRecord<any>("marketing", "nurture-enrol", ids[2])).opens).toBe(1);
    delete process.env.SENDGRID_WEBHOOK_PUBLIC_KEY;
    const st = await get("/mkt4/stats");
    const g = st.sequences.find((s: any) => s.segment === "General" && s.status === "approved");
    expect(g).toMatchObject({ reached: 3, clicked: 1, replied: 1, unsubscribed: 1, with_sales: 1 });
    expect(g.steps[0]).toMatchObject({ email: 1, sent: 3, clicked: 1, replied: 1 });
    delete process.env.MOTHERSHIP_URL;
  });
  it("imports engagement from any email tool and lists the public paths in the manifest", async () => {
    const e = (await seq.enrolments()).find((x) => x.status === "active")!;
    const r = await post("/mkt4/engagement/import", { file: { name: "x.csv", text: `Email,Event,Date\n${e.email},Clicked,2026-12-01T10:00:00Z\nnobody@else.example,Opened,2026-12-01\n` } });
    expect(r.body).toEqual({ events: 1, not_matched: 1 });
    const m = await get("/manifest");
    expect(m.public).toEqual(expect.arrayContaining(["/public/r/*", "/public/u/*", "/public/sendgrid-events"]));
  });
});
