// New AI action for Finance: suggest a payment plan for a large or old debt.
// Rules gather the customer's payment history; the AI proposes options and a
// paragraph for the email; a person decides. Mounted on FIN-1 (views.ts).
import type { Hono } from "hono";
import { z } from "zod";
import { daysBetween } from "../lib/clock.js";
import { customerContext } from "../lib/context.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import type { ToolEnv } from "../lib/platform.js";
import { usd } from "../lib/views/format.js";
import { listOutbox } from "../lib/outbox.js";
import { sendMail } from "../lib/actions/index.js";
import { outboxMode, postPayment } from "./daily-run.js";
import { cashQueue } from "./fin2-cash.js";
import { money, sum } from "../lib/tool.js";
import { collectionsQueue, policy } from "./fin1-collections.js";
import { approveBatch, batch, dailyRun, headsUpCutoff, releaseDue } from "./daily-run.js";

const Plan = z.object({
  assessment: z.string(),
  options: z.array(z.object({ plan: z.string(), why: z.string() })).max(3),
  email_paragraph: z.string(),
  approval: z.string().default(""),
});

export function paymentHistory(hub: Awaited<ReturnType<typeof data>>, customerId: string) {
  const paid = hub.invoicesOf(customerId).filter((i) => i.paid_date && i.due_date);
  const late = paid.map((i) => daysBetween(i.due_date, i.paid_date));
  const avgLate = late.length ? late.reduce((a, b) => a + b, 0) / late.length : null;
  return { paid_invoices: paid.length, avg_days_late: avgLate === null ? null : Math.round(avgLate), paid_late_share: late.length ? late.filter((d) => d > 5).length / late.length : null };
}

