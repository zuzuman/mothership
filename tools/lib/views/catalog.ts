// Plain-language catalogue of every process, for the Processes page.
// One entry per process id: what job it is, the problem it fixes, what the
// tool does, what AI does and what stays with a person. Written for the people
// doing the work, not for engineers. Process codes (FIN-1...) stay as small
// reference labels only.

export interface CatalogEntry {
  /** What the job is, as people say it ("Chase overdue invoices"). */
  name: string;
  /** The problem today, one line, from the brief. */
  problem: string;
  /** What the tool does about it, one line. */
  does: string;
  /** What AI does (empty = no AI in this process). */
  ai: string;
  /** What a person decides. */
  person: string;
  /** Who owns the outcome: roles in braces are filled from HR ("{AR Specialist}" -> "Priya Nair, AR Specialist"),
   *  see lib/owners.ts. The process_owners setting overrides it. */
  owner: string;
  /** Who works the queue (the item's owner on Today), as a role in braces. Absent = the item's own owner
   *  (the customer's account manager, the deal owner, the ticket's assignee). */
  acts?: string;
  /** Its work shows on another process's items (e.g. answer drafts on tickets). */
  via?: string;
  /** Where to start when the process has no queue of its own. */
  link?: { href: string; label: string };
  /** The brief's steps (docs/processes.md), and what happens to each: auto = the tool does it, assist = the tool
   *  prepares it and a person approves, person = stays with a person, gap = not covered yet. */
  steps?: [string, "auto" | "assist" | "person" | "gap", string][];
  /** How it could run end to end without a person: what to connect, which settings to switch to automatic and
   *  what is still to build. At most four sentences (tests/catalog.test.ts). */
  automate?: string;
}

