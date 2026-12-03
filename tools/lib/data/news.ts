// Competitor news from RSS / Atom feeds: Google News searches per competitor
// by default, plus any feeds added in the MKT-7 settings (a competitor's own
// blog or press page, an industry site).
//
// Keeps only what a feed publishes: headline, source, date, link and a short
// snippet (max 300 characters). Full articles are never fetched or stored:
// people follow the link to read them.

export interface FeedItem { title: string; url: string; published_at: string; source: string; snippet: string }
export interface NewsSource { competitor: string; url: string; label: string }

const decode = (s: string) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
const strip = (s: string) => decode(decode(s).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const tag = (xml: string, name: string) => new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(xml)?.[1] ?? "";
const attr = (xml: string, name: string, a: string) => new RegExp(`<${name}\\s[^>]*${a}="([^"]*)"`, "i").exec(xml)?.[1] ?? "";
const stamp = (v: string) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 19).replace("T", " ") : ""; };

/** RSS 2.0 <item> or Atom <entry>. Google News titles end in " - Publisher": split it off. */
export function parseFeed(xml: string, fallbackSource = ""): FeedItem[] {
  const blocks = [...xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map((m) => m[2]);
  return blocks.map((b) => {
    let title = strip(tag(b, "title"));
    let source = strip(tag(b, "source")) || fallbackSource;
    const dash = / - ([^-]{2,60})$/.exec(title);
    if (dash && (!source || source === dash[1])) { source = dash[1]; title = title.slice(0, dash.index); }
    const url = strip(tag(b, "link")) || attr(b, "link", "href") || strip(tag(b, "guid"));
    const snippet = strip(tag(b, "description") || tag(b, "summary") || tag(b, "content")).replace(title, "").trim().slice(0, 300);
    return { title, url, published_at: stamp(tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date")), source, snippet };
  }).filter((i) => i.title && i.url);
}

/** Default searches: one Google News query per competitor, limited to our market's words. */
export function defaultSources(competitors: string[], words = 'invoicing OR billing OR "time tracking" OR "practice management"'): NewsSource[] {
  return competitors.map((c) => ({ competitor: c, label: `Google News: ${c}`, url: `https://news.google.com/rss/search?q=${encodeURIComponent(`"${c}" (${words}) when:30d`)}&hl=en-US&gl=US&ceid=US:en` }));
}

/** Settings text, one per line: "Competitor | https://feed.url" (lines starting with # are ignored). */
export function parseSources(text: string): NewsSource[] {
  return String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const [competitor, url] = l.split("|").map((x) => x.trim());
    return url && /^https?:\/\//.test(url) ? { competitor, url, label: new URL(url).host } : null;
  }).filter((x): x is NewsSource => Boolean(x));
}

export async function fetchFeed(src: NewsSource): Promise<FeedItem[]> {
  const r = await fetch(src.url, { headers: { Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml", "User-Agent": "LedgerlineOps/1.0 (competitor news monitor)" }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${new URL(src.url).host} ${r.status}`);
  return parseFeed(await r.text(), src.label);
}

/** Same story from several outlets or feeds = one item (headline words compared). */
export function sameStory(a: string, b: string): boolean {
  const words = (s: string) => new Set(s.toLowerCase().replace(/^(report|update|analysis):\s*/i, "").split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / Math.min(A.size, B.size) >= 0.8;
}
