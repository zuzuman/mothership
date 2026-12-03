// Tool registry: register by URL, enable/disable, ownership, sharing,
// role limits, manifest refresh, settings push, LLM key rotation, removal.
import { api } from '../api.js';
import { formModal } from '../forms.js';
import { showToast } from '../../v4/toast.js';
import { chip, dot, emptyState, errorBox, esc, relative } from '../util.js';

export default async function registry() {
  const root = document.getElementById('ms-root');
  document.getElementById('ms-actions').innerHTML = '<button class="btn btn-primary" id="add">Register tool</button>';
  let teams = [];
  const load = async () => {
    let list;
    try { [list, teams] = await Promise.all([api('/admin/tools'), api('/admin/teams')]); } catch (e) { root.innerHTML = errorBox(e.message); return; }
    root.innerHTML = `
      <div class="alert alert-info" style="margin-bottom:16px"><div class="alert-body">Tools are API-only services. Start one that follows <b>TOOL_CONTRACT.md</b>, then register its URL here (or set <span class="ms-mono">TOOL_URL_&lt;NAME&gt;</span> in the environment). The mothership reads its manifest, renders its screens, issues it an LLM key and pushes its settings.</div></div>
      ${list.length ? list.map(card).join('') : `<div class="card">${emptyState('No tools registered')}</div>`}`;
  };
  const card = (t) => `
    <div class="card ms-section" data-id="${esc(t.id)}">
      <div class="card-header">
        <div><div class="card-title">${dot(t.online)}${esc(t.name)} <span class="ms-muted ms-mono" style="font-weight:400">${esc(t.id)}</span></div>
          <div class="card-subtitle">${esc(t.url)} · ${t.source === 'env' ? 'from environment' : 'registered manually'}${t.version ? ` · v${esc(t.version)}` : ''}</div></div>
        <div class="ms-gap ms-right">
          ${t.enabled ? chip('enabled', 'green') : chip('disabled', 'red')}
          ${t.processId ? chip(t.processId, 'primary') : ''}
        </div>
      </div>
      <div class="card-body">
        ${t.lastError ? `<div class="alert alert-error" style="margin-bottom:12px"><div class="alert-body">${esc(t.lastError)}</div></div>` : ''}
        <dl class="ms-kv">
          <dt>Owning team</dt><dd>${esc(t.team)}</dd>
          <dt>Shared with</dt><dd>${t.grantedTeams.length ? t.grantedTeams.map((g) => chip(g, 'blue')).join(' ') : '<span class="ms-muted">only the owning team</span>'}</dd>
          <dt>Roles allowed</dt><dd>${t.allowedRoles.map((r) => chip(r)).join(' ')}</dd>
          <dt>LLM access</dt><dd>${t.llm.enabled ? (t.llm.provisioned ? `${chip('scoped key issued', 'green')} <span class="ms-mono ms-muted">${esc(t.llm.keyAlias)}</span>` : chip('no key yet: check LiteLLM master key', 'yellow')) : '<span class="ms-muted">not used</span>'}</dd>
          <dt>Settings</dt><dd>v${t.configVersion}${t.syncedAt ? ` · pushed ${esc(relative(t.syncedAt))}` : ' · never pushed'}${t.health?.platform ? ` · tool reports v${esc(t.health.platform.config_version)}` : ''}</dd>
          <dt>Last seen</dt><dd>${t.lastSeenAt ? esc(relative(t.lastSeenAt)) : 'never'}</dd>
        </dl>
      </div>
      <div class="card-footer ms-gap">
        <a class="btn btn-sm btn-primary" href="processes.html?tool=${encodeURIComponent(t.id)}">Processes</a>
        <button class="btn btn-sm btn-outline" data-act="access">Access…</button>
        <button class="btn btn-sm btn-outline" data-act="refresh">Reload manifest</button>
        <button class="btn btn-sm btn-outline" data-act="sync">Push settings</button>
        ${t.llm.enabled ? '<button class="btn btn-sm btn-outline" data-act="rotate">Rotate LLM key</button>' : ''}
        <button class="btn btn-sm btn-outline" data-act="toggle">${t.enabled ? 'Disable' : 'Enable'}</button>
        <button class="btn btn-sm btn-danger ms-right" data-act="remove">Remove</button>
      </div>
    </div>`;

  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) {return;}
    const id = b.closest('[data-id]').dataset.id;
    const list = await api('/admin/tools');
    const t = list.find((x) => x.id === id);
    const act = b.dataset.act;
    const run = async (fn, ok) => { try { await fn(); showToast(ok, { variant: 'success' }); load(); } catch (err) { showToast(err.message, { variant: 'error', duration: 5000 }); } };
    if (act === 'refresh') {return run(() => api(`/admin/tools/${id}/refresh`, { method: 'POST' }), 'Manifest reloaded');}
    if (act === 'sync') {return run(() => api(`/admin/tools/${id}/sync`, { method: 'POST' }), 'Settings pushed');}
    if (act === 'toggle') {return run(() => api(`/admin/tools/${id}`, { method: 'PATCH', body: { enabled: !t.enabled } }), t.enabled ? 'Tool disabled for everyone but admins' : 'Tool enabled');}
    if (act === 'rotate') {
      return formModal({ title: `Rotate LLM key for ${t.name}?`, description: 'A new scoped key is issued and pushed to the tool; the old one is blocked. In-flight requests may fail once.', fields: [], submitLabel: 'Rotate', variant: 'danger',
        onSubmit: () => run(() => api(`/admin/tools/${id}/rotate-key`, { method: 'POST' }), 'Key rotated') });
    }
    if (act === 'remove') {
      return formModal({ title: `Remove ${t.name}?`, description: `It disappears from every user's sidebar and its LLM key is blocked. ${t.source === 'env' ? 'It is configured in the environment, so it will re-register on the next poll unless you remove TOOL_URL_* too.' : ''}`, fields: [], submitLabel: 'Remove', variant: 'danger',
        onSubmit: () => run(() => api(`/admin/tools/${id}`, { method: 'DELETE' }), 'Tool removed') });
    }
    if (act === 'access') {
      return formModal({
        title: `Access to ${t.name}`,
        description: 'The owning team always has access. Share with other teams, and limit which roles may open it.',
        fields: [
          { key: 'team', label: 'Owning team', type: 'select', required: true, options: teams.map((x) => ({ value: x.id, label: x.name })) },
          { key: 'allowed_roles', label: 'Roles allowed', type: 'multiselect', options: ['admin', 'lead', 'member'], full: true },
          { key: 'shared', label: 'Also shared with', type: 'multiselect', options: teams.filter((x) => x.id !== t.team).map((x) => ({ value: x.id, label: x.name })), full: true }
        ],
        values: { team: t.team, allowed_roles: t.allowedRoles, shared: t.grantedTeams },
        onSubmit: async (v) => {
          await api(`/admin/tools/${id}`, { method: 'PATCH', body: { team: v.team, allowed_roles: v.allowed_roles } });
          const before = new Set(t.grantedTeams), after = new Set(v.shared);
          for (const g of after) {if (!before.has(g)) {await api(`/admin/tools/${id}/access/${g}`, { method: 'POST' });}}
          for (const g of before) {if (!after.has(g)) {await api(`/admin/tools/${id}/access/${g}`, { method: 'DELETE' });}}
          showToast('Access updated', { variant: 'success' }); load();
        }
      });
    }
  });
  document.getElementById('add').addEventListener('click', () => formModal({
    title: 'Register a tool', submitLabel: 'Register',
    description: 'The mothership fetches <span class="ms-mono">/manifest</span> from this URL, validates it, and starts health checks. Use the address the mothership can reach (inside Docker: the service name).',
    fields: [{ key: 'url', label: 'Base URL', required: true, placeholder: 'http://my-tool:4300', full: true }],
    onSubmit: async (v) => { const r = await api('/admin/tools', { method: 'POST', body: v }); showToast(`Registered ${r.name}`, { variant: 'success' }); load(); }
  }));
  await load();
}
