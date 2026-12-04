# Ledgerline AI Operations platform

One **mothership** that people work in, and **tools** (engines) that are
API-only services for the business processes.

People don't open one screen per process. Every process feeds five shared views:

| View | What it is |
|---|---|
| **Today** | One inbox of everything waiting for you, from every process you can see: evidence, the draft, AI help, decisions. Keyboard driven, bulk decisions, *Brief me* (AI picks what to do first). Open it for one process with `index.html?process=FIN-1`. |
| **Processes** | Every process in plain words, grouped by team: the problem today, what the tool does, what AI does, what you decide, how much is waiting, one button into the work. Team settings open from here. |
| **Boards** | Kanban per process family: Collections, Cash matching, Pipeline, Renewals, Inbound leads, Support desk. Columns come from the evidence. |
| **Customers** | Every account with health, money and support flags; one page per customer with the health score explained (points, 6-month history, what changed each month), next steps with named owners, every team's panels (shown even when `ENABLED_PROCESSES` narrows the rest), its open work, and *Ask about this customer*. |
| **Insights** | Every process's numbers by topic, AI narratives, *Ask the numbers*, and how well each tool performs on history. |
| **Knowledge** | Help articles to fix or write, battlecards, content gaps. |
| **Social posts** | Marketing: write a post for LinkedIn, Facebook and X with AI from a blog post, content gap, competitor news or your own words; approve on Today; published through the channel APIs (or posted by hand); engagement collected every few hours and shown on Insights. |
| **AI skills** | Leads and admins: each team writes its own AI instructions in plain words: a button on chosen kinds of work items (draft or notes), or house rules for all of the team's AI. Try it on a real item before saving; every save is a version. The platform's rules always win. |
| **Data & connections** | Leads and admins: where every dataset comes from (live system or data room file), live system and AI status, *Reload data*, *Test connections & AI*. |

How it fits together and how to add a process: *Add a process or a tool* below and `TOOL_CONTRACT.md`.
Every process of the brief, its steps and what actually ran for each step: the Processes page, or
`cd tools && npm run coverage`, which writes `reports/COVERAGE.md`.

```
browser ──► mothership :3000 ──(signed JWT, policies, audit)──► tools (API only, one image)
              │  UI (Gentelella v4)                                finance :4210  sales :4220
              │  auth · users · teams · roles                      marketing :4230  customer-success :4240
              │  tool registry · settings push                     support :4250  operations :4260
              │  tool-to-tool relay (exports only)                 software-requests :4270 (all teams)
              │  LLM keys · models · budgets · costs                    │
              └──────────────► LiteLLM proxy :4000 ◄────────────────────┘ (scoped key per tool)
                                   │
                               Postgres :5433
```

| Part | What it does |
|---|---|
| `mothership/` | Gentelella v4 front end (vanilla JS + Vite) and a Hono API. Sign-in, users, teams and budgets, tool registry, gateway, settings push, LLM key and model management, costs, audit log, system health. Renders every tool from its manifest. |
| `llm-proxy/` | LiteLLM (one OpenAI-compatible endpoint, spend per key, tag, team) and `mock-llm` for running without provider keys. |
| `tools/` | One TypeScript package, one image, one service per department: Finance (FIN-1…7), Sales (SAL-1…6), Marketing (MKT-1…7: adds social posts and competitor news), Customer Success (CS-1…5), Support (SUP-1…5), Operations (OPS-1…3), Software Requests, and the Assistant (customer list, briefing, questions; open to everyone). Engines in `<dept>/*.ts`, how they appear to people in `<dept>/views.ts`, shared code in `tools/lib/`. See `tools/README.md`. |
| `tools/template/` | Starter for the next tool. |
| `data/` | `room/` holds the real data room exports (git-ignored). Live systems take over dataset by dataset when their credentials are set. |
| `TOOL_CONTRACT.md` | The rules a tool follows: endpoints, identity, manifest, settings, LLM access. |

## Collections first (the demo)

`.env` has `ENABLED_PROCESSES=FIN-1,FIN-2`: the app shows collections and cash matching only (plus the
customer page). Empty it to see every process.

Every morning (`DAILY_RUN_AT=07:00`, US Central) or on **Run now**, the finance tool:

1. posts the receipts the matcher is sure of (0.85+; 100% right on 1,478 past receipts) to the QuickBooks apply-payment list;
2. reads every ticket of customers who owe money, open or closed (a dispute marked "solved" while the invoice is unpaid still counts; a closed legal, regulator or chargeback ticket always does). Rules only: AI reads ticket text only with `AI_TICKETS=on`, which waits for legal's data processing agreement;
3. puts every unpaid invoice at the collections-policy step: courtesy note 5 days before due, 7, 21, 45 days, escalate at 90;
4. takes out what must not be chased: cash that may already pay it, invoices the customer disputes, customers with an escalation;
5. tells each account manager which reminders will go to their accounts, then puts them in **one batch** (one click on Today, or `fin1_batch_mode = auto`). Approved reminders go out only after the cut-off (`fin1_heads_up_cutoff`, 12:00), minus any invoice a person holds before then;
6. leaves only the exceptions for a person: the 50 largest accounts, final reminders, 90+ days, write-offs due, no billing contact.

