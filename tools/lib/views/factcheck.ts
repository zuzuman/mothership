// Before a person approves a message, check that the facts that must be in it
// are there exactly (an invoice number, an amount, a date). Catches an AI
// draft that rounded an amount or dropped the invoice number, and a person
// who deleted it while editing.
export interface FactCheck { label: string; value: string; ok: boolean }

const norm = (s: string) => s.toLowerCase().replace(/[\s,]/g, "");

/** Accept the forms people write: $1,234.50 / 1234.50 / 1,234.5 / 2026-10-31 / Oct 31, 2026 / 31 October 2026. */
function variants(value: string): string[] {
  const v = value.trim();
  const out = new Set([v]);
  const money = v.replace(/[$,]/g, "");
  if (/^-?\d+(\.\d+)?$/.test(money)) {
    const n = Number(money);
    out.add(n.toFixed(2)); out.add(String(n)); out.add(n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    if (Number.isInteger(n)) out.add(n.toLocaleString("en-US"));
  }
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (d) {
    const dt = new Date(Date.UTC(+d[1], +d[2] - 1, +d[3]));
    const long = dt.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    const short = dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    const uk = dt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    for (const x of [long, short, uk, `${+d[2]}/${+d[3]}/${d[1]}`]) out.add(x);
  }
  return [...out];
}

export function checkFacts(text: string, wanted: { label: string; value: string }[]): FactCheck[] {
  const t = norm(text);
  return wanted.filter((w) => w.value).map((w) => ({ ...w, ok: variants(w.value).some((v) => t.includes(norm(v))) }));
}

/** Text a person would send must not contain unfilled placeholders ({link}, [LINK], TODO, XXX). */
export function placeholderCheck(text: string): FactCheck | null {
  // {link}-style tokens, [ALL CAPS] brackets (case-sensitive), TODO/XXX, "insert link".
  const m = /\{[a-z_ ]{2,30}\}/i.exec(text) ?? /\[[A-Z][A-Z _-]{2,40}[^\]]*\]/.exec(text) ?? /\bTODO\b|\bXXX\b/.exec(text) ?? /\binsert (?:link|date|name)\b/i.exec(text);
  return m ? { label: "No placeholders left", value: m[0], ok: false } : null;
}
