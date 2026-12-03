// The data room, file by file: what each file is, the live system and API call that replaces it, and the
// processes that use it. Two lists per process: the files the brief names (docs/processes.md, "Related
// files") and the files the tools actually read. Shown on Data & connections and on Processes, and printed
// by `npm run connections`.

export type FileKind = "dataset" | "document";
export interface RoomFile {
  path: string;            // as in the data room: "finance/invoices.csv"
  what: string;            // the data room README's description
  kind: FileKind;
  dataset?: string;        // hub dataset key (lib/data/schema.ts SPECS)
  doc?: string;            // document name as tools read it (hub.doc)
  system: string;          // live system that holds it (tool stack)
  api: string;             // the call(s) that replace the export
  derived?: string;        // built from other live rows instead of read
}

const D = (path: string, dataset: string, what: string, system: string, api: string, derived?: string): RoomFile => ({ path, what, kind: "dataset", dataset, system, api, ...(derived ? { derived } : {}) });
const DOC = (path: string, what: string, system = "Google Drive or Notion", api = "Drive files.export (Markdown) / Notion blocks"): RoomFile => ({ path, what, kind: "document", doc: path.replace(/^docs\//, "").replace(/^marketing\//, "").replace(/^sales\//, ""), system, api });

export const ROOM_FILES: RoomFile[] = [
  // Documents
  DOC("docs/templates/collections.md", "Collections reminders: the 4 templates in use today."),
  DOC("docs/templates/nurture.md", "Lead nurture sequences: the 9 templates in use today."),
  DOC("docs/templates/sdr.md", "Sales development replies: the 3 templates in use today."),
  DOC("docs/templates/support_macro.md", "Support macros: the 4 templates in use today.", "Zendesk (or Drive/Notion)", "GET /api/v2/macros.json?active=true"),
  DOC("docs/templates/renewal.md", "Renewal emails: the 2 templates in use today."),
  DOC("docs/billing_engine_rewrite_2026.md", "What changed in the product when the billing engine was replaced in March 2026."),
  DOC("docs/company_overview.md", "What Ledgerline sells, who to, and the headline numbers."),
  DOC("docs/org_chart.md", "Who works where and who they report to.", "Gusto (people) or Drive/Notion", "Gusto employees + managers; or the document"),
  DOC("docs/pricing_and_packaging.md", "The internal price list, plan contents and discount rules."),
  DOC("docs/tool_stack.md", "Which tools the company uses, for what, and the gaps between them."),
  DOC("docs/icp.md", "The ideal customer profile document, as last written by marketing."),
  DOC("docs/sales_playbook.md", "How inbound leads are meant to be handled and routed, and the rules for replies."),
  DOC("docs/sla_policy.md", "Support response commitments and the rules for sensitive tickets."),
  DOC("docs/collections_policy.md", "The rules finance follows when chasing overdue invoices."),
  DOC("docs/board_update_2026_q3.md", "The most recent board update, with the quarter's numbers and the leadership's stated concerns."),
  DOC("docs/processes.md", "The 31 business processes, with owner, volume, steps and pain."),
  DOC("docs/process_maps.md", "Flow diagrams for collections, cash application, inbound leads, ticket triage and renewals."),
  // Customers
  D("customers/customers.csv", "customers", "Every customer, active and churned, with plan, size, contract value, renewal date and owner.", "HubSpot (+ Stripe)", "GET /crm/v3/objects/companies; plan, seats, ARR, renewal from the contract in force"),
  D("customers/contacts.csv", "contacts", "Named contacts at each customer and their role.", "HubSpot", "GET /crm/v3/objects/contacts (customer companies only)"),
  D("customers/contracts.csv", "contracts", "One row per annual contract term. The source of ARR.", "Stripe", "GET /v1/subscriptions?status=all (+ schedules, prices): one row per annual term"),
  // Finance
  D("finance/payroll_monthly.csv", "payroll", "Monthly payroll cost by department. Ties to the payroll lines in the P&L.", "Gusto", "GET /v1/companies/{id}/payrolls (gross + employer taxes + benefits, by department)"),
  D("finance/arr_movements_monthly.csv", "arr_movements", "Monthly ARR bridge: opening, new, expansion, contraction, churn, closing.", "Stripe (derived)", "derived from contracts", "contracts"),
  D("finance/invoices.csv", "invoices", "Every invoice, with status as recorded in the ledger.", "QuickBooks", "query Invoice (+ Payment for paid date and method)"),
  D("finance/payments.csv", "payments", "Every receipt from the bank and Stripe.", "Stripe + QuickBooks", "GET /v1/charges (incl. failed) + query Payment; one row per receipt"),
  D("finance/ar_aging.csv", "ar_aging", "Unpaid invoices, aged by days past due.", "QuickBooks", "query Invoice where Balance > 0"),
  D("finance/pnl_monthly.csv", "pnl", "Monthly management P&L, down to EBITDA.", "QuickBooks", "GET /reports/ProfitAndLoss?summarize_column_by=Month"),
  D("finance/balance_sheet_monthly.csv", "balance_sheet", "Month-end balance sheet and cash movement.", "QuickBooks", "GET /reports/BalanceSheet?summarize_column_by=Month"),
  D("finance/vendor_bills.csv", "vendor_bills", "Every vendor bill. Ties to the non-payroll cost lines in the P&L.", "QuickBooks", "query Bill + Purchase (card and Expensify)"),
  // Sales
  D("sales/opportunities.csv", "opportunities", "HubSpot deals: new business, renewals and open pipeline.", "HubSpot", "GET /crm/v3/objects/deals (+ close-date history)"),
  D("sales/leads.csv", "leads", "Every lead since January 2023 (US Central times).", "HubSpot", "GET /crm/v3/objects/contacts (form conversions, lead status)"),
  D("sales/deal_notes.csv", "deal_notes", "Call notes and email threads for recent deals.", "HubSpot + Gong", "notes, emails, calls on deals + Gong POST /v2/calls/extensive"),
  ...["41952", "41988", "41999", "42035", "42065", "42071", "42083", "42084"].map((n) => DOC(`sales/proposals/proposal_OPP-${n}.md`, "A proposal sent before the customer signed.", "Google Drive (proposals/)", "Drive files.export (Markdown); DocuSign holds the signed copy")),
  // Marketing
  D("marketing/marketing_spend_monthly.csv", "marketing_spend", "Marketing programme spend by channel and month. Ties to vendor bills.", "QuickBooks (derived)", "derived from vendor bills: vendor -> channel", "vendor_bills"),
  D("marketing/web_funnel_monthly.csv", "web_funnel", "Monthly funnel by channel, from sessions to customers won.", "GA4 + HubSpot (derived)", "GA4 runReport (sessions by channel) + leads and deals", "leads, opportunities"),
  DOC("marketing/competitor_battlecards.md", "Sales battlecards for the five competitors."),
  D("marketing/reviews.csv", "reviews", "Reviews of Ledgerline and its competitors from a software review site.", "G2", "GET /api/2018-01-01/syndication/reviews per product"),
  D("marketing/blog_posts.csv", "blog_posts", "Every blog post with traffic and leads.", "HubSpot CMS + GA4", "GET /cms/v3/blogs/posts; sessions by page (GA4); leads by first page"),
  // Support
  D("support/tickets.csv", "tickets", "Every Zendesk ticket, with full text (US Central times).", "Zendesk + Intercom", "incremental/tickets/cursor (+ metric sets) + Intercom conversations"),
  D("support/tickets_monthly.csv", "tickets_monthly", "Monthly ticket volumes, response time, SLA and CSAT.", "Zendesk (derived)", "derived from tickets", "tickets"),
  D("support/help_center_articles.csv", "articles", "The help centre articles in full, with last-updated date and usage.", "Zendesk Guide", "GET /api/v2/help_center/articles (+ sections)"),
  D("support/nps_responses.csv", "nps", "Quarterly NPS survey responses.", "HubSpot", "GET /crm/v3/objects/feedback_submissions (NPS surveys)"),
  // Product, people
  D("product/usage_monthly.csv", "usage", "Product usage per customer per month (last 18 months).", "Product admin panel", "no API today: PRODUCT_USAGE_URL when engineering adds one; else the monthly export"),
  D("people/employees.csv", "employees", "Everyone employed since 2018, with title, manager, dates and salary.", "Gusto", "GET /v1/companies/{id}/employees (incl. terminated)"),
];

/** docs/processes.md "Related files", process by process (the brief). */
export const BRIEF_FILES: Record<string, string[]> = {
  "FIN-1": ["finance/invoices.csv", "finance/payments.csv", "finance/ar_aging.csv", "support/tickets.csv", "customers/customers.csv", "docs/collections_policy.md", "docs/templates/collections.md"],
  "FIN-2": ["finance/payments.csv", "finance/invoices.csv", "customers/customers.csv"],
  "FIN-3": ["finance/pnl_monthly.csv", "finance/balance_sheet_monthly.csv", "finance/vendor_bills.csv", "finance/payroll_monthly.csv", "finance/invoices.csv"],
  "FIN-4": ["finance/arr_movements_monthly.csv", "customers/contracts.csv", "sales/opportunities.csv", "support/tickets_monthly.csv", "docs/board_update_2026_q3.md"],
  "FIN-5": ["finance/vendor_bills.csv", "docs/tool_stack.md", "people/employees.csv"],
  "FIN-6": ["customers/contracts.csv", "customers/contacts.csv", "finance/invoices.csv", "docs/pricing_and_packaging.md", "support/tickets.csv"],
  "FIN-7": ["customers/contracts.csv", "finance/arr_movements_monthly.csv", "finance/payments.csv", "sales/opportunities.csv", "product/usage_monthly.csv"],
  "SAL-1": ["sales/leads.csv", "customers/customers.csv", "docs/icp.md", "docs/sales_playbook.md", "docs/templates/sdr.md"],
  "SAL-2": ["sales/leads.csv", "sales/opportunities.csv", "customers/customers.csv", "docs/icp.md", "sales/deal_notes.csv"],
  "SAL-3": ["sales/leads.csv", "sales/opportunities.csv", "customers/customers.csv", "product/usage_monthly.csv", "sales/deal_notes.csv", "marketing/competitor_battlecards.md"],
  "SAL-4": ["docs/pricing_and_packaging.md", "sales/opportunities.csv", "customers/contracts.csv", "sales/proposals/", "sales/deal_notes.csv"],
  "SAL-5": ["sales/opportunities.csv", "sales/leads.csv", "sales/deal_notes.csv"],
  "SAL-6": ["sales/opportunities.csv", "sales/leads.csv", "marketing/marketing_spend_monthly.csv", "sales/deal_notes.csv", "marketing/reviews.csv", "marketing/competitor_battlecards.md"],
  "MKT-1": ["support/tickets.csv", "support/help_center_articles.csv", "sales/leads.csv", "docs/company_overview.md", "marketing/blog_posts.csv"],
  "MKT-2": ["marketing/marketing_spend_monthly.csv", "marketing/web_funnel_monthly.csv", "sales/leads.csv", "sales/opportunities.csv", "customers/customers.csv"],
  "MKT-3": ["sales/leads.csv", "customers/customers.csv"],
  "MKT-4": ["sales/leads.csv", "sales/opportunities.csv", "docs/icp.md", "docs/templates/nurture.md"],
  "MKT-5": ["sales/opportunities.csv", "docs/company_overview.md", "docs/pricing_and_packaging.md", "marketing/competitor_battlecards.md", "marketing/reviews.csv"],
  "CS-1": ["customers/customers.csv", "customers/contracts.csv", "product/usage_monthly.csv", "support/tickets.csv"],
  "CS-2": ["customers/contracts.csv", "customers/customers.csv", "product/usage_monthly.csv", "support/tickets.csv", "finance/invoices.csv", "sales/opportunities.csv", "docs/templates/renewal.md"],
  "CS-3": ["product/usage_monthly.csv", "customers/contracts.csv", "customers/customers.csv", "support/tickets.csv", "support/nps_responses.csv", "finance/invoices.csv"],
  "CS-4": ["product/usage_monthly.csv", "support/tickets.csv", "customers/contracts.csv", "customers/customers.csv"],
  "CS-5": ["product/usage_monthly.csv", "customers/contracts.csv", "support/tickets.csv", "docs/pricing_and_packaging.md"],
  "SUP-1": ["support/tickets.csv", "customers/customers.csv", "docs/sla_policy.md"],
  "SUP-2": ["support/tickets.csv", "support/help_center_articles.csv", "customers/customers.csv", "docs/sla_policy.md", "docs/templates/support_macro.md", "docs/billing_engine_rewrite_2026.md"],
  "SUP-3": ["support/help_center_articles.csv", "support/tickets.csv", "docs/billing_engine_rewrite_2026.md", "docs/templates/support_macro.md"],
  "SUP-4": ["support/tickets.csv", "customers/customers.csv"],
  "SUP-5": ["support/tickets.csv", "support/nps_responses.csv", "customers/customers.csv", "marketing/reviews.csv"],
  "OPS-1": ["finance/arr_movements_monthly.csv", "sales/opportunities.csv", "sales/leads.csv", "support/tickets.csv", "finance/ar_aging.csv"],
  "OPS-2": ["customers/customers.csv", "customers/contacts.csv", "sales/leads.csv", "finance/payments.csv", "support/tickets.csv"],
  "OPS-3": ["customers/customers.csv", "customers/contracts.csv", "customers/contacts.csv", "finance/invoices.csv", "support/tickets.csv", "product/usage_monthly.csv", "support/nps_responses.csv"],
};

/**
 * Files the tools read beyond the brief's list (the customer context every process shares reads customers,
 * contacts, contracts, invoices, payments, tickets, usage and NPS). Kept by hand: a test checks every path exists.
 */
export const ALSO_READS: Record<string, string[]> = {
  "FIN-1": ["customers/contacts.csv", "docs/process_maps.md", "people/employees.csv"],
  "FIN-3": ["finance/payments.csv", "finance/ar_aging.csv", "finance/arr_movements_monthly.csv"],
  "FIN-4": ["customers/customers.csv", "finance/invoices.csv", "finance/ar_aging.csv", "finance/pnl_monthly.csv", "finance/balance_sheet_monthly.csv", "finance/payroll_monthly.csv", "marketing/marketing_spend_monthly.csv", "marketing/web_funnel_monthly.csv", "sales/leads.csv", "support/nps_responses.csv", "support/tickets.csv", "support/help_center_articles.csv"],
  "FIN-6": ["customers/customers.csv", "product/usage_monthly.csv"],
  "FIN-7": ["finance/invoices.csv"],
  "SAL-1": ["people/employees.csv"],
  "SAL-3": ["support/nps_responses.csv"],
  "MKT-1": ["sales/deal_notes.csv"],
  "MKT-4": ["customers/customers.csv"],
  "CS-1": ["customers/contacts.csv"],
  "CS-3": ["customers/contacts.csv", "people/employees.csv"],
  "SUP-1": ["people/employees.csv", "finance/invoices.csv"],
  "SUP-2": ["docs/process_maps.md"],
  "SUP-5": ["people/employees.csv"],
  "OPS-1": ["finance/invoices.csv", "finance/payments.csv", "support/tickets_monthly.csv"],
  "OPS-2": ["customers/contracts.csv"],
};

/** Files the brief lists for a process that its tool does not use yet, and why (shown on Processes). */
export const NOT_USED: Record<string, Record<string, string>> = {
  "FIN-7": { "sales/opportunities.csv": "new business comes from the 12-month average, not the weighted pipeline", "product/usage_monthly.csv": "churn comes from the ARR bridge, not from account health", "customers/contracts.csv": "renewals are not rolled forward term by term" },
  "SAL-1": { "docs/icp.md": "the ICP rules are written into the tool (10 to 1,000 staff; US, UK, Canada)", "docs/sales_playbook.md": "routing rules are written into the tool (under 200 staff to Nick or Leila)" },
  "SAL-6": { "marketing/marketing_spend_monthly.csv": "cost per channel is on Follow channels to revenue (MKT-2)", "marketing/reviews.csv": "competitor reviews are on Keep battlecards current (MKT-5)" },
  "MKT-1": { "docs/company_overview.md": "not needed for ranking topics" },
  "MKT-5": { "sales/opportunities.csv": "lost deals per competitor are on Learn from wins and losses (SAL-6)", "docs/company_overview.md": "not needed", "docs/pricing_and_packaging.md": "not needed" },
  "CS-2": { "docs/templates/renewal.md": "the brief is written from scratch; the renewal email templates are not used yet" },
  "SUP-1": { "docs/sla_policy.md": "the SLA hours (4 and 1 business hours, 8-18) are written into the tool" },
  "SUP-2": { "docs/templates/support_macro.md": "answers are drafted from help articles, not macros", "docs/sla_policy.md": "the sensitive-ticket rule is written into the tool" },
  "SUP-3": { "docs/templates/support_macro.md": "macros written before the rewrite are not checked yet" },
  "SUP-5": { "marketing/reviews.csv": "public reviews are not matched to customers" },
  "OPS-1": { "finance/ar_aging.csv": "overdue is counted from the invoices (same total)" },
};

/** Every file a process touches: the brief's list plus what the tool also reads, each marked. */
export function filesFor(process: string) {
  const brief = BRIEF_FILES[process] ?? [], extra = ALSO_READS[process] ?? [], unused = NOT_USED[process] ?? {};
  return [
    ...brief.map((path) => ({ path, brief: true, used: !(path in unused), note: unused[path] ?? "" })),
    ...extra.filter((p) => !brief.includes(p)).map((path) => ({ path, brief: false, used: true, note: "" })),
  ];
}
/** The processes that use a file (brief or tool). */
export function processesUsing(path: string) {
  const ids = new Set<string>();
  for (const [id, files] of Object.entries(BRIEF_FILES)) if (files.some((f) => f === path || (f.endsWith("/") && path.startsWith(f)))) ids.add(id);
  for (const [id, files] of Object.entries(ALSO_READS)) if (files.includes(path)) ids.add(id);
  return [...ids];
}
