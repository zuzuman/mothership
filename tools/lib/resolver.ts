// Customer resolver (OPS-2 as a component). Turns whatever a record carries
// (an email, a company name as typed in HubSpot or Zendesk, a bank payer name,
// free text) into one customer_id with a confidence and the method used.
import { data, type Hub } from "./data/hub.js";
import type { Customer } from "./data/schema.js";
import { compatibleKinds, coreSimilarity, domainOf, nameSimilarity, normName, strictName } from "./text.js";

export interface Resolution {
  customer_id: string; name: string; confidence: number; method: "id" | "email" | "domain" | "exact-name" | "fuzzy-name" | "none";
  /** When not sure enough to link (below 0.6): the best guess, for a person to confirm in OPS-2. */
  suggested?: { customer_id: string; name: string; confidence: number };
}

const FREE_MAIL = new Set(["gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "aol.com", "proton.me"]);

export class Resolver {
  private byEmail = new Map<string, Set<string>>();
  private byDomain = new Map<string, Set<string>>();
  private byStrict = new Map<string, string[]>();
  private byLoose = new Map<string, string[]>();
  private customers: Customer[];
  constructor(private hub: Hub) {
    this.customers = hub.customers;
    for (const c of hub.customers) {
      if (c.domain) this.addDomain(c.domain.toLowerCase(), c.customer_id);
      const add = (m: Map<string, string[]>, k: string) => (m.get(k) ?? m.set(k, []).get(k)!).push(c.customer_id);
      add(this.byStrict, strictName(c.name));
      add(this.byLoose, normName(c.name));
    }
    for (const ct of hub.contacts) if (ct.email && ct.customer_id) {
      (this.byEmail.get(ct.email.toLowerCase()) ?? this.byEmail.set(ct.email.toLowerCase(), new Set()).get(ct.email.toLowerCase())!).add(ct.customer_id);
      const d = domainOf(ct.email);
      if (d && !FREE_MAIL.has(d)) this.addDomain(d, ct.customer_id);
    }
  }
  private addDomain(d: string, id: string) { (this.byDomain.get(d) ?? this.byDomain.set(d, new Set()).get(d)!).add(id); }
  /** Several customers share an email or domain (sister firms, a group): decide by name, else leave it unlinked with a suggestion. */
  private pickByName(ids: string[], name: string | undefined, method: Resolution["method"]): Resolution {
    const ranked = ids.map((id) => ({ id, s: name ? nameSimilarity(name, this.hub.customer(id)?.name ?? "") : 0 })).sort((a, b) => b.s - a.s);
    if (ranked[0].s >= 0.6 && ranked[0].s - (ranked[1]?.s ?? 0) >= 0.1) return this.hit(ranked[0].id, 0.85, method);
    return this.none(ranked[0].id, 0.5);
  }
  private none(suggest?: string, confidence = 0): Resolution {
    return { customer_id: "", name: "", confidence: 0, method: "none", ...(suggest ? { suggested: { customer_id: suggest, name: this.hub.customer(suggest)?.name ?? "", confidence } } : {}) };
  }
  private hit(id: string, confidence: number, method: Resolution["method"]): Resolution {
    return { customer_id: id, name: this.hub.customer(id)?.name ?? "", confidence, method };
  }
  /** nameMatch=false: use the name only to choose between customers sharing an email domain (leads: a typed
   *  company name alone is weak evidence that someone is already a customer). */
  resolve(input: { id?: string; email?: string; name?: string; nameMatch?: boolean }): Resolution {
    if (input.id && this.hub.customer(input.id)) return this.hit(input.id, 1, "id");
    const email = input.email?.toLowerCase().trim();
    if (email) {
      const e = [...(this.byEmail.get(email) ?? [])];
      if (e.length === 1) return this.hit(e[0], 0.98, "email");
      if (e.length > 1) return this.pickByName(e, input.name, "email");
      const ids = [...(this.byDomain.get(domainOf(email)) ?? [])];
      if (ids.length === 1) return this.hit(ids[0], 0.9, "domain");
      if (ids.length > 1) return this.pickByName(ids, input.name, "domain");
    }
    if (input.name && input.nameMatch !== false) {
      const strict = this.byStrict.get(strictName(input.name)) ?? [];
      if (strict.length === 1) return this.hit(strict[0], 0.95, "exact-name");
      const loose = this.byLoose.get(normName(input.name)) ?? [];
      if (loose.length === 1 && !strict.length && compatibleKinds(input.name, this.hub.customer(loose[0])?.name ?? "")) return this.hit(loose[0], 0.9, "exact-name");
      // Fuzzy: best name, but confidence drops when a second firm is almost as close ("Dubois" → Dubois Agency or Dubois LLP?)
      const pool = strict.length > 1 ? this.customers.filter((c) => strict.includes(c.customer_id)) : this.customers;
      const ranked = pool.map((c) => ({ c, s: nameSimilarity(input.name!, c.name) })).sort((a, b) => b.s - a.s);
      const [best, second] = ranked;
      // Accept only typo-level differences in the family names and no contradicting firm kind:
      // "Sato Legal" is a different firm from "Sato & Ito Legal" and from "Sato Architects".
      if (best && best.s >= 0.45 && coreSimilarity(input.name!, best.c.name) >= 0.7 && compatibleKinds(input.name!, best.c.name)) {
        const gap = best.s - (second?.s ?? 0);
        const conf = gap < 0.05 ? Math.min(0.5, best.s) : gap < 0.15 ? Math.min(0.7, best.s) : Math.min(0.89, best.s);
        if (conf < 0.6) return this.none(best.c.customer_id, Number(conf.toFixed(2)));
        return this.hit(best.c.customer_id, Number(conf.toFixed(2)), "fuzzy-name");
      }
    }
    return this.none();
  }
  /** Best candidates for a free-text string such as a bank reference. */
  candidates(text: string, k = 3) {
    return this.customers.map((c) => ({ c, s: nameSimilarity(text, c.name) })).sort((a, b) => b.s - a.s).slice(0, k).map(({ c, s }) => ({ customer_id: c.customer_id, name: c.name, score: Number(s.toFixed(2)) }));
  }
}

let cached: { at: string; r: Resolver } | null = null;
export async function resolver(): Promise<Resolver> {
  const hub = await data();
  if (!cached || cached.at !== hub.loadedAt) cached = { at: hub.loadedAt, r: new Resolver(hub) };
  return cached.r;
}
