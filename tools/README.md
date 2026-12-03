# Tools

API-only services, one per department, built from one code base and one
image. The mothership renders every screen from each tool's manifest; tools
have no UI, no users and no provider keys (see `../TOOL_CONTRACT.md`).

| Tool | Port | Team | Processes |
|---|---|---|---|
| `finance` | 4210 | finance | FIN-1 collections · FIN-2 cash matching · FIN-3 month-end close · FIN-4 board KPI pack · FIN-5 software spend · FIN-6 renewal invoicing · FIN-7 forecast |
| `sales` | 4220 | sales | SAL-1 inbound leads · SAL-2 outbound · SAL-3 demo prep · SAL-4 quotes and discounts · SAL-5 pipeline review · SAL-6 win/loss |
| `marketing` | 4230 | marketing | MKT-1 content topics · MKT-2 channel ROI · MKT-3 event follow-up · MKT-4 nurture · MKT-5 competitors |
| `customer-success` | 4240 | customer_success | CS-1 onboarding · CS-2 renewal prep · CS-3 health and churn risk (backtested) · CS-4 business reviews · CS-5 expansion |
| `support` | 4250 | support | SUP-1 triage and routing · SUP-2 answer drafts · SUP-3 help-centre upkeep · SUP-4 incidents (with replay) · SUP-5 unhappy customers |
| `operations` | 4260 | operations | OPS-1 metrics digest · OPS-2 record clean-up · OPS-3 customer 360 |
| `software-requests` | 4270 | finance, **open to all teams** | Request software · Review (finance leads) |
| `assistant` | 4280 | operations, **open to all teams** | Customer list and profile header (OPS-3) · morning briefing · ask the numbers · ask about a customer |
| `template/` | 4300 | — | Starter for a new tool |

Every process follows the same pattern: **rules and statistics do the bulk
work for free, the LLM reads and drafts only what they have narrowed down,
and a person approves.** Decisions (approve / reject / hold) are stored per
item, so they double as labels to measure the rules and the AI.

Each department has two kinds of files:

* **engines** (`fin1-collections.ts`, `server.ts`…): rules, statistics and AI
  endpoints per process;
* **`views.ts`**: how the engines' output shows up for people as work items
  (Today, Boards, the customer page), insights and customer panels. The rules
  are in `../TOOL_CONTRACT.md`, section 8.

## Layout

```
lib/
  platform.ts     contract v2: JWT check, /manifest, /platform/sync, cfg(), llm(), callTool()
  tool.ts         createTool(): manifest, pages, settings, decisions, /data/sources, /data/reload
  llm.ts          aiJson(): LiteLLM proxy or Anthropic directly, schema in the prompt, validation, cache, log, rules fallback
  health.ts       account health score (CS-3), shared
  views/          the view contract (contract.ts), its runtime (work.ts), fact checks, formatting
  store.ts        decisions + records in Postgres (memory if no DATABASE_URL)
  data/
    schema.ts     canonical datasets and column aliases (edit here when real files differ)
    files.ts      CSV/markdown readers for data/room/
    connectors.ts HubSpot, Zendesk, QuickBooks Online, Stripe, product usage APIs
    hub.ts        data(): every dataset, live API first, then files; asOf = latest date in the data
    inspect.ts    npm run inspect: day-one schema and linking report
    crosswalk.ts  links foreign customer ids from live systems to the customer list
  resolver.ts     one customer id from an email, a domain or a name as typed in any system
  context.ts      links() across systems; customerContext(id) = the 360 used by many processes
  clock.ts        business hours (US Central), SLA maths
  text.ts         TF-IDF, clustering, BM25 search, name similarity
  saas.ts         what common SaaS products are for (overlaps, software requests)
<department>/server.ts   one file per department (finance is split per process)
```

## Data

* The real data room lives in `../data/room/` (any folder depth is fine; names
  are matched loosely). There is no practice data: a dataset with no room file
  and no live system is reported as missing. Press **Reload data** on
  *Set-up → Data & connections* (or restart) and run `npm run inspect` to see what mapped.
* If a real file has other column names, add them as aliases in
  `lib/data/schema.ts`. Nothing else changes.
* Live APIs: set `HUBSPOT_TOKEN`, `ZENDESK_*`, `QBO_*`, `STRIPE_API_KEY`,
  `PRODUCT_USAGE_URL` in `../.env`. A connector that is set wins over files;
  if it fails, files are used and the error shows on *Data & connections*.
* `AS_OF=2026-10-31` pins "today" for every calculation (defaults to the
  latest date found in the data).

## Software requests

Anyone signed in can ask for a tool (name, website, seats, cost, reason).
The request is checked straight away:

1. **Already paid?** Same product by name, alias or web domain in Finance's
   software list (fetched through the mothership; Finance exports only
   `/software/catalogue`). → declined, with the owner to ask for a seat.
2. **Asked before and approved?** → approved, join that subscription.
3. **Same job as something we pay for?** (Miro vs Mural/FigJam, Mailchimp vs
   HubSpot's email marketing) → pending for finance, or declined, per setting.
4. **Guardrails**: above the auto-approve cost limit, sensitive categories
   (password managers, AI assistants, CRM, payments, file sharing) or unknown
   product → pending.
5. Otherwise approved. The AI classifies unknown products and finds similar
   paid tools; the rules above bound what it may decide (it can never decline
   on its own when no duplicate was found).

Finance leads and admins see every request with the evidence and can
approve, decline or reopen; members see their own and can add a
justification. Settings: auto-decide on/off, cost limit, policy for similar tools.

## Run

```bash
npm install
npm run dev                  # all tools from source, data from ../data, auth off
npm run dev -- finance sales # only some
npm run typecheck && npm run build && npm start   # what the image runs
npm run inspect              # data report
npm test                     # 259 tests
npm run test:live            # every AI action against the real model, report in ../reports/
```

With auth off a dev admin is assumed. Through the mothership, register the
URLs (or set `TOOL_URL_*`) and everything gets a signed identity.

## Add a tool

Copy `template/`, add the folder to `tsconfig.json` and to `TOOLS` in
`dev.mjs`, and add `docker-compose.<name>.yml` (copy an existing one, change
the name, port and `TOOL_URL_*`). `../scripts/up.sh --build` starts it and the
mothership discovers it. No mothership change is needed.
