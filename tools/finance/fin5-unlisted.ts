// FIN-5: software spend nobody has listed, and renewals before they go through.
//   Paid, not on the list   software vendors in the bills that the company's tool list (docs/tool_stack.md) does
//                           not mention: nobody owns them on paper.
//   On the list, no bill    tools the list names that no bill pays: bought on a card, netted from payouts (Stripe
//                           fees), included in another subscription, or gone.
//   Bought on cards         a card or expense export (any CSV: date, merchant, amount, cardholder) scanned for
//                           software merchants that are not on the software list.
//   Renewal notices         with a contract renewal date and notice period (set on the list), the owner and
//                           finance are told 30 days before the notice deadline.
import type { Hono } from "hono";
import { notify } from "../lib/actions/index.js";
import { addDays, daysBetween } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { headOf, person } from "../lib/people.js";
import type { ToolEnv } from "../lib/platform.js";
import { saasFunction } from "../lib/saas.js";
import { every } from "../lib/schedule.js";
import { getRecords, putRecord } from "../lib/store.js";
import { normName } from "../lib/text.js";
import { money, sum } from "../lib/tool.js";
import { catalogue } from "./fin5-software.js";

interface CardLine { id: string; date: string; merchant: string; amount: number; cardholder: string; source: string }

/** Tool names in the company's tool list (the table in docs/tool_stack.md). */
function listedTools(doc: string) {
  const rows = doc.split("\n").filter((l) => l.trim().startsWith("|"));
  const head = (rows[0] ?? "").split("|").map((x) => x.trim().toLowerCase());
  const ti = head.findIndex((h) => /tool|system|product|vendor/.test(h));
  const out: { tool: string; area: string; owner: string }[] = [];
  if (ti < 0) return out;
  const ai = head.findIndex((h) => /area/.test(h)), oi = head.findIndex((h) => /owner/.test(h));
  for (const l of rows.slice(2)) { const c = l.split("|").map((x) => x.trim()); for (const t of String(c[ti] ?? "").split(/,| and /).map((x) => x.trim()).filter(Boolean)) out.push({ tool: t, area: c[ai] ?? "", owner: c[oi] ?? "" }); }
  return out;
}
const aliasesOf = (vendor: string) => [normName(vendor), ...(/amazon web services/i.test(vendor) ? ["aws"] : []), ...((/\(([^)]+)\)/.exec(vendor)?.[1] ?? "").split(/,| and /).map((x) => normName(x.trim())).filter(Boolean)), normName(vendor.replace(/\(.*\)/, "")), saasFunction(vendor)?.key ?? ""].filter(Boolean);
const same = (a: string, b: string) => { const x = normName(a), y = normName(b); return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `) || (saasFunction(a)?.key && saasFunction(a)?.key === saasFunction(b)?.key); };

export async function unlisted() {
  const hub = await data();
  const listed = listedTools(hub.doc("tool_stack.md"));
  const paid = await catalogue("finance");
  // Tools finance has added to the list here count as listed.
  const added = new Set((await getRecords<any>("finance", "software")).filter((o) => o.listed).map((o) => normName(o.vendor)));
  const onList = (vendor: string) => added.has(normName(vendor)) || listed.some((l) => aliasesOf(vendor).some((a) => same(a, l.tool)));
  const billedNotListed = paid.filter((r) => r.status === "active" && !onList(r.vendor)).map((r) => ({
    key: `paid:${r.vendor}`, kind: "paid, not on the list", vendor: r.vendor, annual_cost: r.annual_cost, function: r.function, owner: r.owner, paid_by: r.owner || r.category, last_bill_date: r.last_bill_date, overlap_with: r.overlap_with,
    why: `Billed ${r.cycle} (${r.bills} bills, last ${r.last_bill_date}) but not on the company's tool list`,
  }));
  const listedNotBilled = listed.filter((l) => !paid.some((r) => aliasesOf(r.vendor).some((a) => same(a, l.tool)))).map((l) => ({
    key: `listed:${l.tool}`, kind: "on the list, no bill", vendor: l.tool, annual_cost: 0, function: saasFunction(l.tool)?.fn ?? l.area, owner: l.owner, paid_by: "", last_bill_date: "", overlap_with: "",
    why: /stripe/i.test(l.tool) ? "Stripe takes its fees from payouts (P&L: payment processing fees), so there is no bill: fine" : /guide|confluence/i.test(l.tool) ? "Included in another subscription" : "No vendor bill pays for it: bought on a card, free, or no longer used? Ask the owner",
  }));
  // Card and expense lines (imported) that look like software and are not on the paid list.
  const cards = await getRecords<CardLine>("finance", "card-line");
  const softwareCard = cards.filter((c) => saasFunction(c.merchant) || /software|subscription|saas|\bapp\b|\.io\b|\.ai\b|cloud/i.test(c.merchant));
  const byMerchant = new Map<string, CardLine[]>();
  for (const c of softwareCard) { const k = saasFunction(c.merchant)?.key ?? normName(c.merchant); (byMerchant.get(k) ?? byMerchant.set(k, []).get(k)!).push(c); }
  const onCards = [...byMerchant].filter(([, ls]) => !paid.some((r) => same(r.vendor, ls[0].merchant)) && !added.has(normName(ls[0].merchant))).map(([k, ls]) => {
    const months = new Set(ls.map((l) => l.date.slice(0, 7))).size;
    const total = sum(ls, (l) => l.amount);
    return { key: `card:${k}`, kind: "bought on a card", vendor: ls[0].merchant, annual_cost: money(months >= 2 ? (total / months) * 12 : total), function: saasFunction(ls[0].merchant)?.fn ?? "software", owner: "", paid_by: [...new Set(ls.map((l) => l.cardholder))].join(", "), last_bill_date: ls.map((l) => l.date).sort().at(-1) ?? "", overlap_with: "",
      why: `${ls.length} card charge(s) over ${months} month(s), $${money(total).toLocaleString("en-US")}, by ${[...new Set(ls.map((l) => l.cardholder))].join(", ") || "unknown"}` };
  });
  const rows = [...billedNotListed, ...onCards, ...listedNotBilled];
  return { rows, summary: { paid_not_listed: billedNotListed.length, paid_not_listed_annual: money(sum(billedNotListed, (r) => r.annual_cost)), on_cards: onCards.length, on_cards_annual: money(sum(onCards, (r) => r.annual_cost)), listed_not_billed: listedNotBilled.length, card_lines_imported: cards.length } };
}

