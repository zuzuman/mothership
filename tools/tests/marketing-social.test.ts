// MKT-6 social posts and MKT-7 competitor news: feed parsing, the namesake
// filter, post checks, the three channel APIs (fake servers) and the full
// draft -> approve -> publish -> engagement flow through the marketing app.
import { afterEach, describe, expect, it, vi } from "vitest";
import { facebook, linkedin, x } from "../lib/data/social.js";
import { parseFeed, parseSources, sameStory } from "../lib/data/news.js";

const KEYS = ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_ORG_ID", "FACEBOOK_PAGE_ID", "FACEBOOK_PAGE_TOKEN", "X_ACCESS_TOKEN", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "LLM_API_KEY"];
afterEach(() => { vi.unstubAllGlobals(); for (const k of KEYS) delete process.env[k]; });
const res = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

describe("news feeds", () => {
  it("reads Google News RSS and Atom, splits the publisher off the headline, keeps only a short snippet", () => {
    const rss = `<rss><channel><item><title>Clockwork launches invoicing - Practice Tech Weekly</title><link>https://news.example/a</link><pubDate>Tue, 27 Oct 2026 08:00:00 GMT</pubDate><description>&lt;a href="x"&gt;Clockwork launches invoicing&lt;/a&gt; Invoicing is now included in every plan. ${"x".repeat(400)}</description><source url="https://ptw.example">Practice Tech Weekly</source></item></channel></rss>`;
    const [i] = parseFeed(rss);
    expect(i).toMatchObject({ title: "Clockwork launches invoicing", url: "https://news.example/a", source: "Practice Tech Weekly", published_at: "2026-10-27 08:00:00" });
    expect(i.snippet.startsWith("Invoicing is now included")).toBe(true);
    expect(i.snippet.length).toBeLessThanOrEqual(300);
    const atom = `<feed><entry><title>TallyPro adds approvals</title><link href="https://tallypro.example/blog/1"/><updated>2026-10-01T10:00:00Z</updated><summary>Approvals on Team.</summary></entry></feed>`;
    expect(parseFeed(atom, "tallypro.example")[0]).toMatchObject({ title: "TallyPro adds approvals", url: "https://tallypro.example/blog/1", source: "tallypro.example" });
    expect(parseSources("# comment\nClockwork | https://clockwork.example/rss\nbad line")).toEqual([{ competitor: "Clockwork", url: "https://clockwork.example/rss", label: "clockwork.example" }]);
    expect(sameStory("Update: Billwise raises prices 20% for teams", "Billwise raises prices 20% for teams over 10 users")).toBe(true);
  });
});

describe("channels (fake APIs)", () => {
  it("LinkedIn: posts as the company page and maps share statistics", async () => {
    Object.assign(process.env, { LINKEDIN_ACCESS_TOKEN: "t", LINKEDIN_ORG_ID: "123" });
    const f = vi.fn(async (url: string, init: any) => url.endsWith("/rest/posts")
      ? res("", 201, { "x-restli-id": "urn:li:share:999" })
      : res({ elements: [{ share: "urn:li:share:999", totalShareStatistics: { impressionCount: 1200, likeCount: 30, commentCount: 4, shareCount: 2, clickCount: 15 } }] }));
    vi.stubGlobal("fetch", f);
    const p = await linkedin.publish("Hello firms", "https://ledgerline.io/blog/b-1");
    expect(p).toEqual({ id: "urn:li:share:999", url: "https://www.linkedin.com/feed/update/urn:li:share:999" });
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body).toMatchObject({ author: "urn:li:organization:123", commentary: "Hello firms", visibility: "PUBLIC", content: { article: { source: "https://ledgerline.io/blog/b-1" } } });
    expect((f.mock.calls[0] as any)[1].headers["LinkedIn-Version"]).toMatch(/^\d{6}$/);
    expect((await linkedin.metrics(["urn:li:share:999"]))["urn:li:share:999"]).toEqual({ impressions: 1200, reactions: 30, comments: 4, shares: 2, clicks: 15 });
  });
  it("Facebook: posts to the page feed and reads reactions, comments, shares and insights", async () => {
    Object.assign(process.env, { FACEBOOK_PAGE_ID: "p1", FACEBOOK_PAGE_TOKEN: "tok" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/feed") ? res({ id: "p1_55" })
      : res({ shares: { count: 3 }, reactions: { summary: { total_count: 12 } }, comments: { summary: { total_count: 2 } }, insights: { data: [{ name: "post_impressions", values: [{ value: 640 }] }, { name: "post_clicks", values: [{ value: 9 }] }] } })));
    expect(await facebook.publish("Hi", "https://l.io")).toEqual({ id: "p1_55", url: "https://www.facebook.com/p1_55" });
    expect((await facebook.metrics(["p1_55"])).p1_55).toEqual({ impressions: 640, reactions: 12, comments: 2, shares: 3, clicks: 9 });
  });
  it("X: tweets with the link appended and maps public metrics", async () => {
    process.env.X_ACCESS_TOKEN = "t";
    const f = vi.fn(async (url: string) => url.endsWith("/2/tweets") ? res({ data: { id: "77" } }) : res({ data: [{ id: "77", public_metrics: { impression_count: 500, like_count: 8, reply_count: 1, retweet_count: 2, quote_count: 1 } }] }));
    vi.stubGlobal("fetch", f);
    await x.publish("Short post", "https://l.io/a");
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).text).toBe("Short post https://l.io/a");
    expect((await x.metrics(["77"]))["77"]).toEqual({ impressions: 500, reactions: 8, comments: 1, shares: 3, clicks: null });
  });
});

