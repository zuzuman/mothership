// Google APIs used by the connectors: Analytics (GA4: website sessions per channel and per page)
// and Drive (the company's documents: policies, templates, battlecards, proposals).
//
// Credentials, in the order they are tried:
//   GOOGLE_SERVICE_ACCOUNT_JSON  the service account key, inline JSON (share the Drive folder and the
//                                GA4 property with the service account's email)
//   GOOGLE_REFRESH_TOKEN + GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET  an OAuth user (offline access)
//   GOOGLE_ACCESS_TOKEN          a short-lived token, for a quick test
// Reads only, except Gmail sending (lib/actions/mail.ts) when GMAIL_SENDER is set.
import { importPKCS8, SignJWT } from "jose";
import { getJson, postJson } from "./connectors.js";

const env = (k: string) => process.env[k]?.trim() || "";

export const SCOPES = {
  analytics: "https://www.googleapis.com/auth/analytics.readonly",
  drive: "https://www.googleapis.com/auth/drive.readonly",
  gmailSend: "https://www.googleapis.com/auth/gmail.send",
};

export const googleConfigured = () =>
  Boolean(env("GOOGLE_SERVICE_ACCOUNT_JSON") || (env("GOOGLE_REFRESH_TOKEN") && env("GOOGLE_CLIENT_ID") && env("GOOGLE_CLIENT_SECRET")) || env("GOOGLE_ACCESS_TOKEN"));

const tokens = new Map<string, { token: string; until: number }>();
export const resetGoogleTokens = () => tokens.clear();

/** An access token for one scope; cached until a minute before it expires. */
export async function googleToken(scope: string, subject = ""): Promise<string> {
  // subject: with a service account and domain-wide delegation, act as this user (e.g. send Gmail as them).
  const cacheKey = subject ? `${scope}|${subject}` : scope;
  const hit = tokens.get(cacheKey);
  if (hit && hit.until > Date.now()) return hit.token;
  let token: string, ttl = 3000;
  if (env("GOOGLE_SERVICE_ACCOUNT_JSON")) {
    const sa = JSON.parse(env("GOOGLE_SERVICE_ACCOUNT_JSON"));
    const key = await importPKCS8(String(sa.private_key).replace(/\\n/g, "\n"), "RS256");
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT(subject ? { scope, sub: subject } : { scope })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(sa.client_email).setAudience("https://oauth2.googleapis.com/token")
      .setIssuedAt(now).setExpirationTime(now + 3600)
      .sign(key);
    const r = await formPost("https://oauth2.googleapis.com/token", { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion });
    token = r.access_token; ttl = Number(r.expires_in ?? 3600);
  } else if (env("GOOGLE_REFRESH_TOKEN")) {
    const r = await formPost("https://oauth2.googleapis.com/token", { grant_type: "refresh_token", refresh_token: env("GOOGLE_REFRESH_TOKEN"), client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET") });
    token = r.access_token; ttl = Number(r.expires_in ?? 3600);
  } else token = env("GOOGLE_ACCESS_TOKEN");
  if (!token) throw new Error("Google did not return an access token");
  tokens.set(cacheKey, { token, until: Date.now() + (ttl - 60) * 1000 });
  return token;
}

async function formPost(url: string, body: Record<string, string>) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(body), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`oauth2.googleapis.com ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json() as Promise<any>;
}
const auth = async (scope: string) => ({ Authorization: `Bearer ${await googleToken(scope)}` });

// ---------- Google Analytics 4 (Data API) ----------
// GA4's default channel groups, in the data room's channel codes (web_funnel_monthly.csv).
const GA_CHANNEL: Record<string, string> = {
  "organic search": "organic_search", "paid search": "paid_search", "paid social": "paid_social", "organic social": "paid_social",
  direct: "direct", referral: "referral", email: "email", "organic video": "referral", "paid video": "paid_social", display: "paid_social",
  "cross-network": "paid_search", affiliates: "partner", "paid other": "paid_search", unassigned: "direct",
};
export const gaChannel = (group: string) => GA_CHANNEL[String(group ?? "").toLowerCase()] ?? String(group ?? "").toLowerCase().replace(/\s+/g, "_");

export const ga4 = {
  name: "Google Analytics",
  configured: () => Boolean(env("GA4_PROPERTY_ID")) && googleConfigured(),
  async report(body: unknown): Promise<any> {
    return postJsonAuth(`https://analyticsdata.googleapis.com/v1beta/properties/${env("GA4_PROPERTY_ID")}:runReport`, await auth(SCOPES.analytics), body);
  },
  /** Website sessions per month and channel (yyyy-mm, channel code, sessions). */
  async sessionsByChannel(from: string, to: string): Promise<{ month: string; channel: string; sessions: number }[]> {
    const out = new Map<string, number>();
    for (let offset = 0; offset < 100000; offset += 10000) {
      const d = await this.report({ dateRanges: [{ startDate: from, endDate: to }], dimensions: [{ name: "yearMonth" }, { name: "sessionDefaultChannelGroup" }], metrics: [{ name: "sessions" }], limit: 10000, offset });
      for (const r of d.rows ?? []) {
        const ym = String(r.dimensionValues?.[0]?.value ?? ""), month = `${ym.slice(0, 4)}-${ym.slice(4, 6)}`;
        const k = `${month}|${gaChannel(r.dimensionValues?.[1]?.value)}`;
        out.set(k, (out.get(k) ?? 0) + Number(r.metricValues?.[0]?.value ?? 0));
      }
      if (!d.rows || d.rows.length < 10000) break;
    }
    return [...out].map(([k, sessions]) => { const [month, channel] = k.split("|"); return { month, channel, sessions }; });
  },
  /** Sessions per page path over a date range (blog posts, help articles). */
  async sessionsByPage(from: string, to: string, pathPrefix = ""): Promise<Map<string, number>> {
    const m = new Map<string, number>();
    for (let offset = 0; offset < 200000; offset += 10000) {
      const d = await this.report({ dateRanges: [{ startDate: from, endDate: to }], dimensions: [{ name: "pagePath" }], metrics: [{ name: "sessions" }], limit: 10000, offset,
        ...(pathPrefix ? { dimensionFilter: { filter: { fieldName: "pagePath", stringFilter: { matchType: "BEGINS_WITH", value: pathPrefix } } } } : {}) });
      for (const r of d.rows ?? []) { const p = normPath(r.dimensionValues?.[0]?.value); m.set(p, (m.get(p) ?? 0) + Number(r.metricValues?.[0]?.value ?? 0)); }
      if (!d.rows || d.rows.length < 10000) break;
    }
    return m;
  },
  ping: async () => ga4.report({ dateRanges: [{ startDate: "7daysAgo", endDate: "today" }], metrics: [{ name: "sessions" }], limit: 1 }),
};
/** "/blog/post-a/?utm=x" and "https://site/blog/post-a" both become "/blog/post-a". */
export const normPath = (p: string) => { const s = String(p ?? ""); let path = s; try { path = new URL(s, "https://x.example").pathname; } catch { /* keep */ } return path.replace(/\/+$/, "").toLowerCase() || "/"; };

