// What Ledgerline sells, in one line every AI prompt shares. Read from the data room (docs/company_overview.md,
// "What it sells"; docs/icp.md rules out firms that need time tracking or practice management as the main product),
// so prompts cannot drift from the company's own description: several said "billing and time tracking".
const FALLBACK = "Billing and subscription software for professional services firms: consultancies, law firms, architects, agencies, engineering and accounting practices. Firms use it to invoice clients, run retainers and milestone billing, collect payments, and give clients a portal. It connects to QuickBooks Online and Xero.";

export function productLine(hub?: { doc(name: string): string }) {
  const doc = hub?.doc("company_overview.md") ?? "";
  const sells = /^##\s*What it sells\s*\n+([\s\S]*?)(?:\n\s*\n|\n##|$)/im.exec(doc)?.[1]?.replace(/\s+/g, " ").trim() || FALLBACK;
  return `Ledgerline sells ${sells.charAt(0).toLowerCase()}${sells.slice(1)} It is not a time-tracking or practice-management product.`;
}
