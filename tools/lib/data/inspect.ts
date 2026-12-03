// Day-one check: `npm run inspect` reads the data room export (platform/data/room, or DATA_ROOM_DIR).
// Shows, per dataset, which data room file was used, rows, which
// expected columns were found under which name, what is missing, and files
// nobody reads yet. Then how well records link across systems.
import { links } from "../context.js";
import { data, inspectAll } from "./hub.js";

const hub = await data();
const pad = (s: unknown, n: number) => String(s).padEnd(n).slice(0, n);
console.log(`Data as of ${hub.asOf}   loaded ${hub.loadedAt}`);
console.log(`Documents: ${hub.docs().length} (${hub.docs().filter((d) => !d.includes("/")).slice(0, 12).join(", ")}${hub.docs().length > 12 ? ", ..." : ""})\n`);
console.log(`${pad("dataset", 18)} ${pad("source", 7)} ${pad("file", 44)} ${pad("rows", 7)} missing columns`);
for (const r of hub.reports) console.log(`${pad(r.entity, 18)} ${pad(r.source, 7)} ${pad(r.file, 44)} ${pad(r.rows, 7)} ${r.missing.join(", ") || "-"}`);
const used = new Set(hub.reports.flatMap((r) => r.file.split(" + ")));
const docs = new Set(hub.docs().map((d) => d.toLowerCase()));
const unused = inspectAll().filter((f) => f.source === "room" && !used.has(f.file) && !docs.has(f.file));
if (unused.length) {
  console.log("\nData room files not used (CSV: add the file name to alt and columns to aliases in lib/data/schema.ts):");
  for (const f of unused) console.log(`  ${f.source}/${f.file}  ${f.rows} rows  [${f.columns.join(", ")}]`);
}
const renamed = hub.reports.flatMap((r) => Object.entries(r.mapped).filter(([k, v]) => k !== v).map(([k, v]) => `${r.entity}.${k} ← "${v}"`));
if (renamed.length) console.log(`\nColumns matched by alias:\n  ${renamed.join("\n  ")}`);
const extra = hub.reports.filter((r) => r.extra.length).map((r) => `${r.entity}: ${r.extra.join(", ")}`);
if (extra.length) console.log(`\nExtra columns (not used yet):\n  ${extra.join("\n  ")}`);
const L = await links();
console.log("\nRecord linking (customer resolver):");
for (const [k, v] of Object.entries(L.stats)) console.log(`  ${pad(k, 12)} ${JSON.stringify(v)}`);
process.exit(0);