/** Any card or expense CSV: columns found by name (date, merchant/description/vendor, amount, cardholder/employee). */
export async function importCards(csv: string, source: string) {
  const { parse } = await import("csv-parse/sync");
  const rows = parse(csv, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true }) as Record<string, string>[];
  const col = (r: Record<string, string>, re: RegExp) => Object.entries(r).find(([k]) => re.test(k))?.[1]?.trim() ?? "";
  let added = 0;
  for (const [i, r] of rows.entries()) {
    const merchant = col(r, /merchant|description|vendor|payee|name/i), amount = Number(col(r, /amount|total|debit/i).replace(/[^\d.-]/g, ""));
    const date = col(r, /date/i).slice(0, 10);
    if (!merchant || !Number.isFinite(amount) || !amount) continue;
    await putRecord("finance", "card-line", `${source}-${date}-${i}`, { id: `${source}-${date}-${i}`, date, merchant, amount: Math.abs(amount), cardholder: col(r, /cardholder|employee|user|spender|member/i), source } satisfies CardLine);
    added++;
  }
  return { added, rows: rows.length };
}

/** 30 days before a renewal's notice deadline: tell the owner and the VP Finance. */
export async function renewalNotices() {
  const hub = await data();
  const finance = await headOf("finance");
  let told = 0;
  for (const r of (await catalogue("finance")).filter((x) => x.status === "active" && x.next_renewal)) {
    const deadline = r.notice_by || r.next_renewal;
    const left = daysBetween(hub.asOf, deadline);
    if (left < 0 || left > 30) continue;
    const owner = await person(String(r.owner).replace(/\s*\(.*$/, "").split(":")[0]);
    const to = [owner, finance].filter(Boolean).map((p) => ({ name: p!.name, email: p!.email }));
    const sent = await notify({ process: "FIN-5", title: `${r.vendor} renews ${r.next_renewal}: decide by ${deadline}`, text: `$${Math.round(r.annual_cost).toLocaleString("en-US")} a year${r.overlap_with ? `; overlaps with ${r.overlap_with}` : ""}. Keep, cut seats or cancel before ${deadline}.`, link: "/production/index.html?process=FIN-5", to, once: `fin5-renewal:${r.vendor}:${r.next_renewal}`, ref: r.vendor });
    if (sent.length) told++;
  }
  return { told, as_of: hub.asOf, checked: addDays(hub.asOf, 30) };
}

export function registerUnlisted(app: Hono<ToolEnv>) {
  every("fin5-renewal-notices", "FIN-5", 24 * 60, () => renewalNotices());
  app.get("/fin5/unlisted", async (c) => c.json(await unlisted()));
  app.post("/fin5/cards/import", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const csv = typeof b.file === "object" && b.file?.text ? String(b.file.text) : String(b.csv ?? "");
    if (!csv.trim()) return c.json({ error: "choose a CSV file or paste one" }, 400);
    return c.json(await importCards(csv, String(b.source || b.file?.name || "card")));
  });
  app.post("/fin5/renewal-notices", async (c) => c.json(await renewalNotices()));
  // Decide on an unlisted tool: add it to the list (with an owner) or mark it for cancellation.
  app.post("/fin5/unlisted/decide", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const vendor = String(b.vendor ?? "").trim();
    if (!vendor) return c.json({ error: "vendor?" }, 400);
    const prev = (await getRecords<any>("finance", "software")).find((o) => o.vendor === vendor) ?? { vendor };
    const next = { ...prev, vendor, listed: b.action === "list", status: b.action === "cancel" ? "cancel" : prev.status ?? "active", owner: String(b.owner ?? prev.owner ?? ""), notes: [prev.notes, b.note].filter(Boolean).join("\n"), updated_by: c.get("user").sub };
    return c.json(await putRecord("finance", "software", vendor, next));
  });
}
