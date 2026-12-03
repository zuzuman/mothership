# Tool contract v2

The **mothership** owns everything a person touches: sign-in, users, teams,
roles, the UI, settings, LLM keys, models, budgets, costs and the audit log.
A **tool** is an API-only service that does one business process well. It has
no UI, no user table, no provider keys and no settings store.

Copy `tools/template`; `tools/lib/platform.ts` and `tools/lib/tool.ts` implement everything below.

## 1. Endpoints every tool exposes

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /health` | none | `200` with `{ ok: true, platform: platformHealth() }`. Polled every `TOOL_POLL_MS`. |
| `GET /manifest` | none | The manifest (section 4). Re-read on every poll, so new screens appear without restarting the mothership. |
| `PUT /platform/sync` | platform JWT | Receives `{ config, config_version, llm: { api_key, proxy_url, default_model } }`. |
| your routes | user JWT | Whatever the process needs. JSON in, JSON out. |

## 2. Identity

Browsers never call a tool. They call `/api/tools/<id>/api/<path>` on the
mothership; the gateway checks access, then forwards with
`Authorization: Bearer <JWT>` signed with `TOOL_JWT_SECRET`, `aud = <tool id>`,
expiry 5 minutes:

```json
{ "sub": "dana@company.local", "name": "Dana Ruiz", "team": "finance", "role": "lead", "allowedTools": ["finance", "software-requests"] }
```

`platform.ts` verifies it and exposes it as `c.get("user")`. Use `sub` for
`reviewed_by`, `approved_by` and LLM `user:` tags. `/platform/*` paths accept
only `role: "platform"` tokens and are never reachable through the gateway.

## 3. Access control (enforced by the mothership)

1. Admins can open every tool.
2. Others need: tool enabled, their role in `allowedRoles`, and their team is
   the tool's team, **or** a team the admin shared it with, **or** the
   manifest says `"openToAllTeams": true` (e.g. Software Requests).
3. `policies` in the manifest limit endpoints by role (first match wins;
   `*` = one path segment, a trailing `*` = the rest). Example:
   `{ "method": "POST", "path": "/triage", "roles": ["admin", "lead"] }`.
4. Every non-GET call is written to the audit log with the caller and status.

Tools may add their own business checks, but they never need to look up users.

## 4. Manifest

```jsonc
{
  "id": "support",                   // lowercase, unique
  "name": "Support",
  "description": "What it does, for whom, and what stays with a person.",
  "version": "2.0.0",
  "processId": "SUP-1",
  "team": "support",                 // owning team
  "allowedRoles": ["admin", "lead", "member"],
  "icon": "support",                 // support | finance | sales | tool | ...
  "owner": "Sam Whitfield",
  "llm": { "enabled": true, "defaultModel": "local-mock", "budgetUsd": 50 },
  "openToAllTeams": false,           // true: every signed-in user may open it
  "exports": ["/software/catalogue"], // paths other tools may call through the mothership (section 6)
  "policies": [ { "method": "POST", "path": "/triage", "roles": ["admin", "lead"] } ],
  "summary": { "source": "/stats", "items": [ { "key": "pending", "label": "To review" } ] },
  "config":  { "roles": ["admin", "lead"], "fields": [ /* Field */ ] },
  "ui":      { "pages": [ { "id": "queue", "title": "Review queue", "roles": ["admin", "lead"], "teams": ["finance"], "sections": [ /* Section */ ] } ] }
}
```

### Sections (`ui.pages[].sections[]`)

All `source`/`path` values are tool-relative (`/results`), called through the
gateway. `path` (dotted, e.g. `kpis` or `data.items`) picks a part of the response.

| type | Keys | Renders |
|---|---|---|
| `kpis` | `source, path?, items[{key,label,format?,tone?,hint?}]` | KPI tiles |
| `table` | `title, source, path?, params?, columns[], filters?[], actions?[], rowActions?[], detail?, search?, pageSize?, inlineActions?` | Searchable, paged table; row click opens detail |
| `chart` | `title, source, path, chart: line\|bar\|stacked\|pie, x, series[{key,label}], format?` | ECharts |
| `action` | an Action plus `title, description, resultPath?, result?` | Inline form/button; shows the response in place |
| `text` / `json` | `source, path?` | Readable rendering / raw JSON |
| `downloads` | `links[{label,path}]` | File download buttons |
| `row` | `sections[]` | Side-by-side sections |

**Column**: `{ key, label, format?, badge?: {value: tone, "*": tone}, labels?: {value: text}, truncate? }`.
Formats: `number integer decimal decimal1 multiple currency currency4 percent pct date datetime relative bool code list json`.
Pages, sections and actions may carry `roles` and `teams`; others do not see
them (admins see everything). It only hides; the tool and `policies` enforce.
A table may set `empty` (text when there are no rows).
Tones: `green red yellow blue purple primary`.

**Action**: `{ label, method, path, body?, fields?[], fieldsIn?: body|query, params?, confirm?, variant?: primary|danger, roles?[], when?: {field, in?[], notIn?[], truthy?, falsy?}, successMessage?, result?: toast|text|json, refresh?: all }`.
`{field}` placeholders in `path`, `body`, `confirm` and `successMessage` are
filled from the row (or, for `successMessage`, from the response).
`roles` only hides the button; the matching `policies` entry enforces it.

**Field**: `{ key, label, type: text|email|password|textarea|number|select|multiselect|boolean|date, options?, default?, required?, help?, min?, max?, step?, from? }`.
`from` pre-fills from the row.

**Detail**: `{ title?, source?, blocks: [{ title?, path, fields?[], format?: text|json }] }`.

### Settings (`config`)

Fields use the same Field shape; add `"secret": true` to mask a value.
Admins and the roles in `config.roles` (owning team only) edit them on the
tool's **Settings** tab. The mothership stores them, bumps `config_version`,
and pushes them to `PUT /platform/sync`. If a tool restarts and reports an
older `config_version` in `/health`, the mothership pushes again. Read values
with `cfg("key")`.

## 5. LLM access

If `llm.enabled`, the mothership issues the tool its own LiteLLM virtual key
(alias `tool:<id>`, budget = `llm.budgetUsd` or the team budget) and pushes it
through `/platform/sync`. Use `llm().url`, `llm().key`, `llm().model`, and tag
every call so spend is attributed:

```json
"metadata": { "tags": ["tool:<id>", "team:<caller team>", "process:<processId>", "user:<caller sub>"] }
```

Admins rotate the key from the tool registry. `LLM_API_KEY` in the
environment is only a fallback for running a tool on its own.

## 6. Platform services

A tool can read platform data by signing a service JWT (`sub: "tool:<id>"`,
`role: "service"`) and calling `PLATFORM_URL`. `platformGet()` does this.
Available now: `GET /api/platform/ai-spend`.

**Tool to tool.** A tool never calls another tool directly. `callTool(target, path)`
calls `/api/platform/tools/<target><path>` on the mothership with its service
JWT; the mothership checks that the caller is registered and enabled, that
`path` matches one of the target's `exports`, re-signs a token for the target
(`role: "service"`, `sub: "tool:<caller>"`, `aud: <target>`), forwards, and
audits writes. The target accepts service tokens on exported paths only.
Example: Software Requests reads Finance's `/software/catalogue` and nothing
else of Finance's data.

## 7. Human in the loop

Tools produce drafts and recommendations. Anything that leaves the company
(an email, a refund, a status change in another system) needs a person's
explicit action in the UI, and that action is audited, unless the process's own
setting says it may go by itself (`auto`), which an admin or lead switches on per
tool. Defaults: `approve` for anything a customer or prospect receives; internal
alerts (an account manager told about a low score, the Monday digest) may default
to `auto`.

- **Sending and writing back** goes through `tools/lib/actions` only (`sendMail`,
  `notify` for Slack/email/text, `hubspotWrite`, `zendeskWrite`, `qboWrite`,
  `stripeWrite`). Each call is logged (`GET /actions/log`); without keys or with
  the system's write switch off it writes a file to the outbox instead.
- **Work items** send their approved draft by email by default (to `draft.to`,
  from `from(row)`); `deliver(row, draft)` replaces that with the process's own
  channel (a HubSpot draft, a Zendesk reply, an approved sequence); `onDecide`
  tells the engine. `tokens` marks merge fields (`{{first_name}}`) that are filled
  per recipient, so they are not taken for leftover placeholders.
- **Jobs**: `every(name, process, minutes, fn)` and `at(name, process, { at, days }, fn)`
  in `lib/schedule.ts`; listed on `GET /jobs`, run now with `POST /jobs/:name/run`,
  all off with `JOBS=off` and in tests.
- **Public paths**: a tool lists them in the manifest (`public: ["/public/r/*"]`);
  the mothership relays `/api/public/<tool>/<path>` without a session (rate-limited,
  redirects passed to the visitor). The tool checks its own signed link or token.

## 8. Views (work items, insights, panels)

A tool that feeds the shared views says so in its manifest:
`"views": { "work": true, "insights": true, "panels": true, "kinds": [KindMeta…] }`
and serves:

| Endpoint | Returns |
|---|---|
| `GET /views/kinds` | `KindMeta[]`: label, team, icon, board lanes, knowledge flag |
| `GET /work/items?kind&customer&lane&open&q` | `WorkItem[]`, decisions merged, sorted by urgency |
| `GET /work/items/:id` | one `WorkItem` |
| `POST /work/items/:id/ai/:aiId` | `{ draft?, blocks[], checks[], by, ai }` (every item has `explain`) |
| `POST /work/items/:id/decide` | `{ action, note?, draft?, override? }` → 200, 400 (note needed), 403 (role), 409 (draft missing facts) |
| `POST /work/bulk` | `{ ids[], action, note? }` → `{ done, failed[] }` |
| `POST /work/items/:id/assign` | `{ owner }` (empty = back to the process owner) → `{ ok, owner }`; leads of the item's team and admins |
| `GET /insights` | `Insight[]` (kpis, chart, table, list, text, visual; optional `narrate` path) |
| `GET /customers/:id/panels` | `Panel[]` (facts, list, table, series, score, timeline, visual) |
| `GET /coverage` | per process: each catalog step, what it was built to do and what ran in the last `coverage_days` |

Schemas: `tools/lib/views/contract.ts`. The mothership merges them across
every tool the person may open (`/api/views/work`, `/api/views/insights`,
`/api/views/customers/:id`, `/api/views/coverage`); writes go through the gateway, so policies and
the audit log apply. `tools/lib/views/work.ts` implements all of this from
declarative `WorkDef`s.

Every item has an `owner`: a lead's reassignment, else a person who holds the role in the catalog's `acts`
(`{AR Specialist}`, read from HR), else the row's own owner. `priority` is set by rule: `urgent` only for an SLA due
within the hour, a sensitive ticket, or a large amount the `WorkDef` marks `atRisk` that is late or due within a
week; a process's own `urgent` becomes `high`. KPI tiles may carry `prev` (last period), `target` and
`better: "higher" | "lower"`; only tiles off target are coloured.

`GET /api/views/work` takes `scope` (mine, team, all), `view`, `kind`, `customer`, `process`, `q`, `folder`
(open, urgent, due, done, `kind:<kind>`), `limit` and `offset`; it answers with one page, the `total`, and
`counts` over everything in scope (open, urgent, due, done, decided today, to collect, per kind and per process).
Without `limit` it returns every item, as before. An item marked `pin` (a process's one-click daily batch) comes
first among the open items of its owner.

### Visuals

A `WorkItem` may carry `visual`: a list of blocks drawn at the top of the reader, chosen by the decision its buttons
make (one picture per question: where is it, is it over the line, what is it made of, do these two agree, when).
The mothership draws them with the Gentelella v4 components it compiles from `Assets/template`; an unknown type is
skipped, so a tool can send a new one before the screens know it.

| Type | Shows | Used for (examples) |
|---|---|---|
| `path` | where an item is on a path (`steps[]` done, active, next, late; `progress`) | collections policy, deal stage, onboarding |
| `meter` | one number against its rule (`mark`, `zones`; `card: true` also draws it on the board card) | match confidence vs 85%, ICP vs 70, deal age |
| `parts` | parts of a whole (`segments[]`) | today's batch by step, seats used vs paid, AR aging |
| `compare` | two records field by field, each row ticked | receipt vs invoice, invoice now vs at renewal, spellings |
| `timeline` | dated events (`layout: steps` for a clock, `list` for history) | SLA clock, sequences, deal notes |
| `people` | who acts and who hears (`link`: →, ≠) | hand-offs, rules' pick vs Zendesk |
| `bars` | this against that, one scale (`ref` line, `signed` for drivers) | variance drivers, overlapping tools, stars |
| `waterfall` | how a total or a score is built (`bands`) | health from 75, past due to left to chase |
| `ledger` | debit and credit lines that must balance | month-end journals |
| `checks` | checks before a decision (ok, bad, info) | collection checks, flags |
| `spark` | a level over time or counts per period | health by month, active users |
| `groups` | a long list folded by group | the daily batch's emails by step |
| `stats` | headline numbers, each with its months | KPI pack, business reviews, the Monday digest |

Other item fields for the reader: `expected` (a deal's value at its win rate: the Pipeline funnel adds it up),
`quoteLabel` (what the quote is when it is not the customer's words: "Bank reference"), `quoteFold` (the quote
starts folded because a picture shows it in short). A fact the picture already shows is marked `covered`
(`seen(fact(...))`): the reader folds it under the picture and AI still reads it. Insights and panels take
`kind: "visual"` with one block as `data`; it is validated like an item's. A board may set `header: "funnel"`
(count, amount and expected value per lane) or `"weeks"` (amount due per week for 13 weeks, by lane), and a lane
`fold: true` (shown as a chip with its count until opened). Helpers: `tools/lib/views/visual.ts` (`num` keeps a
picture from breaking an item, `visuals()` drops empty blocks, `when`, `passed` against the data's clock).