describe("marketing app: social posts and competitor news", () => {
  const json = async (app: any, path: string, body?: unknown) => {
    const r = await app.request(path, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };

  it("checks a post before approval: length on X (links count 23), customer names, prices, competitors", async () => {
    const { postChecks, lengthOn } = await import("../marketing/social.js");
    expect(lengthOn("X", `${"a".repeat(250)} https://ledgerline.io/blog/a-very-long-path-indeed`)).toBe(274);
    const { data } = await import("../lib/data/hub.js");
    const customer = (await data()).customers.find((c) => c.name.length > 10)!.name;
    const checks = await postChecks("LinkedIn", `${customer} cut billing time. Growth is $650 per seat, unlike ${(await import("../lib/competitors.js")).competitorsOf(await data())[0]}. {link}`);
    const bad = checks.filter((c) => !c.ok).map((c) => c.label);
    expect(bad).toEqual(expect.arrayContaining(["Names a customer: get their OK first", "Price not on the price list", "Names a competitor: keep it factual", "No placeholders left"]));
  });

  it("drafts need approval; approved posts publish (or go to 'post by hand'); engagement is collected", async () => {
    const { app } = await import("../marketing/server.js");
    // No AI key: generation falls back to the rules version, per channel.
    const { data } = await import("../lib/data/hub.js");
    const blog = (await data()).blog_posts.find((b) => b.body)!;
    const g = await json(app, "/mkt6/generate", { source: { kind: "blog", id: blog.post_id }, channels: ["LinkedIn", "X"] });
    expect(g.status).toBe(200);
    expect(g.body.posts.map((p: any) => p.channel)).toEqual(["LinkedIn", "X"]);
    expect(g.body.written_by).toMatch(/^rules/);

    const saved = await json(app, "/mkt6/posts", { posts: [{ channel: "LinkedIn", text: "Month-end billing in one day: what changed at a 40-person firm." }, { channel: "Facebook", text: "How long does month-end billing take your firm?" }], link: "", topic: "how-to" });
    expect(saved.body.saved).toBe(2);
    const items = (await (await app.request("/work/items?kind=social-post")).json()) as any[];
    const li = items.find((i) => i.title.startsWith("LinkedIn"))!;
    const fb = items.find((i) => i.title.startsWith("Facebook"))!;
    expect(li.lane).toBe("draft");
    expect(li.draft.limit).toBe(3000);

    // LinkedIn connected (fake): approving publishes it, with the edited text.
    Object.assign(process.env, { LINKEDIN_ACCESS_TOKEN: "t", LINKEDIN_ORG_ID: "123" });
    const f = vi.fn(async (url: string) => url.endsWith("/rest/posts") ? res("", 201, { "x-restli-id": "urn:li:share:1" }) : res({ elements: [{ share: "urn:li:share:1", totalShareStatistics: { impressionCount: 900, likeCount: 20, commentCount: 1, shareCount: 1, clickCount: 7 } }] }));
    vi.stubGlobal("fetch", f);
    const ok = await json(app, `/work/items/${encodeURIComponent(li.id)}/decide`, { action: "approve", draft: { body: "Edited: month-end billing in one day." } });
    expect(ok.status).toBe(200);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).commentary).toBe("Edited: month-end billing in one day.");

    // Facebook not connected: approval moves it to "post by hand".
    await json(app, `/work/items/${encodeURIComponent(fb.id)}/decide`, { action: "approve" });
    const after = (await (await app.request("/work/items?kind=social-post")).json()) as any[];
    const manual = after.find((i) => i.lane === "manual")!;
    expect(manual.title).toMatch(/^Facebook/);
    await json(app, `/work/items/${encodeURIComponent(manual.id)}/decide`, { action: "done", note: "Posted: https://www.facebook.com/p1_9" });

    const posts = (await (await app.request("/mkt6/posts")).json()) as any[];
    expect(posts.find((p) => p.channel === "LinkedIn")).toMatchObject({ state: "published", platform_id: "urn:li:share:1" });
    expect(posts.find((p) => p.channel === "Facebook")).toMatchObject({ state: "published", url: "https://www.facebook.com/p1_9" });
    expect((await json(app, "/mkt6/collect", {})).body.updated).toBe(1);
    const perf = (await (await app.request("/mkt6/performance?days=400")).json()) as any;
    // No made-up history: performance is built from the posts published here.
    expect(perf.posts).toBeGreaterThanOrEqual(1);
    expect(perf.by_channel.map((c: any) => c.key ?? c.channel)).toContain("LinkedIn");
  });

  it("competitor news: namesakes filtered out, approved lines reach the battlecards", async () => {
    const { app } = await import("../marketing/server.js");
    const { refreshNews } = await import("../marketing/news.js");
    const { competitorList } = await import("../lib/competitors.js");
    const co = (await competitorList())[0];
    // Fake news feeds: real stories about a competitor from the battlecards, and a namesake (a golf event).
    const rss = (items: [string, string][]) => `<rss><channel>${items.map(([t, d], i) => `<item><title>${t} - Trade Weekly</title><link>https://news.test/${encodeURIComponent(co)}/${i}</link><pubDate>${d}</pubDate><description>${t}</description></item>`).join("")}</channel></rss>`;
    vi.stubGlobal("fetch", vi.fn(async () => res(rss([
      [`${co} raises prices 15% for billing software teams`, "Tue, 27 Oct 2026 08:00:00 GMT"],
      [`${co} launches invoicing integration with QuickBooks`, "Mon, 19 Oct 2026 08:00:00 GMT"],
      [`${co} Open golf tournament: final round results`, "Sun, 25 Oct 2026 08:00:00 GMT"],
    ]))));
    await refreshNews();
    vi.unstubAllGlobals();
    const all = (await (await app.request("/mkt7/news?days=400")).json()) as any[];
    const play = all.find((n) => /golf tournament/.test(n.title));
    expect(play.about_competitor).toBe(false);
    const review = (await (await app.request("/mkt7/review")).json()) as any[];
    expect(review.some((n) => /Orange|golf|energy|robotics/i.test(n.title))).toBe(false);
    const items = (await (await app.request("/work/items?kind=competitor-news")).json()) as any[];
    expect(items.length).toBeGreaterThanOrEqual(1);
    const it0 = items[0];
    await json(app, `/work/items/${encodeURIComponent(it0.id)}/decide`, { action: "approve", draft: { body: "Edited battlecard line." } });
    const lines = (await (await app.request("/mkt7/lines")).json()) as any[];
    expect(lines[0]).toMatchObject({ line: "Edited battlecard line." });
  });
});

