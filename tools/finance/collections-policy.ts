// The collections policy, read from the company's own documents (collections_policy.md,
// process_maps.md, templates/collections.md) so the tool follows what finance wrote down.
// Defaults are the 31 Oct 2026 policy; a changed document changes the tool.

export interface CollectionsPolicy {
  courtesyDaysBefore: number;   // "a courtesy note 5 days before the due date"
  reminderDays: number[];       // "then at 7, 21 and 45 days past due"
  escalateDays: number;         // process map: "Still unpaid at 90 days? → Escalate to VP Finance"
  topAccounts: number;          // "Nothing goes to one of the 50 largest accounts without a person reading it first"
  planDaysVp: number;           // "the VP Finance can approve up to 90 days"
  writeOffVp: number;           // "the VP Finance can approve up to $2,000"
  cardWriteOffDays: number;     // "Card invoices unpaid after 150 days are written off automatically"
  text: string;                 // the policy itself, for AI prompts
}

const num = (re: RegExp, s: string, d: number) => { const m = re.exec(s); return m ? Number(m[1].replace(/,/g, "")) : d; };

export function readPolicy(policyDoc: string, mapsDoc: string): CollectionsPolicy {
  const days = /at ([\d, ]+(?:and \d+)?) days past due/i.exec(policyDoc)?.[1];
  const reminderDays = days ? days.split(/,|and/).map((x) => Number(x.trim())).filter((n) => n > 0) : [7, 21, 45];
  return {
    courtesyDaysBefore: num(/courtesy note (\d+) days before/i, policyDoc, 5),
    reminderDays: reminderDays.length ? reminderDays : [7, 21, 45],
    escalateDays: num(/unpaid at (\d+) days/i, mapsDoc, 90),
    topAccounts: num(/(\d+) largest accounts/i, policyDoc, 50),
    planDaysVp: num(/approve up to (\d+) days/i, policyDoc, 90),
    writeOffVp: num(/approve up to \$([\d,]+)/i, policyDoc, 2000),
    cardWriteOffDays: num(/unpaid after (\d+) days are written off/i, policyDoc, 150),
    text: policyDoc.trim(),
  };
}

export type StageId = "courtesy" | "first" | "second" | "final" | "escalate" | "card" | "wait";
export const STAGE_NAME: Record<StageId, string> = {
  courtesy: "Courtesy note (before due)", first: "First reminder", second: "Second reminder", final: "Final reminder",
  escalate: "Escalate to VP Finance", card: "Card failed: update the card", wait: "Not due for a reminder yet",
};

/** Policy stage for an invoice `dpd` days past due (negative = not due yet). */
export function stageFor(p: CollectionsPolicy, dpd: number, cardFailed: boolean): StageId {
  if (cardFailed) return "card";
  if (dpd < 0) return -dpd <= p.courtesyDaysBefore ? "courtesy" : "wait";
  if (dpd >= p.escalateDays) return "escalate";
  const [r1, r2, r3] = p.reminderDays;
  if (r3 !== undefined && dpd >= r3) return "final";
  if (r2 !== undefined && dpd >= r2) return "second";
  if (r1 !== undefined && dpd >= r1) return "first";
  return "wait";
}

// ---------- templates ----------
export interface Template { subject: string; body: string; note: string }
const KEYS: [StageId, RegExp][] = [["courtesy", /^courtesy/i], ["first", /^first/i], ["second", /^second/i], ["final", /^final/i]];

/** The four sections of templates/collections.md, keyed by stage, without the italic author note. */
export function readTemplates(doc: string): Partial<Record<StageId, Template>> {
  const out: Partial<Record<StageId, Template>> = {};
  for (const sec of doc.split(/^## /m).slice(1)) {
    const [heading, ...rest] = sec.split("\n");
    const stage = KEYS.find(([, re]) => re.test(heading.trim()))?.[0];
    if (!stage) continue;
    const lines = rest.filter((l) => l.trim() !== "---");
    const note = lines.find((l) => /^\*[^*].*\*$/.test(l.trim()))?.trim().replace(/^\*|\*$/g, "") ?? "";
    const subjectLine = lines.find((l) => /^\*\*Subject:\*\*/i.test(l.trim()));
    const subject = subjectLine ? subjectLine.replace(/^\s*\*\*Subject:\*\*\s*/i, "").trim() : "";
    const body = lines.filter((l) => l !== subjectLine && !/^\*[^*].*\*$/.test(l.trim())).join("\n").trim();
    out[stage] = { subject, body, note };
  }
  return out;
}

export const fill = (text: string, v: Record<string, string>) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => v[k] ?? m);

// ---------- policy check: no threats without the VP Finance ----------
const THREAT = /(suspend|suspension|collections? agency|third-party collect|legal action|refer the balance|costs of collection|court|lawyer)/i;

/** Paragraphs that threaten suspension or legal action are removed; the result says what was removed. */
export function withoutThreats(text: string): { text: string; removed: string[] } {
  const paras = text.split(/\n\s*\n/);
  const removed = paras.filter((p) => THREAT.test(p) || /leaves us no choice/i.test(p));
  return { text: paras.filter((p) => !removed.includes(p)).join("\n\n"), removed };
}
export function threatCheck(text: string) {
  const m = THREAT.exec(text);
  return m ? { label: "No threat without VP Finance sign-off", value: m[0], ok: false } : null;
}

/** Built-in text for stages the company has no template for. No threats, plain words. */
export const BUILT_IN: Partial<Record<StageId, Template>> = {
  card: { note: "built in (no company template for failed cards)", subject: "Card payment for invoice {{invoice_number}} didn't go through",
    body: "Hi {{first_name}},\n\nThe card payment for invoice {{invoice_number}} ({{amount}}), due on {{due_date}}, didn't go through.\n\nCould you update the card on file here: {{payment_link}}? We'll charge it as soon as it's updated. If you'd rather pay by bank transfer, the remittance details are on the invoice.\n\nIf anything about the invoice looks wrong, just reply and we'll sort it out.\n\nThanks,\n{{sender_name}}\nLedgerline Billing" },
  escalate: { note: "built in: a personal note before the VP Finance calls", subject: "Invoice {{invoice_number}}: can we talk this week?",
    body: "Hi {{first_name}},\n\nInvoice {{invoice_number}} for {{amount}} was due on {{due_date}} and is still open. I'd like to understand what's holding it up and agree a way forward, whether that's a payment date or a short payment plan.\n\nCould you reply with a good time for a call this week?\n\nThanks,\n{{sender_name}}\nLedgerline Billing" },
  final: { note: "built in: final reminder without threats (the company template needs VP Finance sign-off)", subject: "Invoice {{invoice_number}} is now 45 days past due",
    body: "Hi {{first_name}},\n\nInvoice {{invoice_number}} for {{amount}}, due on {{due_date}}, is now 45 days past due and we haven't been able to reach anyone about it.\n\nCould you let me know when we can expect payment, or reply if something about the invoice needs fixing? You can pay here: {{payment_link}}\n\nIf it would help to split the payment, reply and we'll set that up.\n\nThanks,\n{{sender_name}}\nLedgerline Billing" },
};
