// Manifest/admin form fields: one schema drives rendering and value reading.
// Field: { key, label, type: text|email|password|textarea|number|select|multiselect|boolean|date|file,
//          options: [{value,label,amount?,suggested?}] | ['a','b'], default, required, help, placeholder, min, max, step, full,
//          optionsSource (tool path the options come from), optionsParams ({ query param: other field key }),
//          sum ({ label, format }: multiselect only, a running total of the ticked options' amounts), accept (file) }
import { esc } from './util.js';

const money = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const sumText = (group) => {
  const el = group.querySelector('[data-ms-sum]');
  if (!el) {return;}
  const ticked = [...group.querySelectorAll('input[type=checkbox]:checked')];
  const total = ticked.reduce((t, i) => t + (Number(i.dataset.amount) || 0), 0);
  el.textContent = `${el.dataset.label}: ${el.dataset.format === 'currency' ? money(total) : total} (${ticked.length} ticked)`;
};
// Once per page: files are read when chosen (text, or base64 for binary files such as .xlsx); totals follow the ticks.
if (typeof document !== 'undefined' && !window.__msFormEvents) {
  window.__msFormEvents = true;
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && el.type === 'file' && el.dataset.msFile !== undefined) {
      const f = el.files?.[0];
      if (!f) { el._msFile = null; return; }
      if (f.size > 10 * 1024 * 1024) { el._msFile = { error: 'File is larger than 10 MB' }; return; }
      const binary = !/\.(csv|tsv|txt|json|md)$/i.test(f.name) && !/^text\//.test(f.type);
      el._msFile = { name: f.name, reading: true };
      const r = new FileReader();
      r.onload = () => { el._msFile = binary ? { name: f.name, type: f.type, size: f.size, base64: String(r.result).split(',')[1] ?? '' } : { name: f.name, type: f.type, size: f.size, text: String(r.result) }; };
      r.onerror = () => { el._msFile = { error: 'Could not read the file' }; };
      if (binary) {r.readAsDataURL(f);} else {r.readAsText(f);}
    }
    if (el instanceof HTMLInputElement && el.type === 'checkbox') {
      const g = el.closest('[data-type="multiselect"]');
      if (g) {sumText(g);}
    }
  });
}

const opts = (options = []) => options.map((o) => (typeof o === 'object' ? o : { value: o, label: o }));

