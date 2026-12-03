// Social channels: publish an approved post and read its engagement.
//
//   LinkedIn  company page, Posts API + organizationalEntityShareStatistics
//   Facebook  page feed, Graph API (+ reactions, comments, shares, insights)
//   X         API v2 tweets + public_metrics (OAuth 2 user token, refreshable)
//
// A channel is used when its credentials are in platform/.env; otherwise the
// post is marked "post it by hand" and nothing leaves the platform. Nothing is
// ever published without a person approving the post first (see marketing/social.ts).
// Written against the public API docs; exercised against fake APIs in tests,
// not against live accounts.

const env = (k: string) => process.env[k]?.trim() || "";

export interface Published { id: string; url: string }
export interface Metrics { impressions: number | null; reactions: number | null; comments: number | null; shares: number | null; clicks: number | null }
export interface Channel {
  name: string;
  /** Hard length limit of a post on this channel (characters). */
  limit: number;
  configured(): boolean;
  /** What to put in platform/.env (shown on Data & connections). */
  needs: string;
  publish(text: string, link?: string): Promise<Published>;
  metrics(ids: string[]): Promise<Record<string, Metrics>>;
  ping(): Promise<unknown>;
}

async function call(url: string, init: RequestInit & { json?: unknown } = {}): Promise<{ body: any; headers: Headers }> {
  const { json, ...rest } = init;
  const r = await fetch(url, {
    ...rest,
    headers: { Accept: "application/json", ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...(rest.headers as Record<string, string> ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}: ${text.slice(0, 250)}`);
  return { body: text ? JSON.parse(text) : null, headers: r.headers };
}

// ---------- LinkedIn (company page) ----------
const li = () => ({ Authorization: `Bearer ${env("LINKEDIN_ACCESS_TOKEN")}`, "LinkedIn-Version": env("LINKEDIN_VERSION") || "202410", "X-Restli-Protocol-Version": "2.0.0" });
const org = () => `urn:li:organization:${env("LINKEDIN_ORG_ID")}`;
export const linkedin: Channel = {
  name: "LinkedIn", limit: 3000,
  needs: "LINKEDIN_ACCESS_TOKEN (w_organization_social, r_organization_social) and LINKEDIN_ORG_ID",
  configured: () => Boolean(env("LINKEDIN_ACCESS_TOKEN") && env("LINKEDIN_ORG_ID")),
  async publish(text, link) {
    const { headers } = await call("https://api.linkedin.com/rest/posts", {
      method: "POST", headers: li(),
      json: {
        author: org(), commentary: text, visibility: "PUBLIC", lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        ...(link ? { content: { article: { source: link, title: text.split("\n")[0].slice(0, 200) } } } : {}),
      },
    });
    const id = headers.get("x-restli-id") ?? headers.get("x-linkedin-id") ?? "";
    if (!id) throw new Error("LinkedIn accepted the post but returned no id");
    return { id, url: `https://www.linkedin.com/feed/update/${id}` };
  },
  async metrics(ids) {
    const out: Record<string, Metrics> = {};
    const shares = ids.filter((i) => i.startsWith("urn:li:share:")), ugc = ids.filter((i) => i.startsWith("urn:li:ugcPost:"));
    const list = (xs: string[]) => `List(${xs.map(encodeURIComponent).join(",")})`;
    for (const [param, xs] of [["shares", shares], ["ugcPosts", ugc]] as const) {
      if (!xs.length) continue;
      const { body } = await call(`https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(org())}&${param}=${list(xs)}`, { headers: li() });
      for (const e of body?.elements ?? []) {
        const s = e.totalShareStatistics ?? {};
        out[e.share ?? e.ugcPost] = { impressions: s.impressionCount ?? null, reactions: s.likeCount ?? null, comments: s.commentCount ?? null, shares: s.shareCount ?? null, clicks: s.clickCount ?? null };
      }
    }
    return out;
  },
  ping: () => call(`https://api.linkedin.com/rest/organizations/${env("LINKEDIN_ORG_ID")}`, { headers: li() }),
};

// ---------- Facebook (page) ----------
const GRAPH = () => `https://graph.facebook.com/${env("FACEBOOK_GRAPH_VERSION") || "v21.0"}`;
export const facebook: Channel = {
  name: "Facebook", limit: 63206,
  needs: "FACEBOOK_PAGE_ID and FACEBOOK_PAGE_TOKEN (page token with pages_manage_posts, pages_read_engagement)",
  configured: () => Boolean(env("FACEBOOK_PAGE_ID") && env("FACEBOOK_PAGE_TOKEN")),
  async publish(text, link) {
    const form = new URLSearchParams({ message: text, access_token: env("FACEBOOK_PAGE_TOKEN"), ...(link ? { link } : {}) });
    const { body } = await call(`${GRAPH()}/${env("FACEBOOK_PAGE_ID")}/feed`, { method: "POST", body: form, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    return { id: body.id, url: `https://www.facebook.com/${body.id}` };
  },
  async metrics(ids) {
    const out: Record<string, Metrics> = {};
    const metric = env("FACEBOOK_IMPRESSIONS_METRIC") || "post_impressions";
    for (const id of ids) {
      const fields = `shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),insights.metric(${metric},post_clicks)`;
      const { body } = await call(`${GRAPH()}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(env("FACEBOOK_PAGE_TOKEN"))}`);
      const ins = new Map<string, number>((body?.insights?.data ?? []).map((m: any) => [m.name, m.values?.[0]?.value ?? null]));
      out[id] = { impressions: ins.get(metric) ?? null, reactions: body?.reactions?.summary?.total_count ?? null, comments: body?.comments?.summary?.total_count ?? null, shares: body?.shares?.count ?? 0, clicks: ins.get("post_clicks") ?? null };
    }
    return out;
  },
  ping: () => call(`${GRAPH()}/${env("FACEBOOK_PAGE_ID")}?fields=name&access_token=${encodeURIComponent(env("FACEBOOK_PAGE_TOKEN"))}`),
};

// ---------- X (OAuth 2 user context) ----------
let xToken = "";
async function xRefresh(): Promise<boolean> {
  if (!env("X_REFRESH_TOKEN") || !env("X_CLIENT_ID")) return false;
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: process.env.X_REFRESH_TOKEN!.trim(), client_id: env("X_CLIENT_ID") });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (env("X_CLIENT_SECRET")) headers.Authorization = `Basic ${Buffer.from(`${env("X_CLIENT_ID")}:${env("X_CLIENT_SECRET")}`).toString("base64")}`;
  const { body } = await call("https://api.x.com/2/oauth2/token", { method: "POST", body: form, headers });
  xToken = body.access_token;
  if (body.refresh_token) { process.env.X_REFRESH_TOKEN = body.refresh_token; console.warn("[x] new refresh token issued: copy it to X_REFRESH_TOKEN in .env"); }
  return true;
}
async function xCall(url: string, init: RequestInit & { json?: unknown } = {}) {
  const auth = () => ({ Authorization: `Bearer ${xToken || env("X_ACCESS_TOKEN")}` });
  try { return await call(url, { ...init, headers: { ...auth(), ...(init.headers as any ?? {}) } }); } catch (e) {
    if (/ 401:/.test(String(e)) && (await xRefresh())) return call(url, { ...init, headers: { ...auth(), ...(init.headers as any ?? {}) } });
    throw e;
  }
}
export const x: Channel = {
  name: "X", limit: 280,
  needs: "X_ACCESS_TOKEN (OAuth 2 user token with tweet.write, tweet.read), optional X_REFRESH_TOKEN + X_CLIENT_ID",
  configured: () => Boolean(env("X_ACCESS_TOKEN") || (env("X_REFRESH_TOKEN") && env("X_CLIENT_ID"))),
  async publish(text, link) {
    const full = link && !text.includes(link) ? `${text} ${link}` : text;
    const { body } = await xCall("https://api.x.com/2/tweets", { method: "POST", json: { text: full } });
    return { id: body.data.id, url: `https://x.com/i/web/status/${body.data.id}` };
  },
  async metrics(ids) {
    const out: Record<string, Metrics> = {};
    for (let i = 0; i < ids.length; i += 100) {
      const { body } = await xCall(`https://api.x.com/2/tweets?ids=${ids.slice(i, i + 100).join(",")}&tweet.fields=public_metrics`);
      for (const t of body?.data ?? []) {
        const m = t.public_metrics ?? {};
        out[t.id] = { impressions: m.impression_count ?? null, reactions: m.like_count ?? null, comments: m.reply_count ?? null, shares: (m.retweet_count ?? 0) + (m.quote_count ?? 0), clicks: null };
      }
    }
    return out;
  },
  ping: () => xCall("https://api.x.com/2/users/me"),
};

export const CHANNELS: Channel[] = [linkedin, facebook, x];
export const channelOf = (name: string) => CHANNELS.find((c) => c.name.toLowerCase() === String(name).toLowerCase());