async function postJsonAuth(url: string, headers: Record<string, string>, body: unknown) {
  return postJson(url, headers, body);
}

// ---------- Google Drive (documents) ----------
export interface LiveDoc { name: string; path: string; text: string; updated: string; source: string }
const DOC_EXPORT: Record<string, string> = {
  "application/vnd.google-apps.document": "text/markdown",
  "application/vnd.google-apps.spreadsheet": "text/csv",
};
export const drive = {
  name: "Google Drive",
  configured: () => Boolean(env("GOOGLE_DRIVE_FOLDER_ID")) && googleConfigured(),
  /** Every document under the folder (sub-folders become path segments: templates/, proposals/). Google Docs are exported as Markdown. */
  async docs(): Promise<LiveDoc[]> {
    const h = await auth(SCOPES.drive);
    const out: LiveDoc[] = [];
    const walk = async (folder: string, prefix: string, depth: number) => {
      let pageToken = "";
      do {
        const q = encodeURIComponent(`'${folder}' in parents and trashed = false`);
        const d = await getJson(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=nextPageToken,files(id,name,mimeType,modifiedTime)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true${pageToken ? `&pageToken=${pageToken}` : ""}`, h);
        for (const f of d.files ?? []) {
          if (f.mimeType === "application/vnd.google-apps.folder") { if (depth < 4) await walk(f.id, `${prefix}${slug(f.name)}/`, depth + 1); continue; }
          const exportAs = DOC_EXPORT[f.mimeType];
          const isText = /\.(md|txt|markdown)$/i.test(f.name) || /^text\//.test(f.mimeType);
          if (!exportAs && !isText) continue;
          const url = exportAs ? `https://www.googleapis.com/drive/v3/files/${f.id}/export?mimeType=${encodeURIComponent(exportAs)}` : `https://www.googleapis.com/drive/v3/files/${f.id}?alt=media&supportsAllDrives=true`;
          const text = await getText(url, h);
          const base = f.name.replace(/\.(md|txt|markdown)$/i, "");
          out.push({ name: `${slug(base)}.${exportAs === "text/csv" ? "csv" : "md"}`, path: `${prefix}${slug(base)}.${exportAs === "text/csv" ? "csv" : "md"}`, text, updated: String(f.modifiedTime ?? "").slice(0, 10), source: "Google Drive" });
        }
        pageToken = d.nextPageToken ?? "";
      } while (pageToken);
    };
    await walk(env("GOOGLE_DRIVE_FOLDER_ID"), "", 0);
    return out;
  },
  ping: async () => getJson(`https://www.googleapis.com/drive/v3/files/${env("GOOGLE_DRIVE_FOLDER_ID")}?fields=id,name&supportsAllDrives=true`, await auth(SCOPES.drive)),
};

/** "Collections Policy (v3)" -> "collections_policy_v3": the data room's file-name style. */
export const slug = (s: string) => String(s ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

export async function getText(url: string, headers: Record<string, string>): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    if (r.ok) return r.text();
    if ((r.status === 429 || r.status >= 500) && attempt < 3) { await new Promise((res) => setTimeout(res, 500 * 2 ** attempt)); continue; }
    throw new Error(`${new URL(url).host} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}
