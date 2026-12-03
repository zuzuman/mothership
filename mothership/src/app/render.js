// Manifest-driven UI. A tool describes its screens as data (TOOL_CONTRACT.md,
// "ui"); this module turns that into Gentelella components. Every data call
// goes through the gateway: /api/tools/<id>/api<source>.
import { toolApi } from './api.js';
import { drawChart } from './charts.js';
import { formHtml, loadOptions, readForm } from './forms.js';
import { showModal } from '../v4/modal.js';
import { openMenu } from '../v4/menus.js';
import { showToast } from '../v4/toast.js';
import { chip, deepFill, emptyState, errorBox, esc, fill, fmt, getPath, h, humanize, loading, template } from './util.js';

// ---------- helpers ----------
/** roles / teams on a page, section or action hide it from others (the tool still enforces). */
export function allowed(def, user) {
  if (user.role === 'admin') {return true;}
  return (!def.roles || def.roles.includes(user.role)) && (!def.teams || def.teams.includes(user.team));
}
function visibleFor(action, row) {
  const w = action.when;
  if (!w || !row) {return true;}
  const v = getPath(row, w.field);
  if (w.in && !w.in.map(String).includes(String(v))) {return false;}
  if (w.notIn && w.notIn.map(String).includes(String(v))) {return false;}
  if (w.truthy && !v) {return false;}
  if (w.falsy && v) {return false;}
  return true;
}
function badgeCell(value, col) {
  const tone = col.badge?.[String(value)] ?? col.badge?.['*'];
  const text = col.labels?.[String(value)] ?? (value === true ? 'yes' : value === false ? 'no' : value ?? '—');
  return chip(text, tone);
}
function cell(row, col) {
  const v = getPath(row, col.key);
  if (col.badge) {return badgeCell(v, col);}
  const out = col.labels && v != null && col.labels[String(v)] ? esc(col.labels[String(v)]) : fmt(v, col.format);
  return col.truncate ? `<span class="truncate" title="${esc(typeof v === 'string' ? v : JSON.stringify(v ?? ''))}">${out}</span>` : out;
}