export function fieldHtml(f, value) {
  const id = `f-${f.key}-${Math.random().toString(36).slice(2, 7)}`;
  const v = value !== undefined ? value : f.default;
  const req = f.required ? ' required' : '';
  const label = `<label class="form-label" for="${id}">${esc(f.label ?? f.key)}${f.required ? ' <span class="required">*</span>' : ''}</label>`;
  const help = f.help ? `<div class="form-help">${esc(f.help)}</div>` : '';
  const wrap = (inner) => `<div class="form-group${f.full || f.type === 'textarea' ? ' full' : ''}" data-field="${esc(f.key)}" data-type="${esc(f.type || 'text')}">${inner}${help}</div>`;
  const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';
  switch (f.type) {
    case 'textarea':
      return wrap(`${label}<textarea id="${id}" class="form-control" rows="${f.rows || 4}"${ph}${req}>${esc(v ?? '')}</textarea>`);
    case 'select':
      return wrap(`${label}<select id="${id}" class="form-control"${req}>${f.required ? '' : '<option value="">—</option>'}${opts(f.options).map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(v ?? '') ? ' selected' : ''}>${esc(o.label ?? o.value)}</option>`).join('')}</select>`);
    case 'file':
      return wrap(`${label}<input id="${id}" type="file" class="form-control" data-ms-file${f.accept ? ` accept="${esc(f.accept)}"` : ''}${req}>`);
    case 'multiselect': {
      // No value yet: tick what the options suggest (e.g. the team's usual tools).
      const set = new Set(Array.isArray(v) && v.length ? v.map(String) : opts(f.options).filter((o) => o.suggested).map((o) => String(o.value)));
      const sum = f.sum ? (() => { const total = opts(f.options).filter((o) => set.has(String(o.value))).reduce((t, o) => t + (Number(o.amount) || 0), 0); return `<div class="form-help" data-ms-sum data-label="${esc(f.sum.label || 'Total')}" data-format="${esc(f.sum.format || '')}" style="font-weight:600;margin-top:6px">${esc(f.sum.label || 'Total')}: ${f.sum.format === 'currency' ? money(total) : total} (${set.size} ticked)</div>`; })() : '';
      return wrap(`${label}<div class="ms-gap" id="${id}">${opts(f.options).map((o) => `<label class="form-check"><input type="checkbox" value="${esc(o.value)}"${o.amount != null ? ` data-amount="${esc(o.amount)}"` : ''}${set.has(String(o.value)) ? ' checked' : ''}> ${esc(o.label ?? o.value)}</label>`).join('') || '<span class="form-help">Nothing to choose from yet</span>'}</div>${sum}`);
    }
    case '__multiselect_old': {
      const set = new Set(Array.isArray(v) ? v.map(String) : []);
      return wrap(`${label}<div class="ms-gap" id="${id}">${opts(f.options).map((o) => `<label class="form-check"><input type="checkbox" value="${esc(o.value)}"${set.has(String(o.value)) ? ' checked' : ''}> ${esc(o.label ?? o.value)}</label>`).join('') || '<span class="ms-muted">No options</span>'}</div>`);
    }
    case 'boolean':
      return wrap(`<label class="form-check" style="margin-top:22px"><input id="${id}" type="checkbox"${v ? ' checked' : ''}> ${esc(f.label ?? f.key)}</label>`);
    case 'number':
      return wrap(`${label}<input id="${id}" type="number" class="form-control" value="${esc(v ?? '')}"${f.min != null ? ` min="${f.min}"` : ''}${f.max != null ? ` max="${f.max}"` : ''} step="${f.step ?? 'any'}"${ph}${req}>`);
    default:
      return wrap(`${label}<input id="${id}" type="${['email', 'password', 'date', 'url'].includes(f.type) ? f.type : 'text'}" class="form-control" value="${esc(v ?? '')}"${ph}${req} autocomplete="off">`);
  }
}

export function formHtml(fields, values = {}) {
  return `<div class="ms-form">${fields.map((f) => fieldHtml(f, values[f.key])).join('')}</div>`;
}

/** Read values back. Returns { values, missing: [labels] }. */
export function readForm(root, fields) {
  const values = {};
  const missing = [];
  for (const f of fields) {
    const g = root.querySelector(`[data-field="${CSS.escape(f.key)}"]`);
    if (!g) {continue;}
    let v;
    if (f.type === 'boolean') {v = g.querySelector('input').checked;}
    else if (f.type === 'file') {
      const el = g.querySelector('input');
      v = el._msFile && !el._msFile.reading && !el._msFile.error ? el._msFile : null;
      if (el._msFile?.reading) {missing.push(`${f.label ?? f.key} (still reading the file: try again in a second)`);}
      if (el._msFile?.error) {missing.push(`${f.label ?? f.key}: ${el._msFile.error}`);}
    }
    else if (f.type === 'multiselect') {v = [...g.querySelectorAll('input:checked')].map((i) => i.value);}
    else {
      const el = g.querySelector('input,select,textarea');
      v = el.value;
      if (f.type === 'number') {v = v === '' ? null : Number(v);}
      if (typeof v === 'string') {v = v.trim();}
    }
    if (f.required && (v === '' || v === null || (Array.isArray(v) && !v.length))) {missing.push(f.label ?? f.key);}
    values[f.key] = v;
  }
  return { values, missing };
}

/** Modal with a form; onSubmit(values) may throw to keep the modal open. */
export async function formModal({ title, description, fields, values = {}, submitLabel = 'Save', variant = 'primary', size = 'md', onSubmit }) {
  const { showModal } = await import('../v4/modal.js');
  const { showToast } = await import('../v4/toast.js');
  return showModal({
    title, size,
    body: `${description ? `<p class="ms-muted" style="margin:0 0 12px;font-size:13px;line-height:1.55">${description}</p>` : ''}${formHtml(fields, values)}`,
    actions: [
      { label: 'Cancel', variant: 'ghost' },
      {
        label: submitLabel, variant, closeOnAction: false,
        action: async ({ body, close }) => {
          const { values: v, missing } = readForm(body, fields);
          if (missing.length) {showToast(`Required: ${missing.join(', ')}`, { variant: 'error' }); return;}
          try { const keepOpen = await onSubmit(v, body); if (!keepOpen) {close();} } catch (e) { showToast(e.message, { variant: 'error', duration: 5000 }); }
        }
      }
    ]
  });
}

/**
 * Options from the tool (field.optionsSource), with query params taken from other fields (field.optionsParams),
 * reloaded when those fields change. Call after the form is in the DOM; returns once the first load is done.
 */
export async function loadOptions(root, fields, fetchOptions) {
  const dynamic = fields.filter((f) => f.optionsSource);
  const load = async (f) => {
    const query = {};
    for (const [param, key] of Object.entries(f.optionsParams || {})) {
      const g = root.querySelector(`[data-field="${CSS.escape(key)}"]`);
      const el = g?.querySelector('input,select,textarea');
      if (el?.value) {query[param] = el.value;}
    }
    try { f.options = await fetchOptions(f.optionsSource, query); } catch { f.options = []; }
    const g = root.querySelector(`[data-field="${CSS.escape(f.key)}"]`);
    if (!g) {return;}
    const keep = f.type === 'select' ? g.querySelector('select')?.value : undefined;
    g.outerHTML = fieldHtml(f, keep || undefined);
  };
  await Promise.all(dynamic.map(load));
  for (const f of dynamic) {
    for (const key of Object.values(f.optionsParams || {})) {
      root.querySelector(`[data-field="${CSS.escape(key)}"]`)?.addEventListener('change', () => { load(f); });
    }
  }
}