Nothing threatens suspension or legal action without the VP Finance (blocked at approval). Everything "sent" is a file in
`data/outbox/<day>/` (`.eml` per email, `quickbooks-apply-payments.csv`, `summary.json`) until Gmail and QuickBooks are
connected. Log in as **Priya Nair** (`ar@company.local` / `finance123`), who does this job every day.

`cd tools && npm run evidence` writes `reports/EVIDENCE.md`: what it does on the 31 Oct data, before and after, and where it is still wrong.

## Run it

Needs Docker with Compose v2.

```bash
./scripts/up.sh --build     # postgres, litellm, mock-llm, mothership, every tools/docker-compose.*.yml
./scripts/status.sh         # containers + health of every service
./scripts/logs.sh mothership
./scripts/down.sh           # stop (add --purge to wipe the database)
./scripts/check.sh          # no Docker: clean install, typecheck, test and build every package
```

Open **http://localhost:3000** (lands on Today). Demo accounts (also one click on the login page):

| Email | Password | Who | Role |
|---|---|---|---|
| `admin@company.local` | `admin123` | Maya Lindqvist, COO | admin |
| `ar@company.local` | `finance123` | Priya Nair, AR Specialist | finance member (does collections every day) |
| `finance.lead@company.local` | `finance123` | Dana Ruiz, VP Finance | finance lead |
| `support.lead@company.local` | `support123` | Sam Whitfield | support lead |
| `support.agent@company.local` | `support123` | Harriet Hume | support member |
| `sales.lead@company.local` | `sales123` | Renata Kowalczyk | sales lead |
| `marketing.lead@company.local` | `marketing123` | Tom Okafor | marketing lead |

Accounts are seeded only into an empty database; change them under
Administration → Users.

## What the mothership manages

- **People**: users, teams, roles (admin / lead / member), deactivation (signs the
  person out immediately and blocks their LLM keys), password resets.
- **Tools**: discovered from `TOOL_URL_*` or registered by URL in the UI; enable or
  disable, owning team, sharing with other teams, allowed roles, per-endpoint
  role policies, manifest reload.
- **Settings**: each tool declares its settings; leads and admins edit them in
  the tool's Settings tab; the mothership stores them and pushes them to the tool.
- **LLM**: one scoped virtual key per tool, issued and rotated automatically;
  keys for people or scripts; model aliases (add, test, remove); monthly
  budgets per team with alerts at 80%.
- **Visibility**: spend by team, process, tool, user and model; audit log of every
  sign-in, admin change and tool write; health of the database, proxy and tools.

## Real providers and real data

1. AI: put `ANTHROPIC_API_KEY` and/or `GEMINI_API_KEY` in `.env` and restart.
   Claude is tried first, then Gemini, then the rules (`AI_PROVIDER` changes the
   order). Check on *Data & connections → Test connections & AI*.
2. Placeholder data: when a system has no key, its files in `platform/data/room` are read as they are (or
   set `DATA_ROOM_DIR`); press **Reload data** on *Data & connections*, and fix anything listed there
   (unread files, missing columns) in `tools/lib/data/schema.ts`; `cd tools && npm run inspect` lists
   every file and the columns it mapped.
3. Live systems: `HUBSPOT_TOKEN`, `ZENDESK_*`, `QBO_*`, `STRIPE_API_KEY`, `GUSTO_*`,
   Google (`GA4_PROPERTY_ID`, `GOOGLE_DRIVE_FOLDER_ID` + credentials), `NOTION_*`, `G2_*`,
   `PRODUCT_USAGE_URL` in `.env`: together they replace every file of the data room
   (summary files are rebuilt from the live rows); social channels `LINKEDIN_*`, `FACEBOOK_*`,
   `X_*` (posting); competitor news needs no key (`NEWS_FEEDS=off` stops it). A configured system wins over files; if it
   fails, the files are used and the page says why. `cd tools && npm run
   connections` checks them from a terminal.

## One data store, read by every tool

With Postgres (`DATABASE_URL`, set by Docker) one tool at a time syncs every dataset into Postgres and all eight
read it from there (`tools/lib/data/warehouse.ts`). Zendesk tickets, Stripe charges and deal notes (HubSpot, Gong) are pulled
incrementally from the last sync (minus `DATA_SYNC_OVERLAP_HOURS`, default 2); a full pull every
`DATA_FULL_SYNC_HOURS` (default 24) also catches deletions; files are re-read only when they change. **Reload data**
forces a full sync. `DATA_STORE=off` goes back to every tool loading the data itself. `GET /data/store` on any tool
shows the version and the state of each dataset.

## Rules, owners and urgency come from the company, not the code

- **Owners** are read from HR (Gusto, else `people/employees.csv`) by job title: the catalog names roles
  (`{AR Specialist}`), and each item goes to one person who holds the role. Leads reassign single items on Today
  (Reassign); the `process_owners` setting overrides a whole process (`FIN-1: Priya Nair`).