/** Render any JSON value readably: strings → paragraphs, arrays → lists, objects → headed blocks. */
export function prettyValue(v, depth = 0) {
  if (v === null || v === undefined || v === '') {return '<span class="ms-muted">—</span>';}
  if (typeof v !== 'object') {return `<span>${esc(v)}</span>`;}
  if (Array.isArray(v)) {
    if (!v.length) {return '<span class="ms-muted">none</span>';}
    if (v.every((x) => typeof x !== 'object' || x === null)) {return `<ul>${v.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;}
    const keys = [...new Set(v.flatMap((x) => Object.keys(x || {})))].slice(0, 8);
    return `<div class="table-responsive"><table class="table"><thead><tr>${keys.map((k) => `<th>${esc(humanize(k))}</th>`).join('')}</tr></thead><tbody>${v.map((x) => `<tr>${keys.map((k) => `<td>${typeof x?.[k] === 'object' ? prettyValue(x[k], depth + 1) : fmt(x?.[k])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  return Object.entries(v).map(([k, val]) => (depth > 1
    ? `<div><b>${esc(humanize(k))}:</b> ${prettyValue(val, depth + 1)}</div>`
    : `<h4>${esc(humanize(k))}</h4>${prettyValue(val, depth + 1)}`)).join('');
}

function kvHtml(obj) {
  return `<dl class="ms-kv">${Object.entries(obj || {}).map(([k, v]) => `<dt>${esc(humanize(k))}</dt><dd>${typeof v === 'object' && v !== null ? `<div class="ms-text">${prettyValue(v, 2)}</div>` : fmt(v)}</dd>`).join('')}</dl>`;
}

// Up to `inline` buttons per row; the rest go in a "⋯" menu.
function actionCell(actions, row, inline) {
  const vis = actions.map((a, i) => ({ a, i })).filter(({ a }) => visibleFor(a, row));
  const btn = ({ a, i }) => `<button class="btn btn-sm ${a.variant === 'primary' ? 'btn-primary' : a.variant === 'danger' ? 'btn-danger' : 'btn-outline'}" data-ra="${i}">${esc(a.label)}</button>`;
  const shown = vis.length > inline + 1 ? vis.slice(0, inline) : vis;
  const rest = vis.slice(shown.length);
  return `${shown.map(btn).join(' ')}${rest.length ? ` <button class="btn btn-sm btn-ghost ms-more" data-more="${rest.map((x) => x.i).join(',')}" title="More actions" aria-label="More actions">⋯</button>` : ''}`;
}

// ---------- actions ----------
/**
 * Run a manifest action (button / row action / form). Collects fields in a
 * modal when the action has any, confirms if asked, calls the tool, then
 * shows the result the way the manifest says (toast | text | json | table).
 */
export async function runAction(tool, action, row, { onDone, presetValues } = {}) {
  const ctx = { ...(row || {}) };
  const fields = action.fields || [];
  const exec = async (values) => {
    const merged = { ...ctx, ...values };
    const path = template(action.path, merged);
    const method = (action.method || 'POST').toUpperCase();
    const body = action.body ? deepFill(action.body, merged) : undefined;
    const fieldsTo = action.fieldsIn || (method === 'GET' ? 'query' : 'body');
    const query = { ...(action.params || {}) };
    let payload = body;
    if (fields.length) {
      if (fieldsTo === 'query') {Object.assign(query, values);}
      else {payload = { ...(body || {}), ...values };}
    }
    const res = await toolApi(tool.id, path, { method, body: method === 'GET' ? undefined : (payload ?? {}), query });
    showResult(action, res);
    onDone?.(res);
    return res;
  };
  const go = async (values) => {
    try { await exec(values); } catch (e) { showToast(e.message, { variant: 'error', duration: 5000 }); throw e; }
  };

  if (!fields.length) {
    if (action.confirm) {
      showModal({
        title: action.label, size: 'sm',
        body: `<p style="margin:0;color:var(--text-secondary);font-size:13px;line-height:1.6">${esc(fill(action.confirm, ctx))}</p>`,
        actions: [{ label: 'Cancel', variant: 'ghost' }, { label: action.label, variant: action.variant === 'danger' ? 'danger' : 'primary', action: () => { go({}).catch(() => undefined); } }]
      });
    } else {
      await go({}).catch(() => undefined);
    }
    return;
  }
  const initial = {};
  for (const f of fields) {initial[f.key] = presetValues?.[f.key] ?? (f.from ? getPath(ctx, f.from) : f.default);}
  // Options that come from the tool (e.g. the software list with costs): fetched before the form opens.
  for (const f of fields.filter((x) => x.optionsSource)) {
    try { f.options = await toolApi(tool.id, f.optionsSource, {}); } catch { f.options = f.options || []; }
  }
  const m = showModal({
    title: action.label, size: action.size || 'md',
    body: `${action.description ? `<p class="ms-muted" style="margin:0 0 12px;font-size:13px">${esc(action.description)}</p>` : ''}${formHtml(fields, initial)}`,
    actions: [
      { label: 'Cancel', variant: 'ghost' },
      {
        label: action.submitLabel || action.label, variant: action.variant === 'danger' ? 'danger' : 'primary', closeOnAction: false,
        action: async ({ body, close }) => {
          const { values, missing } = readForm(body, fields);
          if (missing.length) {showToast(`Required: ${missing.join(', ')}`, { variant: 'error' }); return;}
          try { await go(values); close(); } catch { /* toast shown */ }
        }
      }
    ]
  });
  return m;
}

function showResult(action, res) {
  const mode = action.result || 'toast';
  const data = getPath(res, action.resultPath);
  if (mode === 'toast' || mode === 'refresh') {
    const msg = action.successMessage ? fill(action.successMessage, res || {}) : `${action.label} ✓`;
    showToast(msg, { variant: 'success' });
    return;
  }
  const body = mode === 'json' ? `<pre class="ms-json">${esc(JSON.stringify(data, null, 2))}</pre>` : `<div class="ms-text">${prettyValue(data)}</div>`;
  showModal({ title: action.resultTitle || action.label, size: 'lg', body, actions: [{ label: 'Close', variant: 'primary' }] });
}

// ---------- sections ----------
const SECTIONS = {
  async kpis(el, s, tool) {
    el.innerHTML = '<div class="ms-kpis"></div>';
    const data = getPath(await toolApi(tool.id, s.source, { query: s.params }), s.path);
    el.firstChild.innerHTML = (s.items || Object.keys(data || {}).map((k) => ({ key: k }))).map((it) => `
      <div class="card ms-kpi${it.tone ? ` tone-${it.tone}` : ''}">
        <div class="label">${esc(it.label ?? humanize(it.key))}</div>
        <div class="value">${fmt(getPath(data, it.key), it.format || 'number')}</div>
        ${it.hint ? `<div class="hint">${esc(it.hint)}</div>` : ''}
      </div>`).join('');
  },

  async table(el, s, tool, user, refreshAll) {
    const state = { filters: {}, search: '', page: 0, rows: [] };
    (s.filters || []).forEach((f) => { state.filters[f.param] = f.default ?? ''; });
    const pageSize = s.pageSize || 25;
    const toolbarActions = (s.actions || []).filter((a) => allowed(a, user));
    el.innerHTML = `
      <div class="card ms-section">
        <div class="card-header">
          <div><div class="card-title">${esc(s.title || '')}</div>${s.description ? `<div class="card-subtitle">${esc(s.description)}</div>` : ''}</div>
          <div class="ms-filters ms-right">
            ${s.search !== false ? '<input class="form-control" data-search placeholder="Search…" style="min-width:180px">' : ''}
            ${(s.filters || []).map((f) => `<select class="form-control" data-filter="${esc(f.param)}"><option value="">${esc(f.label)}: all</option>${(f.options || []).map((o) => { const ov = typeof o === 'object' ? o.value : o; return `<option value="${esc(ov)}"${String(ov) === String(state.filters[f.param]) ? ' selected' : ''}>${esc(typeof o === 'object' ? o.label ?? o.value : o)}</option>`; }).join('')}</select>`).join('')}
            ${toolbarActions.map((a, i) => `<button class="btn btn-sm ${a.variant === 'primary' ? 'btn-primary' : a.variant === 'danger' ? 'btn-danger' : 'btn-outline'}" data-toolbar="${i}">${esc(a.label)}</button>`).join('')}
            <button class="btn btn-sm btn-ghost" data-reload title="Reload">↻</button>
          </div>
        </div>
        <div data-body>${loading()}</div>
      </div>`;
    const body = el.querySelector('[data-body]');
    const cols = s.columns || [];
    const rowActions = (s.rowActions || []).filter((a) => allowed(a, user));

    const draw = () => {
      const q = state.search.toLowerCase();
      const rows = q ? state.rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q)) : state.rows;
      const pages = Math.max(1, Math.ceil(rows.length / pageSize));
      state.page = Math.min(state.page, pages - 1);
      const slice = rows.slice(state.page * pageSize, (state.page + 1) * pageSize);
      if (!rows.length) {body.innerHTML = emptyState(s.empty || 'Nothing here yet', q ? 'Try a different search.' : ''); return;}
      const columns = cols.length ? cols : Object.keys(rows[0]).slice(0, 8).map((k) => ({ key: k }));
      body.innerHTML = `
        <div class="table-responsive"><table class="table ms-table">
          <thead><tr>${columns.map((c) => `<th>${esc(c.label ?? humanize(c.key))}</th>`).join('')}${rowActions.length ? '<th></th>' : ''}</tr></thead>
          <tbody>${slice.map((r, i) => `<tr class="${s.detail !== false ? 'clickable' : ''}" data-i="${state.page * pageSize + i}">
            ${columns.map((c) => `<td>${cell(r, c)}</td>`).join('')}
            ${rowActions.length ? `<td class="actions">${actionCell(rowActions, r, s.inlineActions ?? (columns.length >= 7 ? 0 : 1))}</td>` : ''}
          </tr>`).join('')}</tbody>
        </table></div>
        <div class="ms-pager"><span>${rows.length} row${rows.length === 1 ? '' : 's'}${q ? ` matching “${esc(state.search)}”` : ''}</span>
          <span class="ms-gap"><button class="btn btn-sm btn-ghost" data-prev ${state.page === 0 ? 'disabled' : ''}>‹ Prev</button>${state.page + 1} / ${pages}<button class="btn btn-sm btn-ghost" data-next ${state.page >= pages - 1 ? 'disabled' : ''}>Next ›</button></span></div>`;
      body._rows = rows;
    };

    const load = async () => {
      body.innerHTML = loading();
      try {
        const query = { ...(s.params || {}) };
        Object.entries(state.filters).forEach(([k, v]) => { if (v !== '' && v != null) {query[k] = v;} });
        const data = getPath(await toolApi(tool.id, s.source, { query }), s.path);
        state.rows = Array.isArray(data) ? data : [];
        draw();
      } catch (e) { body.innerHTML = errorBox(e.message); }
    };

    el.addEventListener('input', (e) => {
      if (e.target.matches('[data-search]')) {state.search = e.target.value; state.page = 0; draw();}
    });
    el.addEventListener('change', (e) => {
      const f = e.target.closest('[data-filter]');
      if (f) {state.filters[f.dataset.filter] = f.value; state.page = 0; load();}
    });
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-reload]')) {load(); return;}
      if (e.target.closest('[data-prev]')) {state.page--; draw(); return;}
      if (e.target.closest('[data-next]')) {state.page++; draw(); return;}
      const tb = e.target.closest('[data-toolbar]');
      if (tb) {runAction(tool, toolbarActions[Number(tb.dataset.toolbar)], null, { onDone: () => (toolbarActions[Number(tb.dataset.toolbar)].refresh === 'all' ? refreshAll() : load()) }); return;}
      const tr = e.target.closest('tr[data-i]');
      if (!tr) {return;}
      const row = body._rows[Number(tr.dataset.i)];
      const more = e.target.closest('[data-more]');
      if (more) {
        e.stopPropagation();
        openMenu(more, more.dataset.more.split(',').map((ix) => {
          const a = rowActions[Number(ix)];
          return { label: a.label, danger: a.variant === 'danger', action: () => runAction(tool, a, row, { onDone: () => (a.refresh === 'all' ? refreshAll() : load()) }) };
        }));
        return;
      }
      const ra = e.target.closest('[data-ra]');
      if (ra) {
        e.stopPropagation();
        const a = rowActions[Number(ra.dataset.ra)];
        runAction(tool, a, row, { onDone: () => (a.refresh === 'all' ? refreshAll() : load()) });
        return;
      }
      if (s.detail !== false) {showDetail(tool, s, row, user, load);}
    });
    await load();
  },

  async chart(el, s, tool) {
    el.innerHTML = `<div class="card ms-section"><div class="card-header"><div class="card-title">${esc(s.title || '')}</div>${s.description ? `<div class="card-subtitle">${esc(s.description)}</div>` : ''}</div><div class="card-body"><div class="ms-chart" style="height:${s.height || 280}px"></div></div></div>`;
    const data = getPath(await toolApi(tool.id, s.source, { query: s.params }), s.path) || [];
    const rows = Array.isArray(data) ? data : Object.entries(data).map(([k, v]) => ({ [s.x || 'key']: k, value: v }));
    const fmtName = s.format || 'number';
    await drawChart(el.querySelector('.ms-chart'), {
      kind: s.chart || 'line',
      labels: rows.map((r) => String(getPath(r, s.x))),
      series: (s.series || [{ key: 'value', label: s.title }]).map((se) => ({ name: se.label ?? humanize(se.key), data: rows.map((r) => Number(getPath(r, se.key) ?? 0)) })),
      valueFormat: (v) => h(`<span>${fmt(v, fmtName)}</span>`).textContent
    });
  },

  // Inline form or button that calls the tool and shows the answer in place.
  async action(el, s, tool, user, refreshAll) {
    if (!allowed(s, user)) {el.innerHTML = ''; return;}
    const fields = s.fields || [];
    el.innerHTML = `
      <div class="card ms-section">
        <div class="card-header"><div><div class="card-title">${esc(s.title || s.label)}</div>${s.description ? `<div class="card-subtitle">${esc(s.description)}</div>` : ''}</div></div>
        <div class="card-body">
          ${fields.length ? formHtml(fields) : ''}
          <div class="ms-form-actions"><button class="btn ${s.variant === 'danger' ? 'btn-danger' : 'btn-primary'}" data-run>${esc(s.submitLabel || s.label || 'Run')}</button></div>
          <div data-out style="margin-top:16px"></div>
        </div>
      </div>`;
    const out = el.querySelector('[data-out]');
    if (fields.some((f) => f.optionsSource)) {await loadOptions(el, fields, (path, query) => toolApi(tool.id, path, { query }));}
    el.querySelector('[data-run]').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const { values, missing } = readForm(el, fields);
      if (missing.length) {showToast(`Required: ${missing.join(', ')}`, { variant: 'error' }); return;}
      
      btn.setAttribute('aria-busy', 'true'); btn.disabled = true;
      out.innerHTML = '<span class="spinner spinner-sm"></span> Working…';
      try {
        const method = (s.method || 'POST').toUpperCase();
        const toQuery = s.fieldsIn === 'query' || method === 'GET';
        const res = await toolApi(tool.id, template(s.path, values), {
          method, query: { ...(s.params || {}), ...(toQuery ? values : {}) },
          body: method === 'GET' ? undefined : (toQuery ? deepFill(s.body || {}, values) : { ...deepFill(s.body || {}, values), ...values })
        });
        const data = getPath(res, s.resultPath);
        out.innerHTML = s.result === 'json'
          ? `<pre class="ms-json">${esc(JSON.stringify(data, null, 2))}</pre>`
          : s.result === 'toast' ? '' : `<div class="ms-text">${prettyValue(data)}</div>`;
        if (s.result === 'toast') {showToast(s.successMessage ? fill(s.successMessage, res || {}) : `${s.label || s.title} ✓`, { variant: 'success', duration: 8000 });}
        if (s.refresh === 'all') {refreshAll();}
      } catch (e) { out.innerHTML = errorBox(e.message); }
      btn.removeAttribute('aria-busy'); btn.disabled = false;
    });
  },

  async text(el, s, tool) {
    const data = s.source ? getPath(await toolApi(tool.id, s.source, { query: s.params }), s.path) : s.text;
    el.innerHTML = `<div class="card ms-section"><div class="card-header"><div class="card-title">${esc(s.title || '')}</div></div><div class="card-body ms-text">${prettyValue(data)}</div></div>`;
  },

  async json(el, s, tool) {
    const data = getPath(await toolApi(tool.id, s.source, { query: s.params }), s.path);
    el.innerHTML = `<div class="card ms-section"><div class="card-header"><div class="card-title">${esc(s.title || '')}</div></div><div class="card-body"><pre class="ms-json">${esc(JSON.stringify(data, null, 2))}</pre></div></div>`;
  },

  async downloads(el, s, tool) {
    el.innerHTML = `<div class="card ms-section"><div class="card-header"><div><div class="card-title">${esc(s.title || 'Downloads')}</div>${s.description ? `<div class="card-subtitle">${esc(s.description)}</div>` : ''}</div></div>
      <div class="card-body ms-gap">${(s.links || []).map((l) => `<a class="btn btn-outline btn-sm" href="/api/tools/${encodeURIComponent(tool.id)}/api${esc(l.path)}" download>${esc(l.label)}</a>`).join('')}</div></div>`;
  },

  async markdown(el, s) {
    el.innerHTML = `<div class="card ms-section"><div class="card-body ms-text">${esc(s.text || '')}</div></div>`;
  }
};

