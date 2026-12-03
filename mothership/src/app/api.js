// Thin fetch wrapper for the mothership API. Errors carry the server message.
export class ApiError extends Error {
  constructor(status, message, body) { super(message); this.status = status; this.body = body; }
}

export async function api(path, { method = 'GET', body, query, raw = false } = {}) {
  let url = `/api${path}`;
  if (query) {
    const qs = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') {qs.set(k, String(v));} });
    const s = qs.toString();
    if (s) {url += (url.includes('?') ? '&' : '?') + s;}
  }
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin'
  });
  if (res.status === 401 && !path.startsWith('/auth/')) {
    window.location.href = `login.html?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    throw new ApiError(401, 'Signed out');
  }
  if (raw) {return res;}
  const text = await res.text();
  let data = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* plain text */ }
  if (!res.ok) {
    const msg = (data && typeof data === 'object' && (data.error?.formErrors?.join?.(', ') || (typeof data.error === 'string' ? data.error : JSON.stringify(data.error)))) || `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, data);
  }
  return data;
}

/** Call a tool endpoint through the mothership gateway. */
export const toolApi = (toolId, path, opts) => api(`/tools/${encodeURIComponent(toolId)}/api${path.startsWith('/') ? path : `/${path}`}`, opts);
