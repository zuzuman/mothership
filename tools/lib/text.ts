// Small, dependency-free text tools: tokenising, TF-IDF, cosine similarity,
// greedy clustering, BM25 search, fuzzy string similarity. Free and fast, so
// the LLM only sees what these have already narrowed down.
const STOP = new Set("a an and are as at be been but by can cant could did do does for from had has have how i if in into is it its me my no not of on or our please so than thanks that the their them then there this to too was we were what when where which who will with would you your hi hello hey team help need needs issue question regards thank".split(" "));

export const tokens = (s: string) => String(s ?? "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem);
function stem(w: string) {
  if (w.length <= 4 || /(ss|us|is)$/.test(w)) return w;
  if (w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ed")) return w.slice(0, -2);
  if (/(sh|ch|x|z)es$/.test(w)) return w.slice(0, -2);
  return w.endsWith("s") ? w.slice(0, -1) : w;
}

export type Vec = Map<string, number>;
export function tfidf(docs: string[]): { vecs: Vec[]; idf: Map<string, number> } {
  const toks = docs.map(tokens);
  const df = new Map<string, number>();
  for (const t of toks) for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = new Map([...df].map(([w, n]) => [w, Math.log((docs.length + 1) / (n + 1)) + 1]));
  const vecs = toks.map((t) => {
    const v: Vec = new Map();
    for (const w of t) v.set(w, (v.get(w) ?? 0) + 1);
    let norm = 0;
    for (const [w, c] of v) { const x = c * (idf.get(w) ?? 1); v.set(w, x); norm += x * x; }
    norm = Math.sqrt(norm) || 1;
    for (const [w, x] of v) v.set(w, x / norm);
    return v;
  });
  return { vecs, idf };
}
export function cosine(a: Vec, b: Vec) { let s = 0; const [x, y] = a.size < b.size ? [a, b] : [b, a]; for (const [w, v] of x) s += v * (y.get(w) ?? 0); return s; }

/** Greedy single-pass clustering: each doc joins the most similar cluster above the threshold. */
export function cluster(docs: string[], threshold = 0.35): number[][] {
  const { vecs } = tfidf(docs);
  const clusters: { members: number[]; centroid: Vec }[] = [];
  vecs.forEach((v, i) => {
    let best = -1, bestSim = threshold;
    clusters.forEach((c, ci) => { const s = cosine(v, c.centroid); if (s > bestSim) { bestSim = s; best = ci; } });
    if (best < 0) clusters.push({ members: [i], centroid: new Map(v) });
    else { const c = clusters[best]; c.members.push(i); for (const [w, x] of v) c.centroid.set(w, (c.centroid.get(w) ?? 0) + x); }
  });
  return clusters.map((c) => c.members);
}

/** Top distinctive words of a group of docs (for labelling clusters and topics). */
export function keywords(docs: string[], n = 5, background?: string[]): string[] {
  const bg = tfidf(background ?? docs).idf;
  const counts = new Map<string, number>();
  for (const d of docs) for (const w of new Set(tokens(d))) counts.set(w, (counts.get(w) ?? 0) + 1);
  return [...counts].map(([w, c]) => [w, c * (bg.get(w) ?? 1)] as const).sort((a, b) => b[1] - a[1]).slice(0, n).map(([w]) => w);
}

/** BM25 retriever over any items. */
export class Search<T> {
  private docs: { item: T; tf: Map<string, number>; len: number }[] = [];
  private df = new Map<string, number>();
  private avg = 1;
  constructor(items: T[], text: (t: T) => string) {
    for (const item of items) {
      const toks = tokens(text(item));
      const tf = new Map<string, number>();
      toks.forEach((t) => tf.set(t, (tf.get(t) ?? 0) + 1));
      tf.forEach((_, t) => this.df.set(t, (this.df.get(t) ?? 0) + 1));
      this.docs.push({ item, tf, len: toks.length });
    }
    this.avg = this.docs.reduce((s, d) => s + d.len, 0) / Math.max(1, this.docs.length);
  }
  search(q: string, k = 5): { item: T; score: number }[] {
    const qt = [...new Set(tokens(q))], N = this.docs.length;
    return this.docs.map((d) => {
      let s = 0;
      for (const t of qt) { const f = d.tf.get(t); if (!f) continue; const idf = Math.log(1 + (N - (this.df.get(t) ?? 0) + 0.5) / ((this.df.get(t) ?? 0) + 0.5)); s += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.len / this.avg)))); }
      return { item: d.item, score: s };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
  }
}

