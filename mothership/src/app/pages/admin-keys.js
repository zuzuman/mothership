import { api } from '../api.js';
import { formModal } from '../forms.js';
import { showModal } from '../../v4/modal.js';
import { showToast } from '../../v4/toast.js';
import { chip, emptyState, errorBox, esc, fmt, money } from '../util.js';

export default async function keys() {
  const root = document.getElementById('ms-root');
  document.getElementById('ms-actions').innerHTML = '<button class="btn btn-primary" id="add">Create key</button>';
  let list = [], teams = [], models = [];
  const load = async () => {
    try { [list, teams, models] = await Promise.all([api('/admin/keys'), api('/admin/teams'), api('/admin/models')]); } catch (e) { root.innerHTML = errorBox(e.message); return; }
    root.innerHTML = `<div class="card"><div class="card-header"><div><div class="card-title">Virtual keys on the LLM proxy</div><div class="card-subtitle">Tool keys (alias <span class="ms-mono">tool:*</span>) are issued and rotated automatically. Every key carries team and process tags so spend is attributed.</div></div>
      <div class="ms-filters ms-right"><input class="form-control" id="q" placeholder="Filter…"></div></div>
      ${list.length ? `<div class="table-responsive"><table class="table"><thead><tr><th>Alias</th><th>Team</th><th>Process</th><th>Models</th><th>Spend</th><th>Budget</th><th>Status</th><th>Created</th><th></th></tr></thead><tbody>
      ${list.map((k, i) => `<tr data-i="${i}" data-s="${esc(JSON.stringify([k.key_alias, k.metadata]).toLowerCase())}">
        <td class="cell-strong">${esc(k.key_alias || '(no alias)')}</td><td>${esc(k.metadata.team || '—')}</td><td>${esc(k.metadata.process || '—')}</td>
        <td>${k.models.length ? k.models.map((m) => chip(m)).join(' ') : '<span class="ms-muted">all</span>'}</td>
        <td>${fmt(k.spend, 'currency4')}</td><td>${k.max_budget != null ? money(k.max_budget) : '<span class="ms-muted">none</span>'}</td>
        <td>${k.blocked ? '<span class="status status-red">blocked</span>' : '<span class="status status-green">active</span>'}</td>
        <td>${fmt(k.created_at, 'date')}</td>
        <td style="text-align:end;white-space:nowrap"><button class="btn btn-sm btn-outline" data-act="budget">Budget</button>
          <button class="btn btn-sm btn-outline" data-act="${k.blocked ? 'unblock' : 'block'}">${k.blocked ? 'Unblock' : 'Block'}</button>
          <button class="btn btn-sm btn-danger" data-act="delete">Delete</button></td></tr>`).join('')}
      </tbody></table></div>` : emptyState('No keys', 'Is the LLM proxy running and LITELLM_MASTER_KEY set?')}</div>`;
    root.querySelector('#q')?.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      root.querySelectorAll('tr[data-s]').forEach((tr) => { tr.hidden = q && !tr.dataset.s.includes(q); });
    });
  };
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) {return;}
    const k = list[Number(b.closest('tr').dataset.i)];
    const act = b.dataset.act;
    const body = { token: k.token, alias: k.key_alias };
    if (act === 'budget') {
      return formModal({ title: `Budget for ${k.key_alias}`, fields: [{ key: 'max_budget', label: 'Max budget, USD per 30 days', type: 'number', min: 0, help: 'Leave empty for no limit' }], values: { max_budget: k.max_budget },
        onSubmit: async (v) => { await api('/admin/keys/budget', { method: 'POST', body: { ...body, max_budget: v.max_budget } }); showToast('Budget updated', { variant: 'success' }); load(); } });
    }
    return formModal({
      title: `${act[0].toUpperCase()}${act.slice(1)} ${k.key_alias}?`,
      description: act === 'delete' ? 'The key stops working and is removed. Spend history is kept.' : act === 'block' ? 'Requests with this key are refused until it is unblocked.' : 'The key works again.',
      fields: [], submitLabel: act[0].toUpperCase() + act.slice(1), variant: act === 'unblock' ? 'primary' : 'danger',
      onSubmit: async () => { await api(`/admin/keys/${act}`, { method: 'POST', body }); showToast('Done', { variant: 'success' }); load(); }
    });
  });
  document.getElementById('add').addEventListener('click', () => formModal({
    title: 'Create a virtual key', submitLabel: 'Create key',
    description: 'For a person or an external script. Tools get their keys automatically.',
    fields: [
      { key: 'alias', label: 'Alias', required: true, placeholder: 'user:dana@company.local' },
      { key: 'team', label: 'Team', type: 'select', required: true, options: teams.map((t) => ({ value: t.id, label: t.name })) },
      { key: 'process', label: 'Process tag', placeholder: 'FIN-1', default: 'general' },
      { key: 'user', label: 'Person (email)', type: 'email', help: 'Blocked automatically when this user is deactivated' },
      { key: 'max_budget', label: 'Budget, USD per 30 days', type: 'number', min: 0 },
      { key: 'duration', label: 'Expires after', type: 'select', options: [{ value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }, { value: '90d', label: '90 days' }] },
      { key: 'models', label: 'Allowed models', type: 'multiselect', options: models.map((m) => m.model_name), full: true, help: 'None ticked = all models' }
    ],
    onSubmit: async (v) => {
      const r = await api('/admin/keys', { method: 'POST', body: { ...v, max_budget: v.max_budget ?? undefined, user: v.user || undefined, duration: v.duration || undefined } });
      showModal({ title: 'Key created', body: `<p class="ms-muted" style="margin:0 0 10px">Copy it now. It will not be shown again.</p><div class="ms-secret"><span style="flex:1">${esc(r.key)}</span><button class="btn btn-sm btn-outline" id="cp">Copy</button></div>`, actions: [{ label: 'Done', variant: 'primary' }] });
      document.getElementById('cp')?.addEventListener('click', () => navigator.clipboard.writeText(r.key).then(() => showToast('Copied', { variant: 'success' })));
      load();
    }
  }));
  await load();
}