- **Rules** are read from the policy documents (`docs/` in the data room, or Drive and Notion when connected): the
  segment cut-off and who gets each segment (`sales_playbook.md`), the ideal firm size (`icp.md`), the discount an
  AE may give and who approves more (`pricing_and_packaging.md`), the SLA hours and the CSAT floor
  (`sla_policy.md`). Each has a setting (`rule_*`) that wins over the document; empty means "read the document".
- **Urgent** means act within the hour, by rule only: an SLA due within `urgent_sla_minutes` (60), a sensitive
  ticket, or at least `urgent_amount_usd` (25,000) of money at risk (an invoice still being chased, a renewal not
  yet safe) late or due within a week. On the data room that is 6 of 830 open items (0.7%).
- **Coverage** on the Processes page is measured from what ran in the last `coverage_days` (30): decisions, sends,
  write-backs, scheduled jobs, AI answers and where each dataset came from. `npm run coverage` writes the same to
  `reports/COVERAGE.md`, next to what each step was built to do.

## Automatic jobs

- **Monday digest** (OPS-1): at `ops1_at` on Mondays, with a catch-up check every 30 minutes if a restart missed it.
- **Red health and expansion alerts** (CS-3, CS-5): checked every hour; each account manager hears once per red
  month or renewal term (`cs3_red_alerts`, `cs5_expansion_alerts`).
- **First drafts of blog posts** (MKT-1): `mkt1_drafts_per_week` (2) of the most-asked topics without a post are
  drafted by AI and land on Today for the writer to edit; approving sends them to HubSpot as drafts. They wait
  when no AI model is set up (`mkt1_auto_drafts=off` stops them).

`JOBS=off` switches every scheduled job off (tests do this by themselves).

## Automation: sending and writing back

Emails, Slack messages, texts and changes to HubSpot, Zendesk, QuickBooks and Stripe all go through
`tools/lib/actions`. Until their keys are set they are files in `data/outbox/<day>/` and lines in each tool's action
log, so nothing reaches a customer by accident. Each process then has a setting: a person approves each one, or it
goes by itself, set on its tool's Settings tab. To try it safely, set `MAIL_REDIRECT_TO`, `SLACK_REDIRECT_CHANNEL`
and `SMS_REDIRECT_TO`: every message then goes to you instead.

## Tests

```bash
cd tools && npm test          # 259 tests: rules from the policy documents and owners from HR, urgent by rule, coverage measured from what ran, automatic alerts and drafts, the shared data store, sending and write-back (dry run), automation per team (support, sales, finance, marketing, onboarding imports, digest and record fixes), engines, the logic of every team on the real data room, connectors for every data room file, social posts and competitor news, team skills, view contract of every tool (pictures included: only types the screens draw, no NaN), visual helpers, AI layer (Claude, Gemini, fallbacks), decisions, connectors and fallback, data room rehearsal
cd mothership && npm test     # 59 tests: merging, scopes, Today's folders, counts and paging, renderers (stat cards, send line, owners), every visual block, the reader's order and folds, board headers, ranked lists, one datetime format, plain wording, manifests, accounts from HR
cd tools && npm run lint      # ESLint (0 errors expected); npm run format uses the template's Prettier settings
cd mothership && npm run lint # the template's ESLint rules on the front end
cd tools && npm run test:live # every AI action against the real model; add -- --provider gemini for Gemini only
cd tools && npm run connections # which live systems answer, every data room file and where it came from, the summary checks
cd tools && npm run coverage    # writes reports/COVERAGE.md: what ran for each step of the brief
```

## Develop without Docker

```bash
cd mothership && npm install
DATABASE_URL=postgresql://platform:platform@localhost:5433/platform \
LITELLM_MASTER_KEY=sk-change-me npm run dev      # API :3000 + Vite :9173 (proxies /api)
```

Tools: `cd tools && npm install && npm run dev` starts all eight from source
(data from `../data`, settings and `ANTHROPIC_API_KEY` from `../.env`); register
their URLs under Administration → Tool registry or start the mothership with
`TOOL_URL_FINANCE=http://localhost:4210` … `TOOL_URL_ASSISTANT=http://localhost:4280`.

## Add a process or a tool

A process is an engine endpoint plus a `WorkDef` in its department's
`views.ts`; it then appears on Today, its board, the customer page and
Insights with no UI code. Its `map()` can add a `visual` (a path, a meter,
parts, a side-by-side, a timeline…: `TOOL_CONTRACT.md`, Visuals) drawn at the
top of the reader with the template's components. A tool is a copy of `tools/template/` (steps in `tools/README.md`,
rules in `TOOL_CONTRACT.md`).

## Builds

Both packages (`mothership/`, `tools/`) build the same way: `npm run build`
compiles to `dist/`, `npm start` runs it with plain Node, `npm run dev` runs
from source.
Dockerfiles are two-stage (build, then a runtime image with production
dependencies only, running as the `node` user).
