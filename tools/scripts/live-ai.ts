// Live AI test: runs every AI action of every tool against the real model and
// writes a report (platform/reports/live-ai-<time>.md + .json).
//
//   cd platform/tools && npm run test:live            all tools, 2 items per kind
//   npm run test:live -- finance support --per-kind 3
//
// Needs ANTHROPIC_API_KEY in platform/.env (or a LiteLLM key in LLM_API_KEY).
// Costs a few cents: about 150 short calls with the "fast" model.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const TOOLS = ["finance", "sales", "marketing", "customer-success", "support", "operations", "assistant"];
const args = process.argv.slice(2);
const perKind = Number(args[args.indexOf("--per-kind") + 1] || 2) || 2;
const pick = args.filter((a) => TOOLS.includes(a));
const stampProvider = () => (process.env.AI_PROVIDER ? ` (provider: ${process.env.AI_PROVIDER})` : "");
if (existsSync("../.env")) process.loadEnvFile("../.env");
// --provider gemini | anthropic | anthropic,gemini : which AI to test (default: the normal order).
if (args.includes("--provider")) process.env.AI_PROVIDER = args[args.indexOf("--provider") + 1] ?? "";
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) process.env.NODE_USE_ENV_PROXY = "1";
if (!process.env.ANTHROPIC_API_KEY?.trim() && !process.env.GEMINI_API_KEY?.trim() && !process.env.LLM_API_KEY?.trim()) {
  console.error("No ANTHROPIC_API_KEY, GEMINI_API_KEY (or LLM_API_KEY) in platform/.env: nothing to test live.");
  process.exit(1);
}
const outDir = path.resolve("../reports");
mkdirSync(outDir, { recursive: true });
const results: any[] = [];
for (const tool of pick.length ? pick : TOOLS) {
  process.stdout.write(`${tool} … `);
  const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/live-ai-one.ts", tool, String(perKind)], { env: { ...process.env, VITEST: "1", TOOL_AUTH: "off", DATA_DIR: process.env.DATA_DIR || "../data" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 });
  if (r.status !== 0) { console.log(`failed\n${r.stderr.slice(-2000)}`); results.push({ tool, error: r.stderr.slice(-2000) }); continue; }
  const rows = JSON.parse(readFileSync(path.join(outDir, `.tmp-${tool}.json`), "utf8"));
  results.push(...rows);
  const ai = rows.filter((x: any) => x.ai).length;
  console.log(`${rows.length} calls, ${ai} answered by AI`);
}

// ---------- report ----------
const raw = results.filter((r) => r.raw);
const calls = results.filter((r) => (!r.error || r.action) && !r.raw);
const aiOk = calls.filter((r) => r.ai);
const checked = calls.filter((r) => r.checks?.length);
const checkOk = checked.filter((r) => r.checks.every((c: any) => c.ok));
const ms = aiOk.map((r) => r.ms).sort((a, b) => a - b);
const p = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] ?? 0;
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
const md = [
  `# Live AI test, ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC${stampProvider()}`,
  "",
  `- Calls: ${calls.length}; answered by the model: ${aiOk.length} (${Math.round((aiOk.length / Math.max(1, calls.length)) * 100)}%); fell back to rules: ${calls.length - aiOk.length}`,
  `- Drafts with fact checks: ${checked.length}; all facts present: ${checkOk.length}`,
  `- Latency (model answers): median ${p(0.5)} ms, p90 ${p(0.9)} ms`,
  `- Model: ${aiOk[0]?.by ?? "n/a"}`,
  "",
  "## Fell back to rules (fix these first)",
  ...calls.filter((r) => !r.ai).map((r) => `- **${r.tool} ${r.action}** on ${r.item}: ${String(r.by ?? r.error).slice(0, 300)}`),
  "",
  "## Drafts missing facts",
  ...checked.filter((r) => !r.checks.every((c: any) => c.ok)).map((r) => `- **${r.tool} ${r.action}** on ${r.item}: missing ${r.checks.filter((c: any) => !c.ok).map((c: any) => `${c.label} (${c.value})`).join(", ")}`),
  "",
  "## Raw provider errors (also falls-over that a second provider rescued)",
  ...raw.map((r) => `- ${r.tool} ${r.item}: ${String(r.sample).replace(/\s+/g, " ").slice(0, 300)}`),
  "",
  "## Every call",
  "| Tool | Action | Item | AI | ms | Facts | Output (start) |",
  "|---|---|---|---|---|---|---|",
  ...calls.map((r) => `| ${r.tool} | ${r.action} | ${String(r.item).slice(0, 40)} | ${r.ai ? "yes" : "no"} | ${r.ms ?? ""} | ${r.checks?.length ? `${r.checks.filter((c: any) => c.ok).length}/${r.checks.length}` : ""} | ${String(r.sample ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 160)} |`),
].join("\n");
writeFileSync(path.join(outDir, `live-ai-${stamp}.md`), md);
writeFileSync(path.join(outDir, `live-ai-${stamp}.json`), JSON.stringify(results, null, 1));
console.log(`\nReport: platform/reports/live-ai-${stamp}.md`);