export const CATALOG: Record<string, CatalogEntry> = {
  "FIN-1": { acts: "{AR Specialist}", name: "Chase overdue invoices", owner: "{AR Specialist} (escalations: {VP Finance})", problem: "Reminders go out late and inconsistently, customers with a complaint or a payment in flight get chased, and failed card payments are rarely followed up.", does: "Every morning: applies the cash it is sure of, takes out disputes, escalations and invoices cash may already pay, and puts every other invoice at the policy step (courtesy note, 7, 21, 45 days, escalate at 90). Routine reminders go out as one daily batch.", ai: "Reads open tickets for disputes and escalations; writes the personal emails to the largest accounts; suggests payment plans within the approval limits.", person: "One click for the daily batch; reads anything to the 50 largest accounts, final reminders and escalations; decides holds, plans and write-offs." },
  "FIN-2": { acts: "{Staff Accountant}", name: "Match payments to invoices", owner: "{Staff Accountant}", problem: "Matching lags 3-5 days, so paid invoices look unpaid.", does: "Matches each bank and Stripe receipt to its invoice by reference, amount and customer name, with a confidence score.", ai: "Reads messy bank references the rules cannot parse.", person: "Posts each match in QuickBooks; investigates the uncertain ones." },
  "FIN-3": { acts: "{VP Finance}", name: "Close the month and explain variances", owner: "{VP Finance}", problem: "Commentary is written from scratch each month; variances are explained from memory.", does: "Rebuilds revenue, deferred revenue, receivables, unapplied cash and cash movement from invoices, receipts, bills and payroll and ties each to the books; then flags P&L lines that moved more than the thresholds, with the vendors or headcount behind them; then prepares the revenue-recognition, vendor-accrual and commission journals (posted to QuickBooks once approved) and tracks the close checklist against a 3-day target.", ai: "Drafts the month's commentary from the variance drivers.", person: "Approves each journal and signs off the commentary." },
  "FIN-4": { acts: "{FP&A Analyst}", name: "Prepare the board KPI pack", owner: "{FP&A Analyst}", problem: "Numbers come from four systems and rarely agree first time.", does: "Computes about 25 board metrics from one definition each, checks that the systems agree, that summary files match their sources and that the last board update matches the books.", ai: "Drafts the board narrative and names open reconciliation items.", person: "Decides what goes to the board." },
  "FIN-5": { acts: "{Staff Accountant}", name: "Review software spend", owner: "{Staff Accountant}", problem: "Nobody owns the software list; overlapping and unused tools renew unnoticed.", does: "Lists every paid tool from the bills with its owner (the paying team when nobody is named), overlaps (including features another tool already has) and tools that stopped billing; finds software paid for but not on the list (bills and card statements), warns owners before renewal notice dates, and takes new requests through a link anyone at the company can use.", ai: "Suggests cancel, consolidate or renegotiate.", person: "Every cancellation and renewal decision." },
  "FIN-6": { acts: "{AR Specialist}", name: "Check renewal invoices", owner: "{AR Specialist}", problem: "Wrong seats, prices or billing contacts cause disputes and late payment.", does: "Checks each upcoming renewal invoice against usage, the price list, the first invoice amount and the billing contacts, including people who left but still get the invoices.", ai: "Writes the renewal notice with exact seats, price and total.", person: "Approves and sends the invoice." },
  "FIN-7": { acts: "{FP&A Analyst}", name: "Forecast revenue and cash", owner: "{FP&A Analyst}", problem: "Churn and collection assumptions are guesses.", does: "Forecasts ARR and cash bottom-up: every contract renewing with the odds of its health band, the pipeline weighted by real win rates, collections by their timing; backtested against what happened, beside the top-down method.", ai: "Explains the forecast and its error in plain words.", person: "The forecast that is used." },
  "SAL-1": { acts: "{Sales Development Rep}", name: "Answer and route new leads", owner: "{Sales Development Rep}", problem: "First replies take most of a day; customers, students and vendors get sales emails.", does: "Sorts every lead the way the SDR does (customer, student, vendor, competitor, spam, too small or outside the ICP, prospect), routes prospects by firm size and sets a respond-by time in business hours; tells the account executive at once (Slack, text or email), writes owner and status to HubSpot, and, when switched on, sends declines, customer hand-offs and the after-hours reply with the booking link by itself.", ai: "Reads the message and drafts the first reply.", person: "Replies to prospects, unless switched to automatic." },
  "SAL-2": { acts: "{Account Executive}", name: "Outbound: find and approach prospects", owner: "{Account Executive}", problem: "Outbound is generic and produces few meetings.", does: "Builds target lists from Apollo or an imported list (ZoomInfo, LinkedIn), scores each person against the ICP, skips firms already known, and re-approaches lost and paused deals; three emails (days 0, 3 and 8) after one approval, stopped by a reply, all logged in HubSpot.", ai: "Writes the three emails from the firm's facts and why firms like it bought.", person: "Approves each list and first email." },
  "SAL-3": { via: "SAL-5", name: "Prepare for demos", owner: "{Account Executive}", problem: "Preparation varies by rep; references are picked from memory.", does: "Puts the deal, the lead's message, notes and two similar reference customers in one place.", ai: "Writes a one-page demo brief.", person: "Runs the demo." },
  "SAL-4": { via: "SAL-5", name: "Draft quotes and proposals", owner: "{Account Executive}", problem: "Quotes take a day or two and discounts are inconsistent.", does: "Prices from the internal list, routes discounts by the approval rules and fills the proposal in the house format the signed proposals use.", ai: "Writes the 'what you asked for' paragraph from the deal and its notes.", person: "Price and discount approval." },
  "SAL-5": { name: "Review the pipeline", owner: "{Head of Sales}", problem: "CRM fields are stale and close dates slip without comment.", does: "Flags deals with slipped dates, no activity or no next step, and weights the forecast by real win rates; reminds each rep on Monday of the deals to update and records the forecast the Head of Sales commits.", ai: "Summarises each deal and its risk.", person: "The forecast call and next steps." },
  "SAL-6": { acts: "{Sales Ops Analyst}", name: "Learn from wins and losses", owner: "{Sales Ops Analyst}", problem: "Done rarely, from the loss-reason dropdown alone.", does: "Win rates by rep, source and segment; compares the dropdown with the call notes.", ai: "Reads the real loss reason from the notes, with a quote.", person: "Conclusions and changes." },
  "MKT-1": { acts: "{Content Marketer}", name: "Choose, write and watch content", owner: "{Content Marketer}", problem: "Topics are not tied to what prospects ask or customers struggle with.", does: "Ranks topics by how often prospects and customers ask about them, and watches the topics you add, month by month, across tickets, prospect messages, deal notes, reviews, competitor news and webinar questions, next to Google Trends.", ai: "Writes the whole first draft from the real questions and the help articles, and lists what to check.", person: "What gets written; edits, images and publishing (approved drafts arrive in HubSpot as drafts)." },
  "MKT-2": { acts: "{Marketing Ops Specialist}", name: "Follow channels to revenue", owner: "{Marketing Ops Specialist}", problem: "Reporting stops at cost per lead.", does: "Spend, sessions, leads, wins and ARR by channel, with cost per win and ARR per dollar; wins counted by close date, as the web funnel counts them; recommends each quarter's budget move (a floor, a cap per quarter, test budgets kept, expected effect halved).", ai: "Writes the case for the move.", person: "Approves the plan; finance gets it." },
  "MKT-3": { acts: "{Demand Gen Manager}", name: "Follow up after events", owner: "{Demand Gen Manager}", problem: "Follow-up goes out days later and is the same for everyone.", does: "Imports any webinar platform's attendee report (or fetches it from Zoom or ON24): who stayed, left early, never came, never got the invitation, and who asked what; customers go to their account manager and engaged prospects to the SDR at once.", ai: "Makes each follow-up personal.", person: "Approves the follow-ups, or lets them go by themselves." },
  "MKT-4": { acts: "{Demand Gen Manager}", name: "Revive stalled leads", owner: "{Demand Gen Manager}", problem: "Leads marked 'not now' are rarely looked at again.", does: "Puts parked leads in the sequence for their kind of firm (seven, from the ICP), sends it on business days, counts clicks, replies, bounces and unsubscribes, and hands people who reply to the SDR at once; firms that came back are revived.", ai: "Writes each sequence from what such firms asked and how the last version did.", person: "Approves each sequence and who is enrolled." },
  "MKT-5": { acts: "{VP Marketing}", name: "Keep battlecards current", owner: "{VP Marketing}", problem: "Battlecards are a year old.", does: "Compares recent reviews of each competitor with what the battlecard says, and lists reviews that say a competitor changed since the card was written.", ai: "Rewrites the card from recent reviews only.", person: "Publishing the card." },
  "MKT-6": { acts: "{VP Marketing}", link: { href: "social.html", label: "Write a post" }, name: "Write and publish social posts", owner: "{VP Marketing}", problem: "Posts are written by hand when someone has time, and nobody tracks what works.", does: "Turns blog posts, content gaps and competitor news into posts for LinkedIn, Facebook and X, publishes approved ones and collects their engagement.", ai: "Writes one version per channel in the house voice, learning from the best past posts; explains what works.", person: "Approves every post before it goes out; posts by hand where a channel is not connected." },
  "MKT-7": { acts: "{VP Marketing}", link: { href: "insights.html#mkt7-news", label: "See the news" }, name: "Watch competitor news", owner: "{VP Marketing}", problem: "Competitor moves are noticed by accident; battlecards are a year old.", does: "Collects news about the five competitors every few hours, drops stories about namesakes, and puts the relevant ones on Today.", ai: "Classifies each story, says what it means for Ledgerline and drafts a battlecard line.", person: "Adds lines to the battlecard, tells sales, or dismisses the story." },
  "CS-1": { acts: "{Implementation Specialist}", name: "Onboard new customers", owner: "{Implementation Specialist}", problem: "Slow onboardings become low-usage customers.", does: "Writes the data request on day one, turns the customer's own spreadsheets into Ledgerline's import files (open invoices checked against their receivables), lists the set-up they imply, and flags onboardings that stall.", ai: "Matches odd column names from the shape of their values (never the data) and writes the check-in.", person: "Approves the files or asks the customer; configures the account and trains the admins." },
  "CS-2": { name: "Prepare renewals", owner: "{Account Manager}", problem: "Unpaid invoices and complaints are found on the renewal call.", does: "Puts usage, money and support history for each upcoming renewal in one brief.", ai: "Writes the renewal call brief.", person: "The renewal conversation." },
  "CS-3": { name: "Spot accounts at risk", owner: "{Head of Customer Success}", problem: "Most churned customers were green the quarter before.", does: "Scores health from usage, tickets, NPS and payments, tested on customers who left.", ai: "Drafts a save plan and a note to the customer.", person: "The plan and the call." },
  "CS-4": { name: "Prepare business reviews", owner: "{Account Manager}", problem: "Each review takes hours, so only the largest accounts get one.", does: "Gathers usage, health and outcomes per account.", ai: "Drafts the review.", person: "Presents it." },
  "CS-5": { name: "Spot expansion", owner: "{Account Manager}", problem: "Full seat use and higher-plan questions are noticed by accident.", does: "Flags accounts at or over their seats, or asking for higher-plan features.", ai: "", person: "Whether and how to approach the customer." },
  "SUP-1": { name: "Sort and route tickets", owner: "{Support Agent} (lead: {Head of Support})", problem: "A quarter of tickets go to the wrong person; Enterprise SLAs are missed weekly.", does: "AI reads every ticket (rules as the fallback, agreement with the agents' tags tracked), routes it, writes category, priority and assignee to Zendesk, warns before an SLA is missed and answers out-of-hours tickets with an answer time.", ai: "Categorises every ticket and flags sensitive ones.", person: "Sensitive tickets and anything the AI is unsure of." },
  "SUP-2": { via: "SUP-1", name: "Draft ticket answers", owner: "{Head of Support}", problem: "Most time goes on questions the help centre already answers.", does: "Finds the current help articles for each question.", ai: "Drafts an answer from current articles only; refuses sensitive tickets.", person: "Sends every answer, except how-to answers the SLA policy allows, which go by themselves once a lead switches it on." },
  "SUP-3": { acts: "{Head of Support}", name: "Fix the help centre", owner: "{Head of Support}", problem: "A third of articles are out of date since the billing rewrite; nobody knows which.", does: "Finds stale articles and topics customers ask about that have no article.", ai: "Rewrites stale articles and drafts missing ones, listing what it does not know.", person: "Publishing." },
  "SUP-4": { acts: "{Technical Support Specialist}", name: "Spot incidents early", owner: "{Technical Support Specialist}", problem: "An incident can run a week before anyone connects the reports.", does: "Groups similar tickets and flags spikes against normal volume.", ai: "Drafts the incident note and status-page text.", person: "Declaring the incident." },
  "SUP-5": { acts: "{Head of Support}", name: "Follow up on unhappy customers", owner: "{Head of Support}", problem: "Low scores get a reply days later; the account manager hears last.", does: "Lists every low CSAT and NPS response with the account context; the account manager is told within minutes.", ai: "Drafts the reply and a note to the account manager.", person: "Sends the reply to the customer." },
  "OPS-1": { acts: "{Chief Operating Officer}", name: "Weekly metrics digest", owner: "{Chief Operating Officer}", problem: "Arrives late and says what happened, not why.", does: "The Monday digest: the last 7 days against the 7 before, and the month against last month and last year, each number with what drove it; sent by itself on Monday morning to the head of each team, or approved first.", ai: "Explains why the numbers moved, from the drivers only.", person: "" },
  "OPS-2": { acts: "{Sales Ops Analyst}", name: "Clean up customer records", owner: "{Sales Ops Analyst}", problem: "The same customer is spelled differently in every system.", does: "Links records across systems, proposes each fix by rules of record and, once confirmed, writes it to Zendesk, HubSpot, QuickBooks and Stripe; bank payer names become aliases.", ai: "Explains each proposed fix.", person: "Confirms every fix." },
  "OPS-3": { link: { href: "customers.html", label: "Find a customer" }, name: "Everything about one customer", owner: "{Chief Operating Officer}", problem: "Four systems and ten minutes per question.", does: "One page per customer with money, support, usage and sales.", ai: "Answers questions about the customer from its record.", person: "" },
  "REQ-1": { link: { href: "tool.html?id=software-requests&page=req-1", label: "Request software" }, name: "Request new software", owner: "{VP Finance}", problem: "Tools are bought on cards without anyone knowing.", does: "A request form that checks for tools we already pay for.", ai: "Classifies an unknown tool and finds similar paid ones.", person: "Finance approves anything uncertain." },
  "REQ-2": { acts: "{VP Finance}", name: "Approve software requests", owner: "{VP Finance}", problem: "", does: "The finance queue of software requests.", ai: "", person: "Approve or decline." },
  "PPL-1": { link: { href: "tool.html?id=software-requests&page=ppl-1", label: "Onboard or offboard someone" }, name: "Onboard and offboard people", owner: "{People Operations Manager} (costs: {VP Finance})", problem: "New starters wait for access, leavers keep it, and nobody knows what each person's software costs or who grants it.", does: "Lists everyone in HR; for a new starter or a leaver, the tools their role needs with the cost per person and who grants or removes access, and one email to the manager copying every admin, finance and people ops.", ai: "", person: "Which tools the person gets; sending the email." },
  "PPL-2": { link: { href: "tool.html?id=software-requests&page=ppl-2", label: "Software per person" }, name: "Software seats per person", owner: "{IT & Office Coordinator} (costs: {VP Finance})", problem: "Nobody knows who has a seat in which tool; people who leave keep paid seats.", does: "Lists every tool from every source with what a seat costs, who has one (synced from Zendesk and HubSpot, assumed from each team's tools elsewhere) and seats of people who left, people HR cannot place and seats nobody uses.", ai: "", person: "Approves each seat added or removed; the tool's admin does the ones the app cannot." },
  "AI-1": { link: { href: "index.html", label: "Brief me on Today" }, name: "Assistant", owner: "{Chief Operating Officer}", problem: "", does: "Morning briefing, questions about the numbers and about one customer.", ai: "Picks what to do first; answers questions from the data only.", person: "What to act on." },
};

