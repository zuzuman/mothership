// Small HTTP helper for the systems the tools write to (any method, JSON or form body).
// Retries 429 and 5xx with backoff; errors carry the host, the status and the start of the answer.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ApiInit {
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string | number | boolean | undefined>;
  /** Called once on a 401; return fresh headers to retry with, or null. */
  onUnauthorized?: () => Promise<Record<string, string> | null>;
  timeoutMs?: number;
}

export async function api(method: string, url: string, init: ApiInit = {}): Promise<any> {
  let headers: Record<string, string> = { Accept: "application/json", ...(init.headers ?? {}) };
  let body: string | undefined;
  if (init.json !== undefined) { body = JSON.stringify(init.json); headers = { ...headers, "Content-Type": "application/json" }; }
  else if (init.form) {
    const f = new URLSearchParams();
    for (const [k, v] of Object.entries(init.form)) if (v !== undefined && v !== "") f.append(k, String(v));
    body = f.toString(); headers = { ...headers, "Content-Type": "application/x-www-form-urlencoded" };
  }
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(init.timeoutMs ?? 30000) });
    const text = await r.text();
    if (r.ok) { try { return text ? JSON.parse(text) : {}; } catch { return { text }; } }
    if (r.status === 401 && init.onUnauthorized && attempt === 0) {
      const fresh = await init.onUnauthorized();
      if (fresh) { headers = { ...headers, ...fresh }; continue; }
    }
    if ((r.status === 429 || r.status >= 500) && attempt < 3) {
      const wait = Number(r.headers.get("retry-after")) * 1000 || 500 * 2 ** attempt;
      await sleep(Math.min(wait, 20000));
      continue;
    }
    throw new Error(`${new URL(url).host} ${r.status}: ${text.slice(0, 300)}`);
  }
}

export const env = (k: string) => process.env[k]?.trim() || "";
export const isOn = (k: string) => /^(1|on|true|yes)$/i.test(env(k));
export const today = () => new Date().toISOString().slice(0, 10);
