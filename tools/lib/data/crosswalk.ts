// Live systems use their own customer ids (QuickBooks "QB-58", HubSpot
// "HS-1234"); every tool joins on the customer list's ids. After loading, rows
// whose customer_id is unknown are linked, in this order:
//   1. customer_id_map.csv in the data room or DATA_DIR (columns: external_id, customer_id)  explicit, wins
//   2. the customer name the system gave (_customer_name), normalised
//   3. the email domain on the row (contacts, NPS)
// What still cannot be linked is counted on the Data sources page.
import { parse } from "csv-parse/sync";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { domainOf, normName } from "../text.js";
import { dataDir, roomDir } from "./files.js";

const LINKED = ["invoices", "ar_aging", "contacts", "contracts", "usage", "nps", "opportunities", "tickets"] as const;

export function readCrosswalk(): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of [path.join(roomDir(), "customer_id_map.csv"), path.join(dataDir(), "customer_id_map.csv")]) {
    if (!existsSync(f)) continue;
    for (const r of parse(readFileSync(f), { columns: true, skip_empty_lines: true, trim: true }) as any[]) if (r.external_id && r.customer_id) m.set(r.external_id, r.customer_id);
  }
  return m;
}

export function linkCustomers(d: Record<string, any[]>, map = readCrosswalk()) {
  const customers = d.customers ?? [];
  const ids = new Set(customers.map((c) => c.customer_id));
  const byName = new Map<string, string>(), byDomain = new Map<string, string>();
  for (const c of customers) { byName.set(normName(c.name), c.customer_id); if (c.domain) byDomain.set(String(c.domain).toLowerCase().replace(/^www\./, ""), c.customer_id); }
  const stats: Record<string, { relinked: number; unlinked: number }> = {};
  for (const ds of LINKED) {
    const s = (stats[ds] = { relinked: 0, unlinked: 0 });
    for (const row of d[ds] ?? []) {
      if (ids.has(row.customer_id)) continue;
      // A row with no customer id at all is linked only when a live system gave a name (a prospect's deal stays unlinked).
      if (!row.customer_id && !row._customer_name) continue;
      const hit = (row.customer_id ? map.get(row.customer_id) : undefined) ?? (row._customer_name ? map.get(row._customer_name) ?? byName.get(normName(row._customer_name)) : undefined) ?? byDomain.get(domainOf(row.email || row.contact_email || row.requester_email || ""));
      if (hit) { row.customer_id = hit; s.relinked++; } else s.unlinked++;
    }
  }
  return stats;
}
