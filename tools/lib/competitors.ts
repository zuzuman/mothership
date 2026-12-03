// Who Ledgerline competes with, from the data: the battlecards' "## Name"
// headings plus every competitor named on a deal. Nothing here is hard-coded.
import { data, type Hub } from "./data/hub.js";

export function competitorsOf(hub: Pick<Hub, "doc" | "opportunities">): string[] {
  const out = new Set<string>();
  for (const m of hub.doc("competitor_battlecards.md").matchAll(/^##\s+(.+?)\s*$/gm)) {
    const name = m[1].trim();
    // Company names only: short, capitalised, not a section such as "Our own known gaps".
    if (name.split(/\s+/).length <= 3 && /^[A-Z0-9]/.test(name) && !/\b(our|gaps|how|when|summary|overview|notes?)\b/i.test(name)) out.add(name);
  }
  for (const o of hub.opportunities) if (o.competitor && o.competitor.length < 40) out.add(o.competitor.trim());
  return [...out];
}
export const competitorList = async () => competitorsOf(await data());
