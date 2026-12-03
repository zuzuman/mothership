import { api } from '../api.js';
import { formModal } from '../forms.js';
import { showToast } from '../../v4/toast.js';
import { chip, errorBox, esc, fmt, relative } from '../util.js';

export default async function users({ user: me }) {
  const root = document.getElementById('ms-root');
  document.getElementById('ms-actions').innerHTML = '<button class="btn btn-outline" id="import" title="Everyone in HR gets an account (switched off until you turn it on); people who left are switched off. Also runs by itself every hour.">Sync with HR now</button> <button class="btn btn-primary" id="add">Add user</button>';
  let teams = [];
  const roleOpts = ['admin', 'lead', 'member'];
  const load = async () => {
    let list, sync;
    try { [list, teams, sync] = await Promise.all([api('/admin/users'), api('/admin/teams'), api('/admin/users/sync').catch(() => null)]); } catch (e) { root.innerHTML = errorBox(e.message); return; }
    const fromHr = list.filter((u) => u.hr_id);
    const hrLine = sync && sync.people !== null && sync.people !== undefined
      ? `HR: ${sync.people} people · ${sync.with_account} with an account · ${fromHr.filter((u) => !u.active).length} switched off until you turn them on · last sync ${esc(relative(sync.at))}${sync.flagged?.length ? ` · ${sync.flagged.map(esc).join('; ')}` : ''}`
      : `${fromHr.length} accounts linked to HR. Press Sync with HR now to add everyone else.`;
    root.innerHTML = `<div class="card"><div class="card-header"><div><div class="card-title">${list.length} users</div><div class="card-subtitle">${hrLine}<br>Roles: admin manages the platform · lead manages their team's tools and settings · member uses tools</div></div></div>
      <div class="table-responsive"><table class="table"><thead><tr><th>Name</th><th>Email</th><th>Team</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead><tbody>
      ${list.map((u) => `<tr data-id="${u.id}">
        <td><div class="cell-strong">${esc(u.name)} ${u.hr_id ? chip('HR', 'blue') : ''}</div><div class="ms-muted" style="font-size:11.5px">${esc(u.title || '')}</div></td>
        <td>${esc(u.email)}</td><td>${esc(u.team)}</td>
        <td>${chip(u.role, u.role === 'admin' ? 'red' : u.role === 'lead' ? 'blue' : '')}</td>
        <td>${u.active ? '<span class="status status-green">active</span>' : '<span class="status status-red">deactivated</span>'}</td>
        <td>${u.last_login_at ? esc(relative(u.last_login_at)) : '<span class="ms-muted">never</span>'}</td>
        <td class="actions" style="text-align:end;white-space:nowrap">
          <button class="btn btn-sm btn-outline" data-act="edit">Edit</button>
          <button class="btn btn-sm btn-outline" data-act="pw">Reset password</button>
          ${u.id !== me.id ? `<button class="btn btn-sm ${u.active ? 'btn-danger' : 'btn-outline'}" data-act="toggle">${u.active ? 'Deactivate' : 'Reactivate'}</button>` : ''}
        </td></tr>`).join('')}
      </tbody></table></div></div>`;
    root.onclick = (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) {return;}
      const u = list.find((x) => String(x.id) === b.closest('tr').dataset.id);
      if (b.dataset.act === 'edit') {
        formModal({
          title: `Edit ${u.name}`,
          fields: [
            { key: 'name', label: 'Name', required: true }, { key: 'title', label: 'Job title' },
            { key: 'team', label: 'Team', type: 'select', required: true, options: teams.map((t) => ({ value: t.id, label: t.name })) },
            { key: 'role', label: 'Role', type: 'select', required: true, options: roleOpts, help: u.id === me.id ? 'You cannot demote yourself' : '' }
          ],
          values: u,
          onSubmit: async (v) => { await api(`/admin/users/${u.id}`, { method: 'PATCH', body: v }); showToast('User updated', { variant: 'success' }); load(); }
        });
      } else if (b.dataset.act === 'pw') {
        formModal({
          title: `Reset password for ${u.name}`, submitLabel: 'Set password',
          fields: [{ key: 'password', label: 'New password', type: 'text', required: true, help: 'At least 8 characters. Share it with the user securely.' }],
          onSubmit: async (v) => { await api(`/admin/users/${u.id}`, { method: 'PATCH', body: v }); showToast('Password reset', { variant: 'success' }); }
        });
      } else if (b.dataset.act === 'toggle') {
        formModal({
          title: u.active ? `Deactivate ${u.name}?` : `Reactivate ${u.name}?`,
          description: u.active ? 'They are signed out immediately, lose access to every tool, and any LLM keys issued to them are blocked. Their history stays in the audit log.' : 'They can sign in again with their existing password.',
          fields: [], submitLabel: u.active ? 'Deactivate' : 'Reactivate', variant: u.active ? 'danger' : 'primary',
          onSubmit: async () => {
            const r = await api(`/admin/users/${u.id}`, { method: 'PATCH', body: { active: !u.active } });
            showToast(u.active ? `Deactivated${r.keys_blocked ? ` · ${r.keys_blocked} key(s) blocked` : ''}` : 'Reactivated', { variant: 'success' });
            load();
          }
        });
      }
    };
  };
  document.getElementById('import').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.setAttribute('aria-busy', 'true'); btn.disabled = true;
    try {
      const r = await api('/admin/users/sync', { method: 'POST', body: {} });
      showToast(`${r.people} people in HR: ${r.created.length} new account(s), switched off until you turn them on${r.switched_off.length ? `; ${r.switched_off.length} who left switched off` : ''}${r.linked ? `; ${r.linked} linked` : ''}`, { variant: 'success', duration: 9000 });
      await load();
    } catch (e) { showToast(e.message, { variant: 'error', duration: 6000 }); }
    btn.removeAttribute('aria-busy'); btn.disabled = false;
  });
  document.getElementById('add').addEventListener('click', () => formModal({
    title: 'Add user', submitLabel: 'Create user',
    fields: [
      { key: 'name', label: 'Name', required: true }, { key: 'email', label: 'Email', type: 'email', required: true },
      { key: 'title', label: 'Job title' },
      { key: 'team', label: 'Team', type: 'select', required: true, options: teams.map((t) => ({ value: t.id, label: t.name })) },
      { key: 'role', label: 'Role', type: 'select', required: true, options: roleOpts, default: 'member' },
      { key: 'password', label: 'Initial password', type: 'text', required: true, help: 'At least 8 characters' }
    ],
    onSubmit: async (v) => { await api('/admin/users', { method: 'POST', body: v }); showToast('User created', { variant: 'success' }); load(); }
  }));
  await load();
  void fmt;
}
