// Google Trends: how much people search for a topic, and what they search for around it.
//   Live      SERPAPI_API_KEY (SerpApi's Google Trends engine; Google's own Trends API is an alpha for approved
//             testers only, so it is not used yet). Cached 12 hours per query.
//   No key    import the CSV that trends.google.com downloads ("Interest over time", the arrow button); it is kept
//             per term. Every topic also gets a link to Google Trends to look by hand.
import { api, env } from "./actions/http.js";
import { registerSystem } from "./actions/registry.js";
import { getRecords, putRecord } from "./store.js";

export interface Series { term: string; points: { date: string; value: number }[]; source: string; geo: string; fetched_at: string }
export const trendsConfigured = () => Boolean(env("SERPAPI_API_KEY"));
registerSystem({ name: "Google Trends (SerpApi)", configured: trendsConfigured, needs: "SERPAPI_API_KEY (serpapi.com, Google Trends engine). Without it, import a CSV from trends.google.com.", ping: () => api("GET", `https://serpapi.com/account.json?api_key=${encodeURIComponent(env("SERPAPI_API_KEY"))}`) });

export const trendsLink = (terms: string[], geo = "US") => `https://trends.google.com/trends/explore?date=today%2012-m&geo=${encodeURIComponent(geo)}&q=${terms.map((t) => encodeURIComponent(t)).join(",")}`;
const cache = new Map<string, { at: number; v: any }>();
async function serp(params: Record<string, string>) {
  const key = JSON.stringify(params);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 12 * 3600_000) return hit.v;
  const q = new URLSearchParams({ engine: "google_trends", ...params, api_key: env("SERPAPI_API_KEY") });
  const v = await api("GET", `https://serpapi.com/search.json?${q}`);
  cache.set(key, { at: Date.now(), v });
  return v;
}

/** Interest over the last 12 months for up to 5 terms (SerpApi), else what was imported. */
export async function interest(terms: string[], geo = "US"): Promise<Series[]> {
  const list = terms.map((t) => t.trim()).filter(Boolean).slice(0, 5);
  if (!list.length) return [];
  if (trendsConfigured()) {
    const r = await serp({ q: list.join(","), data_type: "TIMESERIES", date: "today 12-m", geo });
    const out = list.map((term) => ({ term, points: [] as { date: string; value: number }[], source: "Google Trends (SerpApi)", geo, fetched_at: new Date().toISOString() }));
    for (const row of r.interest_over_time?.timeline_data ?? []) {
      const date = row.timestamp ? new Date(Number(row.timestamp) * 1000).toISOString().slice(0, 10) : String(row.date ?? "");
      for (const v of row.values ?? []) { const s = out.find((x) => x.term.toLowerCase() === String(v.query ?? "").toLowerCase()) ?? out[v.query_index ?? 0]; s?.points.push({ date, value: Number(v.extracted_value ?? 0) }); }
    }
    for (const s of out) await putRecord("trends", "series", `${geo}:${s.term.toLowerCase()}`, s);
    return out;
  }
  const saved = await getRecords<Series>("trends", "series");
  return list.map((term) => saved.find((s) => s.term.toLowerCase() === term.toLowerCase() && s.geo === geo) ?? saved.find((s) => s.term.toLowerCase() === term.toLowerCase())).filter((x): x is Series => Boolean(x));
}

/** Searches rising around a term (SerpApi only). */
export async function rising(term: string, geo = "US"): Promise<{ query: string; value: string }[]> {
  if (!trendsConfigured() || !term.trim()) return [];
  const r = await serp({ q: term.trim(), data_type: "RELATED_QUERIES", date: "today 12-m", geo });
  return (r.related_queries?.rising ?? []).slice(0, 8).map((x: any) => ({ query: String(x.query), value: String(x.value ?? x.extracted_value ?? "") }));
}

/** Last 3 months against the 3 before: "+24%". */
export function momentum(s?: Series) {
  if (!s || s.points.length < 8) return null;
  const v = s.points.map((p) => p.value), n = v.length, k = Math.max(4, Math.round(n / 4));
  const recent = v.slice(n - k).reduce((a, b) => a + b, 0) / k, before = v.slice(n - 2 * k, n - k).reduce((a, b) => a + b, 0) / k;
  return before ? (recent - before) / before : null;
}

/** The CSV trends.google.com downloads: a title line, then "Week,term: (Country),...". */
export async function importTrendsCsv(csv: string) {
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  const h = lines.findIndex((l) => /^(week|day|month)\s*,/i.test(l.trim()));
  if (h < 0) throw new Error("not a Google Trends export: no Week/Day/Month header line");
  const head = lines[h].split(",");
  const terms = head.slice(1).map((x) => x.replace(/:\s*\(.*\)\s*$/, "").trim());
  const geo = /\(([^)]+)\)/.exec(head[1] ?? "")?.[1] ?? "worldwide";
  const series: Series[] = terms.map((term) => ({ term, points: [], source: "trends.google.com export", geo: /united states/i.test(geo) ? "US" : geo, fetched_at: new Date().toISOString() }));
  for (const l of lines.slice(h + 1)) {
    const c = l.split(",");
    c.slice(1).forEach((x, i) => { const v = Number(String(x).replace("<1", "0.5")); if (series[i] && Number.isFinite(v)) series[i].points.push({ date: c[0], value: v }); });
  }
  for (const s of series) await putRecord("trends", "series", `${s.geo}:${s.term.toLowerCase()}`, s);
  return { terms, points: series[0]?.points.length ?? 0 };
}