export async function renderSection(el, s, tool, user, refreshAll) {
  const fn = SECTIONS[s.type];
  if (!fn) {el.innerHTML = errorBox(`Unknown section type “${s.type}” in ${tool.id} manifest`); return;}
  try { await fn(el, s, tool, user, refreshAll); } catch (e) {
    el.innerHTML = `<div class="card ms-section">${s.title ? `<div class="card-header"><div class="card-title">${esc(s.title)}</div></div>` : ''}${errorBox(e.message)}</div>`;
  }
}

/** Render a whole manifest page: sections stack, `row` groups sit side by side. */
export async function renderPage(container, page, tool, user) {
  container.innerHTML = '';
  const refreshAll = () => renderPage(container, page, tool, user);
  const jobs = [];
  for (const s of page.sections || []) {
    if (s.type === 'row') {
      const row = h(`<div class="row col-${Math.min(s.sections?.length || 2, 4)}"></div>`);
      container.appendChild(row);
      for (const inner of s.sections || []) {
        const cell = document.createElement('div');
        row.appendChild(cell);
        jobs.push(renderSection(cell, inner, tool, user, refreshAll));
      }
    } else {
      const el = document.createElement('div');
      container.appendChild(el);
      jobs.push(renderSection(el, s, tool, user, refreshAll));
    }
  }
  await Promise.all(jobs);
}

