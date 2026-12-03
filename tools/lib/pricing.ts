// The internal price list, read from the data room's pricing_and_packaging.md
// ("Per seat per month, from 1 Jan 2025", Core/Growth/Enterprise, plus an
// annual platform fee). Plans and columns are read from the table, not
// hard-coded; a per-year table works too. Every tool works in annual price per
// seat, so monthly prices are multiplied by 12 here, once.

export interface PlanPrice {
  plan: string;
  /** Current list price per seat per year. */
  per_seat_year: number;
  /** Older list price per seat per year (real price list: "Before 2025"), if the table has one. */
  previous_per_seat_year: number | null;
  min_seats: number;
  /** Annual platform fee on top of seats (Enterprise in the real price list). */
  platform_fee: number;
}

const num = (s: string) => { const m = s.replace(/,/g, "").match(/\d+(?:\.\d+)?/); return m ? Number(m[0]) : null; };
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

/** Plans in the order of the table (cheapest first in both files). */
export function priceList(doc: string): PlanPrice[] {
  const lines = doc.split("\n");
  for (let i = 0; i < lines.length - 2; i++) {
    const head = cells(lines[i]);
    if (!/^plan$/i.test(head[0] ?? "") || !/^\|?\s*-{3}/.test(lines[i + 1].trim())) continue;
    const priceCol = head.findIndex((h) => /per seat|price/i.test(h) && !/before|old|previous/i.test(h));
    if (priceCol < 0) continue;
    const prevCol = head.findIndex((h) => /before|old|previous/i.test(h));
    const minCol = head.findIndex((h) => /minimum/i.test(h));
    const feeCol = head.findIndex((h) => /platform fee/i.test(h));
    // A column whose header names no unit ("Before 2025") is in the same unit as the current price column.
    const unitOf = (h: string) => (/month/i.test(h) ? 12 : /year|annual/i.test(h) ? 1 : 0);
    const perYear = (h: string) => unitOf(h) || unitOf(head[priceCol]) || 1;
    const out: PlanPrice[] = [];
    for (let j = i + 2; j < lines.length && lines[j].trim().startsWith("|"); j++) {
      const c = cells(lines[j]);
      const price = num(c[priceCol] ?? "");
      if (!c[0] || price === null || !/\$/.test(c[priceCol])) continue;
      const prev = prevCol >= 0 ? num(c[prevCol] ?? "") : null;
      out.push({
        plan: c[0].replace(/\*/g, ""),
        per_seat_year: price * perYear(head[priceCol]),
        previous_per_seat_year: prev === null ? null : prev * perYear(head[prevCol]),
        min_seats: minCol >= 0 ? num(c[minCol] ?? "") ?? 1 : 1,
        platform_fee: feeCol >= 0 ? num(c[feeCol] ?? "") ?? 0 : 0,
      });
    }
    if (out.length) return out;
  }
  return [];
}

/** plan -> annual list price per seat. */
export const priceMap = (doc: string) => Object.fromEntries(priceList(doc).map((p) => [p.plan, p.per_seat_year])) as Record<string, number>;

/** The plan above this one, or "" for the top plan / an unknown plan. */
export function nextPlan(doc: string, plan: string) {
  const list = priceList(doc).map((p) => p.plan);
  const i = list.findIndex((p) => p.toLowerCase() === plan.toLowerCase());
  return i >= 0 && i < list.length - 1 ? list[i + 1] : "";
}

/** Every dollar figure a customer could legitimately see: per seat per month and per year, old and new, platform fees. */
export function quotedFigures(doc: string) {
  const out = new Set<number>();
  for (const p of priceList(doc)) {
    out.add(p.per_seat_year); out.add(Math.round((p.per_seat_year / 12) * 100) / 100);
    if (p.previous_per_seat_year) { out.add(p.previous_per_seat_year); out.add(Math.round((p.previous_per_seat_year / 12) * 100) / 100); }
    if (p.platform_fee) out.add(p.platform_fee);
  }
  return [...out];
}

/** One line for prompts: "Core $47, Growth $68, Enterprise $88 per seat per month (+$12,000 platform fee on Enterprise)". */
export function priceLine(doc: string) {
  const l = priceList(doc);
  if (!l.length) return "";
  const monthly = /per month/i.test(doc);
  const fees = l.filter((p) => p.platform_fee).map((p) => `+$${p.platform_fee.toLocaleString("en-US")} a year platform fee on ${p.plan}`);
  const body = l.map((p) => `${p.plan} $${monthly ? Math.round((p.per_seat_year / 12) * 100) / 100 : p.per_seat_year}`).join(", ");
  return `${body} per seat per ${monthly ? "month" : "year"}${fees.length ? ` (${fees.join("; ")})` : ""}; minimum seats ${l.map((p) => `${p.plan} ${p.min_seats}`).join(", ")}`;
}