// ---------- names ----------
const LEGAL = /\b(llp|llc|inc|ltd|plc|co|corp|company|group|the|cpas?|accountants?|tax advisors?|law|legal|architects?|design studio|engineering|engineers|advisory|consulting|strategy|partners|agency|creative|media)\b/g;
export const normName = (s: string) => String(s ?? "").toLowerCase().replace(/\+/g, " and ").replace(/&/g, " and ").replace(/[^a-z0-9 ]/g, " ").replace(LEGAL, " ").replace(/\band\b/g, " ").replace(/\s+/g, " ").trim();
const grams = (s: string) => { const t = ` ${s} `; const g = new Set<string>(); for (let i = 0; i < t.length - 2; i++) g.add(t.slice(i, i + 3)); return g; };
const jaccard = (x: string, y: string) => { if (!x || !y) return 0; if (x === y) return 1; const A = grams(x), B = grams(y); let inter = 0; for (const g of A) if (B.has(g)) inter++; return inter / (A.size + B.size - inter); };
/** Name with only legal forms removed: keeps "Agency" vs "Tax Advisors", so different firms of one family name stay apart. */
const FORM = /\b(llp|llc|pllc|inc|ltd|plc|pc|co|corp|company|the)\b/g;
export const strictName = (s: string) => String(s ?? "").toLowerCase().replace(/\+/g, " and ").replace(/&/g, " and ").replace(/[^a-z0-9 ]/g, " ").replace(FORM, " ").replace(/\band\b/g, " ").replace(/\s+/g, " ").trim();
/** 0..1 similarity of two names (trigram Jaccard). Loose (descriptors like "Law", "Partners" removed)
 *  catches "Brandt" vs "Brandt Partners"; the strict part keeps "Dubois Agency" and "Dubois Legal" apart. */
const DESCRIPTOR = /\b(cpas?|accountants?|tax advisors?|law|legal|architects?|design studio|engineering|engineers|advisory|consulting|strategy|partners|agency|creative|media)\b/g;
const descriptors = (s: string) => new Set((strictName(s).match(DESCRIPTOR) ?? []).map((d) => d.replace(/s$/, "")));
/** Can `input` (a name typed in another system) refer to `customer`? Dropping the kind of firm is a normal
 *  variant ("Brandt" for "Brandt CPAs"); adding one ("Jensen Architects" for "Jensen LLP") or changing it is another firm. */
export const compatibleKinds = (input: string, customer: string) => { const di = descriptors(input), dc = descriptors(customer); return !di.size || [...di].some((d) => dc.has(d)); };
/** Similarity of the distinctive part of the name only (family names), for typo-level matching. */
export const coreSimilarity = (a: string, b: string) => {
  const x = normName(a), y = normName(b);
  if (x.split(" ").length !== y.split(" ").length) return 0; // "Whitfield" vs "Whitfield & Xu": another firm
  return jaccard(x, y);
};
export function nameSimilarity(a: string, b: string) {
  const loose = jaccard(normName(a), normName(b));
  if (!loose) return 0;
  const strict = jaccard(strictName(a), strictName(b));
  // Both names say what kind of firm they are, and the kinds differ: "Jensen Architects" is not "Jensen Law"
  const da = descriptors(a), db = descriptors(b);
  if (da.size && db.size && ![...da].some((d) => db.has(d))) return 0.6 * strict;
  return 0.5 * loose + 0.5 * strict;
}
export const domainOf = (email: string) => String(email ?? "").toLowerCase().split("@")[1] ?? "";