describe("with tool auth on (as in Docker)", () => {
  it("Social posts endpoints work for a signed-in person (no internal call without a token)", async () => {
    const { SignJWT } = await import("jose");
    const { app } = await import("../marketing/server.js");
    const prev = process.env.TOOL_AUTH;
    delete process.env.TOOL_AUTH;
    try {
      const tok = await new SignJWT({ name: "Tom", team: "marketing", role: "lead", allowedTools: ["marketing"] }).setProtectedHeader({ alg: "HS256" }).setSubject("tom@x").setAudience("marketing").setIssuedAt().setExpirationTime("5m").sign(new TextEncoder().encode(process.env.TOOL_JWT_SECRET || "dev-secret-change-me"));
      const h = { Authorization: `Bearer ${tok}` };
      expect((await app.request("/mkt6/posts")).status).toBe(401);
      for (const p of ["/mkt6/sources", "/mkt6/performance", "/mkt6/queue", "/mkt7/review", "/work/items"]) {
        const r = await app.request(p, { headers: h });
        expect(r.status, p).toBe(200);
      }
      const src = await (await app.request("/mkt6/sources", { headers: h })).json();
      expect(src.topics.length).toBeGreaterThan(0);
      expect(src.warnings).toEqual([]);
      const g = await app.request("/mkt6/generate", { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify({ source: { kind: "topic", id: src.topics[0].id }, channels: ["X"] }) });
      expect(g.status).toBe(200);
    } finally { if (prev === undefined) delete process.env.TOOL_AUTH; else process.env.TOOL_AUTH = prev; }
  });
});