// The brief's steps per process and how each is covered (review of 2026-12-01). Shown on Processes.
const STEPS: Record<string, CatalogEntry["steps"]> = {
 "FIN-1": [
  [
   "Export the AR aging report from QuickBooks",
   "auto",
   "Read from QuickBooks (or the export) every morning at 07:00 Central"
  ],
  [
   "Check each overdue account for an open dispute or support escalation",
   "auto",
   "Open tickets are read for disputes and escalations; those invoices are held"
  ],
  [
   "Write reminder emails from the saved templates",
   "auto",
   "Routine reminders go out as one daily batch from the company templates, threats removed"
  ],
  [
   "Phone the largest overdue accounts",
   "assist",
   "The 50 largest accounts, final reminders and 90+ days come to a person with the context"
  ],
  [
   "Agree payment plans and log them",
   "assist",
   "AI suggests a plan within the approval limits; the decision is logged"
  ],
  [
   "Escalate stuck accounts to the VP Finance",
   "auto",
   "Unpaid at 90 days goes to the VP Finance's queue"
  ]
 ],
 "FIN-2": [
  [
   "Download the bank and Stripe activity",
   "auto",
   "Stripe and QuickBooks receipts, merged (one row per receipt)"
  ],
  [
   "Match each receipt to an open invoice by memo, payer and amount",
   "auto",
   "Matches at 0.85 confidence or more are posted (right on 399 of 400 past receipts); AI reads messy memos"
  ],
  [
   "Chase the customer when a payment cannot be matched",
   "person",
   "Uncertain receipts are listed with the candidate invoices"
  ],
  [
   "Mark the invoice paid in QuickBooks",
   "assist",
   "Writes the QuickBooks apply-payment file; no write-back to QuickBooks yet"
  ]
 ],
 "FIN-3": [
  [
   "Reconcile bank, Stripe and AR",
   "auto",
   "Receipts, cash paid out, the bank balance, receivables and unapplied cash tied to the books"
  ],
  [
   "Post revenue recognition and deferred revenue from the billing schedule",
   "assist",
   "The journal is prepared from the billing schedule; posted to QuickBooks when the VP Finance approves (QBO_WRITE=on)"
  ],
  [
   "Accrue commissions and vendor bills",
   "assist",
   "Accruals for recurring vendors that have not billed and for commissions on the month's bookings, prepared and posted on approval"
  ],
  [
   "Build the P&L and balance sheet",
   "auto",
   "QuickBooks builds them once the journals are in; the tool ties them out and tracks the close checklist"
  ],
  [
   "Write variance commentary for the CEO",
   "assist",
   "AI drafts it from the flagged lines and their drivers; the VP Finance signs it off"
  ]
 ],
 "FIN-4": [
  [
   "Pull ARR movements, churn and retention from billing data",
   "auto",
   "From the ARR bridge, rebuilt from contracts as a check"
  ],
  [
   "Pull pipeline and funnel numbers from HubSpot",
   "auto",
   "Open pipeline, win rate, leads"
  ],
  [
   "Pull support and CSAT numbers from Zendesk",
   "auto",
   "Tickets, first response, SLA met, CSAT, NPS"
  ],
  [
   "Assemble the tables and charts",
   "assist",
   "27 metrics with one definition each and 17 checks; no slide export"
  ],
  [
   "Draft the narrative with the CEO and COO",
   "assist",
   "AI drafts from the numbers only and names failed checks as open items"
  ]
 ],
 "FIN-5": [
  [
   "Collect bills from email and card statements",
   "assist",
   "Bills from QuickBooks; card or expense exports (any CSV) are scanned for software not on the list"
  ],
  [
   "Code each to a category and department",
   "assist",
   "The paying team owns it when nobody is named; unlisted tools are listed with an owner on approval"
  ],
  [
   "Get approval from the budget owner",
   "assist",
   "New tools come through Request software (a link anyone can use); the owner and finance approve"
  ],
  [
   "Pay and file",
   "gap",
   "Not covered"
  ],
  [
   "List software subscriptions each quarter and ask owners if they are still used",
   "assist",
   "The list builds itself from bills with owners, overlaps, stopped tools and renewal notice dates; AI suggests cancel or merge; owners decide"
  ]
 ],
 "FIN-6": [
  [
   "Get the renewal terms from the account manager",
   "person",
   "The account manager decides (Prepare renewals)"
  ],
  [
   "Update seats, plan and price in Stripe",
   "gap",
   "Proposed seats and price are shown; Stripe is not changed by the tool"
  ],
  [
   "Raise the invoice and check it against the contract",
   "assist",
   "Seats against usage, price against the list, discount, first invoice amount"
  ],
  [
   "Send it to the billing contact on file",
   "assist",
   "AI writes the renewal notice; billing contacts who left are flagged"
  ],
  [
   "Fix and reissue when the customer queries it",
   "gap",
   "Disputed invoices are held by collections; no reissue flow"
  ]
 ],
 "FIN-7": [
  [
   "Roll forward the renewal schedule",
   "auto",
   "Every contract term in the horizon, renewing at the rate measured for its health band"
  ],
  [
   "Estimate churn and expansion by asking CS",
   "auto",
   "From the CS-3 health score, tested on the last 12 months of renewals"
  ],
  [
   "Add expected new business from the sales forecast",
   "auto",
   "The pipeline weighted by real win rates by firm size, plus deals that close inside 60 days"
  ],
  [
   "Model collections timing",
   "auto",
   "Same month last year scaled by ARR growth: 3% off over six months"
  ],
  [
   "Compare last month's forecast to actuals",
   "auto",
   "Six-month backtest of both methods, side by side"
  ]
 ],
 "SAL-1": [
  [
   "Read each form fill",
   "auto",
   "Every lead classified by rules; AI re-reads messages"
  ],
  [
   "Look up the company to judge size and fit",
   "auto",
   "Size band, industry and country against the ICP (no enrichment tool since Clearbit lapsed)"
  ],
  [
   "Check whether they are already a customer",
   "auto",
   "By company name and email domain; the account manager is told"
  ],
  [
   "Reply and book a call, or disqualify",
   "assist",
   "Drafted from the SDR templates; with the settings on, declines, customer hand-offs and the after-hours reply with the booking link go by themselves"
  ],
  [
   "Assign to an account executive by company size",
   "auto",
   "Under 200 staff to Nick or Leila, 200+ to Owen or Grace; told at once by Slack, text or email; owner and status written to HubSpot"
  ]
 ],
 "SAL-2": [
  [
   "Build a target list by industry and size",
   "assist",
   "Apollo search or an imported list (ZoomInfo, LinkedIn), scored against the ICP, known firms skipped; the AE approves the list"
  ],
  [
   "Research each firm",
   "assist",
   "The firm's facts from the list and the deal history of firms like it; no web research"
  ],
  [
   "Write a first email and two follow-ups",
   "assist",
   "AI writes all three; after one approval the follow-ups go on days 3 and 8 by themselves and a reply stops them"
  ],
  [
   "Log activity in HubSpot",
   "auto",
   "Contacts created and every email logged (HUBSPOT_WRITE=on)"
  ]
 ],
 "SAL-3": [
  [
   "Read the lead's form fill and any email thread",
   "auto",
   "One pack per deal with the message and the notes"
  ],
  [
   "Research the firm and the attendees",
   "assist",
   "From the CRM and product data; no web research"
  ],
  [
   "Pick the two or three product areas to show",
   "assist",
   "AI demo brief"
  ],
  [
   "Find a similar customer to reference",
   "auto",
   "Same industry and size, high usage, happy NPS"
  ]
 ],
 "SAL-4": [
  [
   "Work out seats, plan and implementation fee",
   "auto",
   "From the internal price list"
  ],
  [
   "Check the internal price list and discount rules",
   "auto",
   "Discount over 10% routes to the Head of Sales"
  ],
  [
   "Build the proposal document",
   "auto",
   "The house format of the signed proposals, filled from the price list; AI writes only what the prospect asked for"
  ],
  [
   "Get discount approval from the Head of Sales",
   "assist",
   "Flagged; approval is not tracked in the tool"
  ],
  [
   "Send for signature",
   "gap",
   "DocuSign is not connected"
  ]
 ],
 "SAL-5": [
  [
   "Each AE updates stages and close dates",
   "assist",
   "Monday reminder to each rep of the deals to update; the update is theirs, in HubSpot"
  ],
  [
   "Sales ops checks for stale or missing fields",
   "auto",
   "No activity, open too long, close date passed or slipped, no next step"
  ],
  [
   "Head of Sales reviews each deal on a call",
   "assist",
   "AI summarises each deal and its risk"
  ],
  [
   "Commit a forecast for the month and quarter",
   "assist",
   "Weighted by real win rates by firm size; the commit is recorded"
  ]
 ],
 "SAL-6": [
  [
   "Export closed opportunities",
   "auto",
   "Last 12 months"
  ],
  [
   "Group by loss reason, segment, source and rep",
   "auto",
   "Win rates by rep, source and firm size"
  ],
  [
   "Listen to a sample of call recordings",
   "assist",
   "AI reads the call notes for the real loss reason, with a quote"
  ],
  [
   "Present findings to sales and marketing",
   "assist",
   "AI narrative from the table"
  ]
 ],
 "MKT-1": [
  [
   "Pick topics from keyword research and sales questions",
   "auto",
   "Topics ranked by how often tickets, prospects and deal notes ask; topics you watch, with Google Trends"
  ],
  [
   "Interview an internal expert or a customer",
   "person",
   ""
  ],
  [
   "Draft, edit and add images",
   "assist",
   "AI writes the whole first draft from the real questions and help articles and lists what to check; edits and images are the writer's"
  ],
  [
   "Publish and distribute by email and social",
   "assist",
   "Approved drafts go to HubSpot as drafts (HUBSPOT_WRITE=on), published there by a person; social posts are written and published after approval"
  ]
 ],
 "MKT-2": [
  [
   "Export spend from each ad platform",
   "auto",
   "Marketing bills by channel (they tie to the spend file); ad platforms optional"
  ],
  [
   "Export leads and opportunities from HubSpot",
   "auto",
   ""
  ],
  [
   "Join them by channel",
   "auto",
   "Sessions, leads, deals and wins per channel"
  ],
  [
   "Work out cost per lead, per opportunity and per customer",
   "auto",
   "Cost per lead, per win, ARR won per dollar"
  ],
  [
   "Recommend budget moves",
   "assist",
   "A quarterly plan: under the ARR-per-dollar floor gives to the best returners, capped, test budgets kept; the VP Marketing approves and finance gets it"
  ]
 ],
 "MKT-3": [
  [
   "Import the attendee list",
   "assist",
   "Any webinar platform's attendee report (CSV), or fetched from Zoom or ON24 with their keys"
  ],
  [
   "Split into attended, registered and no-show",
   "auto",
   "Stayed, most of it, left early, no-show, invitation bounced, joined on a forwarded link; who asked what"
  ],
  [
   "Write follow-up emails",
   "assist",
   "One per person for what they did (and asked); AI makes it personal; with the setting on they go by themselves"
  ],
  [
   "Pass engaged contacts to the SDR",
   "auto",
   "At import: the SDR is told with a HubSpot task, customers' account managers are told, bounced invitations become a task to find the new address"
  ]
 ],
 "MKT-4": [
  [
   "Segment contacts by industry and size",
   "auto",
   "Seven kinds of firm from the ICP (law, accounting, architecture and engineering, agencies, IT services, consultancies, other)"
  ],
  [
   "Maintain three email sequences",
   "assist",
   "AI writes a version per kind of firm from what such firms asked and how the last one did; marketing approves the copy; the app sends it on business days"
  ],
  [
   "Review open and reply rates monthly",
   "auto",
   "Clicks (tracked links), replies (HubSpot inbox), bounces, unsubscribes and opens (SendGrid or any export) per sequence and email"
  ],
  [
   "Pass re-engaged contacts back to sales",
   "auto",
   "A reply goes to the SDR at once with a HubSpot task; clicks on two emails come to marketing; firms that came back are revived"
  ]
 ],
 "MKT-5": [
  [
   "Check competitor sites and pricing pages",
   "assist",
   "Competitor news is collected (Watch competitor news); pricing pages are not read"
  ],
  [
   "Read new reviews of Ledgerline and competitors",
   "auto",
   "Per competitor, with reviews that say something changed since the card"
  ],
  [
   "Update the battlecards",
   "assist",
   "AI rewrites the card from recent reviews only"
  ],
  [
   "Share a summary with sales",
   "assist",
   "Published after approval"
  ]
 ],
 "CS-1": [
  [
   "Kick-off call and data request",
   "assist",
   "The data request is written for each new customer, to their admin, from their owner; the call stays with a person"
  ],
  [
   "Import clients, rates and open invoices",
   "assist",
   "The customer's own CSV or Excel files mapped to the import templates, cleaned and checked; open invoices against their receivables; the specialist approves or sends the customer the questions; uploaded in the admin panel"
  ],
  [
   "Configure retainers, milestones and approval rules",
   "assist",
   "The set-up the files imply (retainers, milestones, approval threshold, terms, currencies, plan limits) is listed; configured by hand"
  ],
  [
   "Connect the accounting integration",
   "auto",
   "Whether it is connected is read from usage"
  ],
  [
   "Train admins and hand over to the account manager",
   "assist",
   "Stuck onboardings are flagged with their blockers; the check-in goes to a person at the customer"
  ]
 ],
 "CS-2": [
  [
   "List renewals due in the next 90 days",
   "auto",
   ""
  ],
  [
   "Check usage, open tickets and unpaid invoices for each",
   "auto",
   ""
  ],
  [
   "Decide the renewal offer and any price change",
   "person",
   "With health, flags and the price list"
  ],
  [
   "Email the customer and book a call for larger accounts",
   "assist",
   "AI writes the call brief (the renewal email templates are not used yet)"
  ],
  [
   "Hand agreed terms to finance",
   "assist",
   "Finance checks the invoice in Check renewal invoices"
  ]
 ],
 "CS-3": [
  [
   "Mark accounts red, amber or green",
   "auto",
   "Health score from usage, invoicing, tickets, NPS and payments; flagged 27 of 29 churned accounts 90 days ahead"
  ],
  [
   "Review red accounts on a call",
   "person",
   ""
  ],
  [
   "Agree a save plan for each",
   "assist",
   "AI save plan and next steps with named owners"
  ],
  [
   "Report expected churn to finance",
   "gap",
   "The forecast does not use the health score yet"
  ]
 ],
 "CS-4": [
  [
   "Pull usage and adoption numbers",
   "auto",
   ""
  ],
  [
   "Summarise support history",
   "auto",
   ""
  ],
  [
   "Build the slide deck",
   "assist",
   "AI drafts the review; no slides"
  ],
  [
   "Propose next steps and any expansion",
   "assist",
   ""
  ]
 ],
 "CS-5": [
  [
   "Notice accounts near their seat limit or asking for higher-plan features",
   "auto",
   "Seats in use and support questions about higher-plan features"
  ],
  [
   "Raise it on the next call",
   "person",
   ""
  ],
  [
   "Pass to finance for a new invoice",
   "gap",
   "Not covered"
  ]
 ],
 "SUP-1": [
  [
   "Read each new ticket",
   "auto",
   "AI reads every ticket, rules as the fallback; agreement with the agents' tags is tracked"
  ],
  [
   "Tag category and priority",
   "auto",
   "Written to Zendesk (ZENDESK_WRITE=on)"
  ],
  [
   "Check whether the customer is an Enterprise account",
   "auto",
   "1-hour or 4-hour clock in business hours; the agent is warned before it runs out"
  ],
  [
   "Assign to a generalist, the billing or the technical specialist",
   "auto",
   "Assignee set in Zendesk; out-of-hours tickets get an answer time"
  ]
 ],
 "SUP-2": [
  [
   "Find the relevant help article or past ticket",
   "auto",
   "Current articles only"
  ],
  [
   "Check the customer's account",
   "assist",
   "Plan, invoices and usage beside the ticket"
  ],
  [
   "Write the reply",
   "assist",
   "AI drafts from current articles; how-to answers the SLA policy allows go by themselves once switched on; money, data loss and Enterprise never"
  ],
  [
   "Follow up until solved",
   "person",
   ""
  ]
 ],
 "SUP-3": [
  [
   "Notice an article is wrong",
   "auto",
   "Articles older than the billing rewrite, or describing the old behaviour, or drawing unhappy tickets"
  ],
  [
   "Rewrite it",
   "assist",
   "AI rewrite, listing what it does not know"
  ],
  [
   "Ask product to check it",
   "person",
   ""
  ]
 ],
 "SUP-4": [
  [
   "Recognise that a ticket describes a defect",
   "auto",
   ""
  ],
  [
   "Search for similar tickets",
   "auto",
   "Clusters across agents and wording"
  ],
  [
   "Raise or update a Jira issue",
   "gap",
   "Jira is not connected"
  ],
  [
   "Tell engineering in Slack when several customers are affected",
   "assist",
   "Spikes are flagged; AI drafts the incident note (no Slack post)"
  ],
  [
   "Update affected customers when it is fixed",
   "gap",
   "Not covered"
  ]
 ],
 "SUP-5": [
  [
   "Read low ratings and detractor scores",
   "auto",
   ""
  ],
  [
   "Reply to the customer",
   "assist",
   "AI reply; a person sends it"
  ],
  [
   "Tell the account manager",
   "auto",
   "Within minutes, by Slack or email"
  ],
  [
   "Report CSAT to the COO",
   "auto",
   "In the KPI pack and the weekly digest"
  ]
 ],
 "OPS-1": [
  [
   "Ask each function head for their numbers",
   "auto",
   "From the systems"
  ],
  [
   "Paste them into one document",
   "auto",
   "This week vs last week, this month vs last month"
  ],
  [
   "Add a short comment on what changed",
   "assist",
   "AI writes it from the drivers only"
  ],
  [
   "Send on Monday morning",
   "auto",
   "By itself at 07:30 to the head of each team and the CEO (and a Slack channel), or approved on Today first"
  ]
 ],
 "OPS-2": [
  [
   "Find records that disagree on name, contact or plan",
   "auto",
   ""
  ],
  [
   "Decide which system is right",
   "auto",
   "Rules of record: the customer list's name; HubSpot's billing contact; bank names become aliases; a person confirms each fix"
  ],
  [
   "Fix the others by hand",
   "assist",
   "Written to Zendesk, HubSpot, QuickBooks and Stripe on confirmation (write switches); duplicates become a merge task"
  ]
 ],
 "OPS-3": [
  [
   "Open HubSpot for the contract and owner",
   "auto",
   ""
  ],
  [
   "Open Zendesk for recent tickets",
   "auto",
   ""
  ],
  [
   "Open QuickBooks for unpaid invoices",
   "auto",
   ""
  ],
  [
   "Open the admin panel for usage",
   "auto",
   ""
  ],
  [
   "Piece it together",
   "auto",
   "One page per customer, with health and Ask AI"
  ]
 ]
};

