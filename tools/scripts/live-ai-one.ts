// One tool of the live AI test (see live-ai.ts). Runs in its own process
// because each tool keeps module-level state (manifest, settings).
import { writeFileSync } from "node:fs";
import path from "node:path";

const [tool, perKindArg] = process.argv.slice(2);
const perKind = Number(perKindArg) || 2;
const { app } = await import(`../${tool}/server.js`);
const call = async (p: string, body?: unknown) => {
  const t = Date.now();
  const r = await app.request(p, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, ms: Date.now() - t };
};
const out: any[] = [];
const sample = (b: any) => (b?.draft ? `${b.draft.subject} / ${b.draft.body}` : b?.blocks ? b.blocks.map((x: any) => `${x.title}: ${x.text ?? (x.lines ?? []).join("; ")}`).join(" · ") : JSON.stringify(b)).slice(0, 400);

// Work items: every AI action on the first N items of each kind.
const items = (await call("/work/items")).body ?? [];
const byKind = new Map<string, any[]>();
for (const i of items) byKind.set(i.kind, [...(byKind.get(i.kind) ?? []), i]);
for (const [, list] of byKind) {
  for (const i of list.slice(0, perKind)) {
    for (const a of i.ai) {
      const r = await call(`/work/items/${encodeURIComponent(i.id)}/ai/${a.id}`, {});
      out.push({ tool, action: `${i.kind}/${a.id}`, item: i.id, status: r.status, ai: Boolean(r.body?.ai), by: r.body?.by ?? r.body?.error, ms: r.ms, checks: r.body?.checks ?? [], sample: sample(r.body) });
    }
  }
}
// Insight narratives.
for (const c of (await call("/insights")).body ?? []) {
  if (!c.narrate) continue;
  const r = await call(c.narrate, {});
  out.push({ tool, action: `insight/${c.id}`, item: c.title, status: r.status, ai: /^AI/.test(r.body?.written_by ?? ""), by: r.body?.written_by, ms: r.ms, sample: JSON.stringify(r.body).slice(0, 400) });
}
// Assistant endpoints.
if (tool === "assistant") {
  const custs = (await call("/customers/index")).body.filter((c: any) => c.status === "active").slice(0, 2);
  for (const c of custs) {
    const r = await call(`/assist/customer/${c.customer_id}`, { question: "Is it safe to chase them for payment this week, and why?" });
    out.push({ tool, action: "assist/customer", item: c.name, status: r.status, ai: /^AI/.test(r.body?.written_by ?? ""), by: r.body?.written_by, ms: r.ms, sample: r.body?.answer });
  }
  const r = await call("/assist/briefing", { items: [{ id: "finance~FIN-1:INV-1", title: "$23,520 overdue from Kowalczyk Accountants", priority: "high", summary: "95 days late, open complaint", reasons: ["Open complaint ticket"] }, { id: "support~SUP-4:INC-1", title: "Possible incident: invoice total wrong", priority: "urgent", summary: "28 tickets, 3.5× normal" }] });
  out.push({ tool, action: "assist/briefing", item: "2 items", status: r.status, ai: /^AI/.test(r.body?.written_by ?? ""), by: r.body?.written_by, ms: r.ms, sample: JSON.stringify(r.body).slice(0, 400) });
}
// Raw provider errors (the screens show plain reasons; the report keeps the detail).
const status = (await call("/ai/status")).body;
for (const l of (status?.log ?? []).filter((x: any) => x.error)) out.push({ tool, action: "raw-error", item: l.process, ai: true, by: "", ms: l.ms, sample: l.error, raw: true });
writeFileSync(path.resolve("../reports", `.tmp-${tool}.json`), JSON.stringify(out));
process.exit(0);
