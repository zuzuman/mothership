// Which systems are live, and where every dataset comes from right now.
//   cd platform/tools && npm run connections
// Reads platform/.env. Never changes anything in the outside systems.
import { existsSync } from "node:fs";
if (existsSync("../.env")) process.loadEnvFile("../.env");
process.env.DATA_DIR ||= "../data";
process.env.VITEST = "1"; // no scheduled refresh in a one-off script
const { connectorStatus, reload, testConnections } = await import("../lib/data/hub.js");

const pad = (s: unknown, n: number) => String(s ?? "").slice(0, n).padEnd(n);
console.log("\nSystems (one test call each)\n");
for (const t of await testConnections()) console.log(`  ${t.ok === true ? "OK  " : t.ok === false ? "FAIL" : "--  "} ${pad(t.connector, 11)} ${t.message}`);

const hub = await reload();
console.log(`\nDatasets (data as of ${hub.asOf})\n`);
for (const r of hub.reports) {
  const where = r.source === "api" ? `live: ${r.system}` : r.source === "room" ? "data room file" : "MISSING";
  console.log(`  ${pad(r.entity, 16)} ${pad(where, 26)} ${pad(r.rows, 7)} ${r.note ?? (r.missing.length ? `missing columns: ${r.missing.join(", ")}` : "")}`);
}
// Every file of the data room and where it comes from now.
const { ROOM_FILES, processesUsing } = await import("../lib/data/room-map.js");
console.log(`\nData room files (${ROOM_FILES.length}): live system, or the placeholder file in platform/data/room\n`);
for (const f of ROOM_FILES) {
  const r = f.dataset ? hub.reports.find((x) => x.entity === f.dataset) : undefined;
  const doc = f.doc ? hub.docSources[f.path] ?? hub.docSources[f.doc] ?? "" : "";
  const from = r ? (r.source === "api" ? `live: ${r.system}` : r.source === "room" ? "export" : "MISSING") : doc && doc !== "data room" && doc !== "missing" ? `live: ${doc}` : doc === "missing" ? "MISSING" : "export";
  console.log(`  ${pad(f.path, 42)} ${pad(from, 28)} ${pad(f.system, 26)} ${processesUsing(f.path).join(" ")}`);
}
console.log("\nFiles checked against their source");
for (const t of hub.ties) console.log(`  ${t.ok ? "OK  " : "DIFF"} ${pad(t.dataset, 22)} vs ${pad(t.against, 18)} ${t.detail}`);
console.log("\nAfter loading");
for (const c of connectorStatus()) console.log(`  ${pad(c.connector, 11)} ${pad(c.state, 24)} ${c.error || c.needs}`);
console.log("");
process.exit(0);