// How each process could run end to end without a person (at most four sentences each, tests/catalog.test.ts):
// what to connect, which settings to switch to automatic, and what is still to build. Shown on Processes.
const AUTOMATE: Record<string, string> = {
  "FIN-1": "Connect QuickBooks and an email account (Gmail or SendGrid), so the aging report is read live and reminders and escalations are sent instead of written to the outbox. Set “Routine reminders” to auto, so the daily batch needs no click. Still to build: sending the AI's personal emails to the 50 largest accounts after a set delay (the collections policy now requires a person to read them first) and letting customers pick a payment plan of up to 90 days themselves. Write-offs and any threat of suspension or legal action stay with the VP Finance by policy.",
  "FIN-2": "Connect Stripe and QuickBooks and switch on QuickBooks write-back (QBO_WRITE=on): every receipt matched at the confidence setting (0.85) or above is then applied in QuickBooks each morning by itself. Lower that setting only while the test on past receipts stays right. Still to build: an email to the payer asking which invoice an unmatched payment is for, so the uncertain ones need no person either.",
  "FIN-3": "Connect QuickBooks with write-back on (QBO_WRITE=on), so approved journals post straight to the books and the P&L and balance sheet are read back. Still to build: posting the revenue-recognition, accrual and commission journals by themselves when every reconciliation ties, and sending the AI variance commentary to the CEO once the close checklist is complete. The VP Finance would then only review months where a check fails or a variance is above the thresholds.",
  "FIN-4": "Connect Stripe, QuickBooks, HubSpot and Zendesk, so every metric is read live instead of from exports. Still to build: exporting the tables, charts and AI narrative as slides or a PDF and sending them to the CEO and COO on a set day each month. A person would then only step in when a check between systems fails.",
  "FIN-5": "Connect QuickBooks, so bills arrive by themselves; card and expense charges still come as CSV exports until a card or expense feed is built. Let new requests decide themselves through Approve software requests. Still to build: cancelling tools their owners say are no longer used, and paying and filing the bills.",
  "FIN-6": "Connect Stripe and an email account, so the renewal notice can go from the app to the billing contact. Still to build: sending notices by themselves when every check passes, changing seats, plan and price in Stripe from the agreed terms (STRIPE_WRITE=on), and reissuing an invoice when the customer queries it. A person would then only see renewals where a check fails, such as seats above usage, a price off the list or a billing contact who left.",
  "FIN-7": "Every step already runs by itself. Connect Stripe, HubSpot and QuickBooks, so contracts, pipeline and collections are read live and the forecast moves with them. Still to build: sending the forecast and last month's error to the CEO on a set day each month.",
  "SAL-1": "Connect HubSpot with write-back on (HUBSPOT_WRITE=on), an email account, Slack and Twilio, so owners and status are written and account executives are told at once. Set “Students, vendors, competitors, spam, too small” to handle automatically and “After-hours demo and pricing requests” to reply at once with the booking link. Still to build: the same instant reply with the AE's booking link during business hours, and a company-data lookup to replace Clearbit for size and fit.",
  "SAL-2": "Connect Apollo (APOLLO_API_KEY), an email account and HubSpot write-back, so lists are built, emails sent and every touch logged. The follow-ups on days 3 and 8, and the stop when someone replies, already run after one approval. Still to build: approving lists and first emails by rule, for example for prospects above an ICP score, which removes the last person step.",
  "SAL-3": "The deal pack and the AI demo brief already build themselves. Still to build: a calendar connection, so the brief reaches the account executive an hour before each demo, and research on the firm and attendees from the web.",
  "SAL-4": "Seats, price, discount rules and the proposal document already build themselves. Still to build: an e-signature connection (DocuSign), so proposals at list price or within the 10% discount an AE may give go out for signature by themselves, and discount approvals recorded in the app. Only larger discounts would then wait for the Head of Sales.",
  "SAL-5": "Connect HubSpot with write-back on (HUBSPOT_WRITE=on), so reminders and the weighted forecast use live deals. Still to build: updating stages and close dates from activity (emails, meetings, call notes) instead of waiting for each rep, and recording the weighted forecast as the commit unless the Head of Sales changes it. The forecast call itself stays a person's judgement.",
  "SAL-6": "Connect HubSpot and Gong, so closed deals and call notes are read live. Still to build: a monthly run that sends the win-rate table and the AI's loss reasons to sales and marketing by itself. People still decide what to change.",
  "MKT-1": "Keep “AI writes first drafts by itself” on, and connect SerpApi (Google Trends) and the HubSpot blog (HUBSPOT_BLOG_ID, HUBSPOT_WRITE=on), so approved drafts land in HubSpot. Still to build: publishing in HubSpot and sharing by email and social without a person. Expert interviews, edits and images stay with the writer.",
  "MKT-2": "Connect HubSpot, Google Analytics and QuickBooks, so spend, sessions, leads and wins are read live. Still to build: applying the quarterly budget move in the ad platforms by itself. The plan already keeps a floor, a cap per quarter and test budgets, so finance could agree to let it run within those limits without the VP Marketing's approval.",
  "MKT-3": "Connect an email account, so follow-ups are really sent, and set “Follow-up emails” to send by themselves within 15 minutes of the import. Engaged prospects and customers already go to the SDR and the account manager at once. Still to build: fetching each webinar's attendee report from Zoom or ON24 by itself when the event ends (today someone uploads the file or enters the event id).",
  "MKT-4": "Set “Enrol parked leads by themselves” to yes (with a daily number), keep “Send nurture emails” on, and connect SendGrid with its event webhook, so opens, bounces and unsubscribes are counted. Replies already go to the SDR at once. Still to build: putting a new AI version of a sequence live without marketing's approval.",
  "MKT-5": "Connect G2, so new reviews of each competitor arrive by themselves; competitor news is already collected every few hours. Still to build: reading competitor pricing pages, publishing the AI's rewritten card without approval, and posting a summary for sales in Slack.",
  "MKT-6": "Connect LinkedIn, Facebook and X (tokens in platform/.env), so approved posts publish at their scheduled time and engagement is collected by itself. Still to build: approving posts by rule, for example posts made from a published blog post, so nobody has to approve each one.",
  "MKT-7": "Collecting, sorting and explaining the news already runs by itself every few hours. Still to build: adding the AI's battlecard line to the card and posting the story to a sales Slack channel without a person, for stories above the relevance setting.",
  "CS-1": "Connect an email account, so the data request and the questions to the customer can go from the app. Still to build: sending the day-one data request by itself, and an import and set-up API in Ledgerline's admin panel, so approved files are loaded and retainers, milestones and approval rules configured without a person. The kick-off call and admin training stay human, or become a recorded course.",
  "CS-2": "Listing renewals and checking usage, tickets and unpaid invoices already run by themselves. Still to build: sending the renewal email from the company templates to healthy accounts renewing at list price, and passing the agreed terms to Check renewal invoices by itself. Price changes and accounts at risk stay with the account manager.",
  "CS-3": "The health score, and the alert to the account manager when an account turns red, already run by themselves every hour; the revenue forecast already uses the health band. Still to build: turning the AI save plan into tasks for its named owners and sending the note to the customer by itself. The call with a red account stays human.",
  "CS-4": "Usage, adoption and support history already gather themselves. Still to build: turning the AI review into slides and sending it to each account on a schedule, so smaller accounts get one too. Presenting it stays with the account manager.",
  "CS-5": "Spotting accounts at their seat limit and telling the account manager already run by themselves every hour. Still to build: an upgrade offer sent by itself, and the new invoice raised in Stripe (STRIPE_WRITE=on) when the customer accepts. Larger or custom deals stay with the account manager.",
  "SUP-1": "Connect Zendesk with write-back on (ZENDESK_WRITE=on), and keep AI reading of ticket text on, which needs legal's data processing agreement (AI_TICKETS). Set “Out-of-hours acknowledgement” to send automatically. Routing, tags and SLA warnings then need nobody; sensitive tickets still go to a lead by rule.",
  "SUP-2": "Set “Answers” to send policy-allowed how-to answers automatically, with a minimum AI confidence you trust. Answers about money, data loss or Enterprise accounts never go by themselves, by policy. Still to build: following up by itself and closing the ticket when the customer confirms the answer worked.",
  "SUP-3": "Connect Zendesk Guide (ZENDESK_GUIDE_SECTION_ID), so AI rewrites arrive there as drafts. Still to build: asking product to check each rewrite in Slack or Jira, and publishing it by itself once they confirm. Spotting stale articles already runs on its own.",
  "SUP-4": "Grouping similar tickets and flagging spikes already run by themselves. Still to build: Jira and Slack connections, so a spike opens or updates the Jira issue and posts the AI incident note to engineering, and a message to every affected customer when the issue is fixed. Declaring an incident stays with a person.",
  "SUP-5": "Telling the account manager and reporting CSAT already run by themselves. Connect Zendesk or an email account, so replies go from the app. Still to build: sending the AI reply by itself for low scores without a sensitive topic, so only those reach a person.",
  "OPS-1": "It is already set to send by itself on Monday morning: connect an email account (and Slack for a channel) so it is really sent rather than written to the outbox. Connect the live systems too, so the numbers are this week's rather than the last export.",
  "OPS-2": "Switch on write-back for HubSpot, Zendesk, QuickBooks and Stripe (HUBSPOT_WRITE, ZENDESK_WRITE, QBO_WRITE and STRIPE_WRITE=on). Still to build: applying fixes that follow the rules of record without confirmation, so only merges of duplicate records wait for a person.",
  "OPS-3": "The page already builds itself. Connect HubSpot, Zendesk, QuickBooks and a product usage feed (PRODUCT_USAGE_URL), so it shows today's numbers instead of the last exports.",
  "REQ-1": "Every request is checked by itself. To approve more without finance, raise “Auto-approve up to” and set “When a similar paid tool exists” to decline automatically (settings of Approve software requests). Still to build: checking the stated cost against the vendor's real price, and buying the subscription once approved; sensitive tools still need a security review.",
  "REQ-2": "Keep “Apply decisions automatically” on, raise “Auto-approve up to” to what finance accepts per request, and set similar tools to decline automatically. What still reaches finance: requests above the limit, without a cost, or for sensitive tools that need a security review. Still to build: a monthly total for automatic approvals per team, and checking the stated cost against the vendor's price.",
  "PPL-1": "Connect Gusto, so starters and leavers are known as soon as HR records them, and an email account for the email to the manager and the admins. Still to build: starting each plan by itself from the HR record and sending its email, and adding or removing seats through each tool's admin API (Zendesk and HubSpot already can, with write-back on). Which tools a person gets would then come from their role alone.",
  "PPL-2": "Seats in Zendesk and HubSpot are already read every 6 hours, and approved changes are made there with write-back on (ZENDESK_WRITE, HUBSPOT_WRITE). Still to build: connections to the other tools' admin APIs, and removing the seats of people who left by itself.",
  "AI-1": "It answers on demand and needs no person to run it. Still to build: sending each person's morning brief by email or Slack at the start of their day.",
};

for (const [id, st] of Object.entries(STEPS)) if (CATALOG[id]) CATALOG[id].steps = st;
for (const [id, text] of Object.entries(AUTOMATE)) if (CATALOG[id]) CATALOG[id].automate = text;
