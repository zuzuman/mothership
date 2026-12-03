// Spreadsheets people send: CSV (any delimiter, UTF-8 or with a BOM) and Excel .xlsx (first sheet), without a
// dependency. Excel stores dates as day numbers; cells formatted as dates come back as YYYY-MM-DD.
import { inflateRawSync } from "node:zlib";

export interface Table { headers: string[]; rows: string[][]; sheet?: string; note?: string }
export type FileIn = { name?: string; text?: string; base64?: string } | string;

export async function readTable(file: FileIn): Promise<Table> {
  const f = typeof file === "string" ? { name: "file.csv", text: file } : file;
  if (f.base64) {
    const buf = Buffer.from(f.base64, "base64");
    if (buf.subarray(0, 4).toString("binary") === "PK\x03\x04") return readXlsx(buf); // a zip: .xlsx
    if (buf.subarray(0, 4).toString("hex") === "d0cf11e0") throw new Error("Old Excel (.xls) file: save it as .xlsx or CSV UTF-8 first");
    return readCsv(buf.toString("utf8"));
  }
  return readCsv(f.text ?? "");
}

export async function readCsv(text: string): Promise<Table> {
  const { parse } = await import("csv-parse/sync");
  const clean = text.replace(/^﻿/, "");
  // The delimiter that splits the widest of the first lines (a title line above the table has none).
  const head = clean.split(/\r?\n/).filter((l) => l.trim()).slice(0, 10);
  const delimiter = [",", ";", "\t", "|"].map((d) => [d, Math.max(0, ...head.map((l) => l.split(d).length))] as const).sort((a, b) => b[1] - a[1])[0][0];
  const all = (parse(clean, { delimiter, relax_column_count: true, relax_quotes: true, skip_empty_lines: true }) as string[][]).map((r) => r.map((c) => String(c ?? "").trim()));
  return shape(all);
}

/** First row with at least two filled cells is the header (exports often start with a title or a summary block). */
function shape(all: string[][]): Table {
  const h = all.findIndex((r) => r.filter(Boolean).length >= 2);
  if (h < 0) return { headers: [], rows: [] };
  const headers = all[h].map((x, i) => x || `Column ${i + 1}`);
  const rows = all.slice(h + 1).filter((r) => r.some((c) => c !== "")).map((r) => headers.map((_, i) => r[i] ?? ""));
  return { headers, rows, ...(h ? { note: `skipped ${h} line(s) above the header` } : {}) };
}

// ---------- .xlsx: a zip of XML files ----------
// Only the parts a spreadsheet needs are unpacked, each capped, so a crafted file cannot fill the memory.
const WANTED = /^xl\/(sharedStrings|styles|workbook)\.xml$|^xl\/_rels\/workbook\.xml\.rels$|^xl\/worksheets\/[^/]+\.xml$/;
const MAX_PART = 64 * 1024 * 1024;
export function unzip(buf: Buffer, wanted: RegExp = WANTED): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not an .xlsx file (no zip directory found)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count && buf.readUInt32LE(p) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    if (wanted.test(name)) {
      if (method === 0) out.set(name, Buffer.from(raw));
      else if (method === 8) { try { out.set(name, inflateRawSync(raw, { maxOutputLength: MAX_PART })); } catch { throw new Error(`the file is damaged or too large to read (${name})`); } }
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
const xmlText = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, "&");
const colIndex = (ref: string) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? "A")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
export const excelDate = (serial: number) => new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 864e5)).toISOString().slice(0, 10);

export function readXlsx(buf: Buffer): Table {
  const z = unzip(buf);
  const get = (n: string) => z.get(n)?.toString("utf8") ?? "";
  const shared = [...get("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  // Which cell styles are dates: built-in formats 14-22 and 45-47, or a custom format with d/m/y in it.
  const styles = get("xl/styles.xml");
  const custom = new Map([...styles.matchAll(/<numFmt [^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)].map((m) => [Number(m[1]), xmlText(m[2])]));
  const xfs = [...(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? "").matchAll(/<xf [^>]*?numFmtId="(\d+)"/g)].map((m) => Number(m[1]));
  const isDate = (s: number) => { const id = xfs[s] ?? 0; const code = custom.get(id) ?? ""; return (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (/[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]/g, "")) && !/^[h:ms.\s]+$/i.test(code)); };
  // The first sheet in the workbook's order.
  const wb = get("xl/workbook.xml"), rels = get("xl/_rels/workbook.xml.rels");
  const first = /<sheet [^>]*name="([^"]*)"[^>]*r:id="([^"]+)"/.exec(wb);
  const target = first ? new RegExp(`Id="${first[2]}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${first[2]}"`).exec(rels) : null;
  const path = target ? `xl/${(target[1] ?? target[2]).replace(/^\/?xl\//, "").replace(/^\//, "")}` : "xl/worksheets/sheet1.xml";
  const sheet = get(path) || get("xl/worksheets/sheet1.xml");
  if (!sheet) throw new Error("the workbook has no sheet");
  const all: string[][] = [];
  for (const row of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const c of row[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1], inner = c[2] ?? "";
      const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? String.fromCharCode(65 + cells.length);
      const t = /t="(\w+)"/.exec(attrs)?.[1] ?? "", s = Number(/s="(\d+)"/.exec(attrs)?.[1] ?? 0);
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let out = "";
      if (t === "s") out = shared[Number(v)] ?? "";
      else if (t === "inlineStr") out = xmlText([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
      else if (t === "b") out = v === "1" ? "TRUE" : "FALSE";
      else if (t === "str" || t === "e") out = xmlText(v ?? "");
      else if (v !== undefined) out = isDate(s) && Number.isFinite(Number(v)) ? excelDate(Number(v)) : String(Number(v));
      cells[colIndex(ref)] = out.trim();
    }
    all.push(Array.from({ length: cells.length }, (_, i) => cells[i] ?? ""));
  }
  return { ...shape(all), sheet: first ? xmlText(first[1]) : "Sheet1" };
}

const q = (v: unknown) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const toCsv = (headers: string[], rows: unknown[][]) => `${[headers, ...rows].map((r) => r.map(q).join(",")).join("\r\n")}\r\n`;
