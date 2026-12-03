import { api } from '../api.js';
import { formHtml, readForm } from '../forms.js';
import { showToast } from '../../v4/toast.js';
import { chip, esc, initials } from '../util.js';

export default async function profile({ user, tools }) {
  const root = document.getElementById('ms-root');
  const fields = [
    { key: 'current', label: 'Current password', type: 'password', required: true },
    { key: 'next', label: 'New password', type: 'password', required: true, help: 'At least 8 characters' }
  ];
  root.innerHTML = `
    <div class="row col-2">
      <div class="card"><div class="card-body">
        <div class="ms-gap"><div class="avatar" style="width:48px;height:48px;border-radius:50%;background:var(--primary);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700">${esc(initials(user.name))}</div>
        <div><div class="cell-strong" style="font-size:16px">${esc(user.name)}</div><div class="ms-muted">${esc(user.title || '')}</div></div></div>
        <dl class="ms-kv" style="margin-top:16px"><dt>Email</dt><dd>${esc(user.email)}</dd><dt>Team</dt><dd>${esc(user.team)}</dd><dt>Role</dt><dd>${chip(user.role, 'primary')}</dd>
        <dt>Tools</dt><dd>${tools.map((t) => chip(t.name)).join(' ') || '—'}</dd></dl>
      </div></div>
      <div class="card"><div class="card-header"><div class="card-title">Change password</div></div><div class="card-body" id="pw">${formHtml(fields)}
        <div class="ms-form-actions"><button class="btn btn-primary" id="pw-save">Update password</button></div></div></div>
    </div>`;
  document.getElementById('pw-save').addEventListener('click', async () => {
    const box = document.getElementById('pw');
    const { values, missing } = readForm(box, fields);
    if (missing.length) {showToast('Fill in both fields', { variant: 'error' }); return;}
    try { await api('/me/password', { method: 'POST', body: values }); showToast('Password updated', { variant: 'success' }); box.querySelectorAll('input').forEach((i) => { i.value = ''; }); }
    catch (e) { showToast(e.message, { variant: 'error' }); }
  });
}
