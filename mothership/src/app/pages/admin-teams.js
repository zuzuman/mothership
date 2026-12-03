import { api } from '../api.js';
import { formModal } from '../forms.js';
import { showToast } from '../../v4/toast.js';
import { budgetBar, errorBox, esc, fmt, money } from '../util.js';

export default async function teams() {
  const root = document.getElementById('ms-root');
  document.getElementById('ms-actions').innerHTML = '<button class="btn btn-primary" id="add">Add team</button>';
  const edit = (t) => formModal({
    title: t ? `Edit ${t.name}` : 'Add team',
    fields: [
      ...(t ? [] : [{ key: 'id', label: 'Team id', required: true, help: 'lowercase, e.g. legal or customer_success' }]),
      { key: 'name', label: 'Name', required: true },
      { key: 'monthly_budget_usd', label: 'Monthly AI budget (USD)', type: 'number', min: 0, required: true, help: 'Alerts fire at 80%. New tool keys for this team inherit it.' }
    ],
    values: t || { monthly_budget_usd: 50 },
    onSubmit: async (v) => { await api('/admin/teams', { method: 'POST', body: { id: t?.id ?? v.id, ...v } }); showToast('Team saved', { variant: 'success' }); load(); }
  });
  const load = async () => {
    let list;
    try { list = await api('/admin/teams'); } catch (e) { root.innerHTML = errorBox(e.message); return; }
    root.innerHTML = `<div class="card"><div class="card-header"><div><div class="card-title">Teams</div><div class="card-subtitle">Teams own tools, scope cost reporting, and carry a monthly AI budget</div></div></div>
      <div class="table-responsive"><table class="table"><thead><tr><th>Team</th><th>Id</th><th>Members</th><th>Spend this month</th><th>Budget</th><th style="width:22%">Used</th><th></th></tr></thead><tbody>
      ${list.map((t) => `<tr data-id="${esc(t.id)}"><td class="cell-strong">${esc(t.name)}</td><td class="cell-mono">${esc(t.id)}</td><td>${t.members}</td>
        <td>${fmt(t.spend_mtd, 'currency4')}</td><td>${money(t.monthly_budget_usd)}</td><td>${budgetBar(t.spend_mtd, t.monthly_budget_usd)}</td>
        <td style="text-align:end"><button class="btn btn-sm btn-outline" data-edit>Edit</button></td></tr>`).join('')}
      </tbody></table></div></div>`;
    root.onclick = (e) => { const b = e.target.closest('[data-edit]'); if (b) {edit(list.find((t) => t.id === b.closest('tr').dataset.id));} };
  };
  document.getElementById('add').addEventListener('click', () => edit(null));
  await load();
}
