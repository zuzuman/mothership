// Formatting + small DOM helpers shared by every page.
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export const qs = (sel, root = document) => root.querySelector(sel);
export const qsa = (sel, root = document) => [...root.querySelectorAll(sel)];

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export const humanize = (k) => String(k).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

/** Read a dotted path ("kpis.total_arr", "items.0.name") from an object. */
export function getPath(obj, path) {
  if (!path) {return obj;}
  return String(path).split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

/** Replace {field} placeholders with URL-encoded values from ctx. */
export function template(str, ctx = {}) {
  return String(str).replace(/\{([\w.]+)\}/g, (_, k) => encodeURIComponent(getPath(ctx, k) ?? ''));
}

const nf = new Intl.NumberFormat('en-US');
export function fmt(value, format) {
  if (value === null || value === undefined || value === '') {return '<span class="ms-muted">—</span>';}
  switch (format) {
    case 'number': return esc(nf.format(Number(value)));
    case 'integer': return esc(nf.format(Math.round(Number(value))));
    case 'decimal': return esc(Number(value).toFixed(2));
    case 'decimal1': return esc(Number(value).toFixed(1));
    case 'multiple': return esc(`${Number(value).toFixed(1)}×`);
    case 'currency': return esc(new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: Math.abs(Number(value)) < 100 ? 2 : 0 }).format(Number(value)));
    case 'currency4': return esc(`$${Number(value).toFixed(4)}`);
    case 'percent': return esc(`${(Number(value) * 100).toFixed(1)}%`);
    case 'pct': return esc(`${Number(value).toFixed(1)}%`);
    case 'date': return esc(String(value).slice(0, 10));
    case 'datetime': return esc(datetimeText(value));
    case 'relative': return esc(relative(value));
    case 'bool': return value ? '<span class="chip chip-green">yes</span>' : '<span class="chip">no</span>';
    case 'code': return `<span class="cell-mono">${esc(value)}</span>`;
    case 'list': return esc(Array.isArray(value) ? value.map((x) => (typeof x === 'object' ? (x.team ?? x.name ?? JSON.stringify(x)) : x)).join(', ') : value);
    case 'json': return `<span class="ms-mono">${esc(JSON.stringify(value))}</span>`;
    default:
      if (typeof value === 'object') {return `<span class="ms-mono">${esc(JSON.stringify(value))}</span>`;}
      if (typeof value === 'boolean') {return value ? 'yes' : 'no';}
      if (typeof value === 'number' && !Number.isInteger(value)) {return esc(Math.abs(value) < 1 ? Number(value.toPrecision(3)) : nf.format(Number(value.toFixed(2))));}
      return esc(value);
  }
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad2 = (n) => String(n).padStart(2, '0');
/**
 * One way to write a moment everywhere, the way reasons and deadlines are written ("2026-11-02 08:59"), with the
 * weekday in front because a clock is running ("Mon 2026-11-02 08:59"). A wall-clock stamp with no zone is the
 * company's time and is shown as written; a stamp with a zone (decisions, logs) is shown in this browser's time.
 */
export function datetimeText(value) {
  const s = String(value ?? '').trim();
  const wall = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(s);
  let y, mo, d, hh = null, mm = null;
  if (wall) { [y, mo, d] = wall.slice(1, 4).map(Number); if (wall[4] !== undefined) { hh = Number(wall[4]); mm = Number(wall[5]); } }
  else {
    const t = new Date(s);
    if (!s || Number.isNaN(t.getTime())) {return s;}
    y = t.getFullYear(); mo = t.getMonth() + 1; d = t.getDate(); hh = t.getHours(); mm = t.getMinutes();
  }
  const wd = WEEKDAY[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  return `${wd} ${y}-${pad2(mo)}-${pad2(d)}${hh === null ? '' : ` ${pad2(hh)}:${pad2(mm)}`}`;
}

export function relative(value) {
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) {return String(value);}
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) {return 'just now';}
  if (s < 3600) {return `${Math.round(s / 60)} min ago`;}
  if (s < 86400) {return `${Math.round(s / 3600)} h ago`;}
  return `${Math.round(s / 86400)} d ago`;
}

export const money = (v) => fmt(v, 'currency');

export function chip(text, tone) {
  return `<span class="chip${tone ? ` chip-${tone}` : ''}">${esc(text)}</span>`;
}
export function dot(online) {
  return `<span class="ms-dot ${online ? 'on' : 'off'}"></span>`;
}

export function emptyState(title, desc = '') {
  return `<div class="empty-state"><div class="empty-state-title">${esc(title)}</div>${desc ? `<div class="empty-state-text">${esc(desc)}</div>` : ''}</div>`;
}
export function loading() {
  return '<div class="card-body ms-muted"><span class="spinner spinner-sm"></span> Loading…</div>';
}
export function errorBox(msg) {
  return `<div class="alert alert-error" style="margin:16px"><div class="alert-body">${esc(msg)}</div></div>`;
}

export function initials(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('');
}

export function budgetBar(spend, budget) {
  if (!budget) {return '<span class="ms-muted">no budget</span>';}
  const pct = Math.min(100, (spend / budget) * 100);
  const cls = pct >= 100 ? 'over' : pct >= 80 ? 'warn' : '';
  return `<div class="ms-gap" style="flex-wrap:nowrap"><div class="ms-budget ${cls}" style="flex:1"><span style="width:${pct.toFixed(1)}%"></span></div><span class="ms-muted" style="font-size:11.5px;white-space:nowrap">${pct.toFixed(0)}%</span></div>`;
}

export const params = () => new URLSearchParams(window.location.search);

/** Like template() but without URL-encoding: for messages and titles. */
export function fill(str, ctx = {}) {
  return String(str).replace(/\{([\w.]+)\}/g, (_, k) => String(getPath(ctx, k) ?? ''));
}

/** Template a JSON body: a value that is exactly "{field}" keeps its type. */
export function deepFill(value, ctx = {}) {
  if (typeof value === 'string') {
    const whole = /^\{([\w.]+)\}$/.exec(value);
    return whole ? getPath(ctx, whole[1]) : fill(value, ctx);
  }
  if (Array.isArray(value)) {return value.map((v) => deepFill(v, ctx));}
  if (value && typeof value === 'object') {return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepFill(v, ctx)]));}
  return value;
}

/** Money that may be fractions of a cent (LLM spend): keeps 2 significant digits. */
export function smallMoney(v) {
  const n = Number(v);
  if (!n) {return '$0';}
  return Math.abs(n) >= 1 ? `$${n.toFixed(2)}` : `$${Number(n.toPrecision(2))}`;
}
