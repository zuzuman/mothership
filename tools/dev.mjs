// Run every tool locally without Docker.
//   npm run dev                 all tools from source (tsx), data from ../data
//   npm run dev -- finance      only some tools
//   npm start                   all tools from dist/ (after npm run build)
// Ports: finance 4210, sales 4220, marketing 4230, customer-success 4240,
// support 4250, operations 4260, software-requests 4270, assistant 4280.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

// Local runs read ../.env (ANTHROPIC_API_KEY, AS_OF, connector tokens...).
// Values already in the environment win.
if (existsSync("../.env")) { try { process.loadEnvFile("../.env"); } catch (e) { console.warn("could not read ../.env:", e.message); } }

// Behind a proxy (HTTPS_PROXY set), Node's fetch ignores it unless told to.
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) process.env.NODE_USE_ENV_PROXY = "1";

export const TOOLS = { finance: 4210, sales: 4220, marketing: 4230, "customer-success": 4240, support: 4250, operations: 4260, "software-requests": 4270, assistant: 4280 };
const args = process.argv.slice(2);
const dist = args.includes("--dist");
const pick = args.filter((a) => !a.startsWith("--"));
const run = Object.entries(TOOLS).filter(([id]) => !pick.length || pick.includes(id));
if (!run.length) { console.error(`Unknown tool. Choose from: ${Object.keys(TOOLS).join(", ")}`); process.exit(1); }

const kids = run.map(([id, port]) => {
  const cmd = dist ? ["node", [`dist/${id}/server.js`]] : ["node", ["--import", "tsx", `${id}/server.ts`]];
  const p = spawn(cmd[0], cmd[1], { detached: process.platform !== "win32", env: { DATA_DIR: "../data", TOOL_AUTH: "off", PLATFORM_URL: "http://localhost:3000", ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  const tag = `[${id}]`.padEnd(20);
  for (const s of [p.stdout, p.stderr]) s.on("data", (b) => process.stdout.write(String(b).split("\n").filter(Boolean).map((l) => `${tag}${l}\n`).join("")));
  p.on("exit", (code) => console.log(`${tag}exited (${code})`));
  return p;
});
const stop = () => {
  for (const k of kids) { try { process.platform === "win32" ? k.kill() : process.kill(-k.pid, "SIGTERM"); } catch { /* already gone */ } }
  process.exit(0);
};
process.on("SIGINT", stop); process.on("SIGTERM", stop);
