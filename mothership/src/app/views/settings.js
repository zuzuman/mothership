// Settings for one team's tool, in a side panel (leads and admins).
// Replaces the old "Settings" tab on the engine pages: settings now open from
// the Processes page, next to the processes they change.
import { api } from '../api.js';
import { formHtml, readForm } from '../forms.js';
import { showToast } from '../../v4/toast.js';
import { errorBox, esc, relative } from '../util.js';

let panel;
function ensurePanel() {
  if (panel) {return panel;}
  panel = document.createElement('aside');
  panel.className = 'board-drawer settings-drawer';
  panel.setAttribute('aria-label', 'Settings');
  panel.setAttribute('role', 'dialog');
  panel.innerHTML = '<button class="btn btn-ghost btn-sm close" aria-label="Close settings">✕</button><div class="drawer-body"></div>';
  document.body.appendChild(panel);
  panel.querySelector('.close').addEventListener('click', closeSettings);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') {closeSettings();} });
  return panel;
}
export function closeSettings() { panel?.classList.remove('open'); }

/**
 * @param {{id:string, name:string}} tool
 * @param {string[]} processIds only show the settings of these processes (plus the tool's general ones)
 * @param {{names?: Record<string,string>, focus?: string}} [opts] names: process names for the headings. focus: opened
 *   from one process (its details on the Processes page): its own settings first, the ones for every process folded.
 */
export async function openSettings(tool, processIds = [], opts = {}) {
  const p = ensurePanel();
  const body = p.querySelector('.drawer-body');
  body.innerHTML = '<div class="settings-pane"><div class="v-muted"><span class="spinner spinner-sm"></span> Loading settings…</div></div>';
  p.classList.add('open');
  let cfg;
  try { cfg = await api(`/tools/${encodeURIComponent(tool.id)}/config`); } catch (e) { body.innerHTML = `<div class="settings-pane">${errorBox(e.message)}</div>`; return; }
  // Fields labelled "FIN-1: ..." by the engines belong to that process: shown under its name, and only for the chosen
  // processes. The others apply to every process of the tool. Labels show without the code.
  const procOf = (f) => /^([A-Z]+-\d+):/.exec(f.label ?? '')?.[1] ?? '';
  const fields = cfg.fields
    .filter((f) => { const id = procOf(f); return !id || !processIds.length || processIds.includes(id); })
    .map((f) => ({ ...(f.secret ? { ...f, type: 'password' } : f), proc: procOf(f), label: String(f.label ?? f.key).replace(/^[A-Z]+-\d+:\s*/, '').replace(/^./, (c) => c.toUpperCase()) }));
  const names = opts.names ?? {};
  const focus = opts.focus && processIds.includes(opts.focus) ? opts.focus : '';
  const own = [...new Set([...processIds, ...fields.map((f) => f.proc)].filter(Boolean))]
    .map((id) => ({ id, fields: fields.filter((f) => f.proc === id) })).filter((g) => g.fields.length);
  const general = fields.filter((f) => !f.proc);
  const everyTitle = `For every ${tool.name} process`;
  const group = (title, code, fs) => `<section class="settings-group"><h3>${esc(title)}${code ? ` <span class="proc-code">${esc(code)}</span>` : ''}</h3>${formHtml(fs, cfg.values)}</section>`;
  const ownHtml = own.map((g) => group(names[g.id] ?? g.id, g.id, g.fields)).join('');
  let groups;
  if (!focus) {groups = (general.length ? group(everyTitle, '', general) : '') + ownHtml;}
  else if (!own.length) {groups = `<p class="v-muted settings-none">${esc(names[focus] ?? focus)} has no settings of its own. These apply to every ${esc(tool.name)} process.</p>${general.length ? formHtml(general, cfg.values) : ''}`;}
  else {groups = ownHtml + (general.length ? `<details class="settings-group settings-more"><summary>${esc(everyTitle)} (${general.length})</summary>${formHtml(general, cfg.values)}</details>` : '');}
  body.innerHTML = `<div class="settings-pane">
    <h2>${esc(focus ? `${names[focus] ?? focus}: settings` : `${tool.name} settings`)}</h2>
    <p class="v-muted">Saved by the platform and applied to the ${esc(tool.name)} processes straight away.${cfg.syncedAt ? ` Last applied ${relative(cfg.syncedAt)}.` : ''}</p>
    <div id="cfg-form">${fields.length ? groups : '<p class="v-muted">These processes have no settings.</p>'}</div>
    ${fields.length ? '<div class="ms-form-actions"><button class="btn btn-primary" id="cfg-save">Save settings</button><button class="btn btn-ghost" id="cfg-cancel">Cancel</button></div>' : ''}
  </div>`;
  body.querySelector('#cfg-cancel')?.addEventListener('click', closeSettings);
  body.querySelector('#cfg-save')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const { values } = readForm(body.querySelector('#cfg-form'), fields);
    btn.disabled = true; btn.innerHTML = '<span class="spinner spinner-sm"></span> Saving…';
    try {
      const r = await api(`/tools/${encodeURIComponent(tool.id)}/config`, { method: 'PUT', body: values });
      if (!r.changed.length) {showToast('Nothing changed', { variant: 'info'});} else {showToast(r.synced ? `Saved ${r.changed.length} setting(s)` : `Saved, but the tool did not take it yet: ${r.syncError}`, { variant: r.synced ? 'success' : 'warning', duration: 5000 });}
      closeSettings();
    } catch (err) { showToast(err.message, { variant: 'error' }); btn.disabled = false; btn.textContent = 'Save settings'; }
  });
}