// ---------- detail modal ----------
export async function showDetail(tool, s, row, user, reload) {
  const d = s.detail || {};
  const m = showModal({ title: fill(d.title || s.title || 'Detail', row), size: 'lg', body: loading(), actions: [{ label: 'Close', variant: 'ghost' }] });
  let data = row;
  try {
    if (d.source) {data = await toolApi(tool.id, template(d.source, row));}
  } catch (e) { m.body.innerHTML = errorBox(e.message); return; }
  const blocks = d.blocks || [{ title: '', path: '' }];
  const actions = (s.rowActions || []).filter((a) => allowed(a, user) && visibleFor(a, row));
  m.body.innerHTML = `
    ${actions.length ? `<div class="ms-gap" style="margin-bottom:14px">${actions.map((a, i) => `<button class="btn btn-sm ${a.variant === 'primary' ? 'btn-primary' : a.variant === 'danger' ? 'btn-danger' : 'btn-outline'}" data-da="${i}">${esc(a.label)}</button>`).join('')}</div>` : ''}
    ${blocks.map((b) => {
      const v = getPath(data, b.path);
      const inner = b.format === 'text' ? `<div class="ms-text">${esc(v ?? '')}</div>` : b.format === 'json' ? `<pre class="ms-json">${esc(JSON.stringify(v, null, 2))}</pre>` : Array.isArray(v) ? `<div class="ms-text">${prettyValue(v)}</div>` : kvHtml(b.fields ? Object.fromEntries(b.fields.map((f) => [f, getPath(v, f)])) : v);
      return `${b.title ? `<h4 style="margin:16px 0 8px;font-size:13px">${esc(b.title)}</h4>` : ''}${inner}`;
    }).join('')}`;
  m.body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-da]');
    if (!b) {return;}
    m.close();
    const a = actions[Number(b.dataset.da)];
    runAction(tool, a, row, { onDone: reload });
  });
}