export function financeRoutes(app: Hono<ToolEnv>) {
  app.post("/views/fin/payment-plan/:invoice", async (c) => {
    const hub = await data();
    const inv = hub.invoices.find((i) => i.invoice_id === c.req.param("invoice"));
    if (!inv) return c.json({ error: "invoice not found" }, 404);
    const cx = await customerContext(inv.customer_id);
    const history = paymentHistory(hub, inv.customer_id);
    const owed = cx?.money.unpaid_amount ?? inv.amount ?? 0;
    const input = { customer: cx?.customer.name, plan: cx?.customer.plan, arr: cx?.contract?.arr, renewal_date: cx?.customer.renewal_date, invoice: inv.invoice_id, amount: inv.amount, due_date: inv.due_date, days_past_due: daysBetween(inv.due_date, hub.asOf), total_unpaid: owed, unpaid_invoices: cx?.money.unpaid_count, history, open_complaint: cx?.support.open_complaint ?? false };
    const p = await policy(hub);
    const approval = `Plans up to ${p.planDaysVp} days: the VP Finance approves. Longer: the CEO (who holds the CFO role). Write-offs up to $${p.writeOffVp.toLocaleString("en-US")}: the VP Finance.`;
    const res = await aiJson({
      process: "FIN-1", user: c.get("user"), schema: Plan, maxTokens: 900,
      system: `You help an accounts-receivable clerk at a B2B software company decide how to collect an old or large debt. Propose up to three options (e.g. pay in full by a date, split into instalments, pay with the renewal) that fit this customer's payment history. Keep every plan within ${p.planDaysVp} days unless you say clearly that it needs the CEO. Never offer discounts or write-offs. Never threaten suspension or legal action. Then write one polite paragraph proposing the best option, with exact amounts, saying the plan is subject to approval. Put who approves in "approval". Company policy:\n${p.text}`,
      input,
      fallback: () => ({
        assessment: `${input.customer} owes ${usd(owed, true)} across ${input.unpaid_invoices ?? 1} invoice(s); historically pays ${history.avg_days_late ?? "?"} days late on average.`,
        options: [
          { plan: `Pay ${usd(inv.amount, true)} in full within 14 days`, why: "Default policy" },
          { plan: `Two instalments of ${usd((inv.amount ?? 0) / 2, true)}, 30 days apart`, why: "Keeps the account current if cash is tight" },
        ],
        approval,
        email_paragraph: `To make this easier, we can split invoice ${inv.invoice_id} (${usd(inv.amount, true)}) into two payments of ${usd((inv.amount ?? 0) / 2, true)}, the first within 14 days and the second 30 days later. Would that work for you?`,
      }),
    });
    return c.json({ ...res.data, approval: res.data.approval || approval, input, written_by: writtenBy(res) });
  });

  // ---------- the daily run and its batch ----------
  app.get("/fin1/batch", async (c) => {
    const b = await batch();
    if (!b.length) return c.json([]);
    const stages = new Map<string, number>();
    for (const r of b) stages.set(r.stage, (stages.get(r.stage) ?? 0) + 1);
    const ams = new Set(b.map((r) => r.owner).filter(Boolean)).size;
    return c.json([{ cutoff: headsUpCutoff(), key: `batch-${new Date().toISOString().slice(0, 10)}-${b.map((r) => r.key).sort().join("|").split("").reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7).toString(36)}`, count: b.length, amount: money(sum(b, (r) => r.amount)), ams, mode: outboxMode(),
      by_stage: [...stages].map(([k, n]) => `${n} ${k.toLowerCase()}`).join(", "),
      lines: b.map((r) => `${r.customer_name}: ${r.invoice_id}, ${usd(r.amount, true)}, ${r.stage.toLowerCase()} to ${r.billing_contact.replace(/ <.*/, "")}`), rows: b.map((r) => r.key),
      // The same emails grouped by policy step (largest amount first), and who hears first: what the screen draws.
      groups: [...stages.keys()].map((stage) => { const g = b.filter((r) => r.stage === stage); return { stage, count: g.length, amount: money(sum(g, (r) => r.amount)), lines: g.sort((x, y) => (y.amount ?? 0) - (x.amount ?? 0)).map((r) => [r.customer_name, r.invoice_id, usd(r.amount, true)]) }; }).sort((x, y) => y.amount - x.amount),
      managers: [...b.reduce((m, r) => m.set(r.owner || "no account manager", (m.get(r.owner || "no account manager") ?? 0) + 1), new Map<string, number>())].map(([name, count]) => ({ name, count })).sort((x, y) => y.count - x.count) }]);
  });
  app.post("/fin1/batch/approve", async (c) => c.json(await approveBatch(c.get("user"))));
  app.post("/fin1/batch/release", async (c) => c.json(await releaseDue(c.get("user"))));
  app.post("/fin1/run", async (c) => c.json(await dailyRun(c.get("user"))));
  app.get("/fin1/outbox", async (c) => c.json(listOutbox(String(c.req.query("day") ?? new Date().toISOString().slice(0, 10)))));
  app.post("/fin2/post", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const p = (await cashQueue()).find((x) => x.payment_id === b.payment_id);
    if (!p) return c.json({ error: "receipt not found" }, 404);
    const results = await postPayment(p, c.get("user").sub, "approved");
    const failed = results.find((r: any) => r.status === "failed");
    if (failed) return c.json({ error: `QuickBooks refused: ${(failed as any).error}` }, 502);
    return c.json({ ok: true, mode: outboxMode(), results });
  });
  // One approved exception: write it to the outbox.
  app.post("/fin1/outbox/write", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const row = (await collectionsQueue()).find((r) => r.key === b.key);
    if (!row || !b.draft?.body) return c.json({ error: "nothing to write" }, 400);
    const r = await sendMail({ to: b.draft.to || row.billing_contact, subject: b.draft.subject ?? row.draft_subject, body: b.draft.body, from: process.env.FIN1_FROM || undefined }, { process: "FIN-1", ref: row.invoice_id, by: c.get("user").sub, mode: "approved", file: `${row.invoice_id}-${row.stage_id}` });
    if (r.status === "failed") return c.json({ error: r.error }, 502);
    return c.json({ ok: true, file: r.file ?? "", sent: r, mode: outboxMode() });
  });
}
