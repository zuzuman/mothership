// Customers: every account with what each team needs at a glance.
import { api } from '../api.js';
import { esc, errorBox, fmt } from '../util.js';

const COLS = [
  { key: 'name', label: 'Customer' }, { key: 'plan', label: 'Plan' }, { key: 'acv', label: 'ARR', format: 'currency', num: true },
  { key: 'health', label: 'Health', num: true }, { key: 'renewal_date', label: 'Renews', format: 'date' }, { key: 'overdue', label: 'Overdue inv.', num: true },
  { key: 'open_tickets', label: 'Open tickets', num: true }, { key: 'seat_use', label: 'Seat use', format: 'percent', num: true }, { key: 'owner', label: 'Owner' },
];

export default async function customers() {
  const root = document.getElementById('ms-root');
  const st = { q: '', band: '', status: 'active', flag: '', sort: 'acv', dir: -1 };
  let rows = [];
  root.innerHTML = '<div class="card"><div class="card-body"><span class="spinner spinner-sm"></span> Loading customers…</div></div>';
  try { rows = await api('/views/customers'); } catch (e) { root.innerHTML = errorBox(e.message); return; }

  function view() {
    const q = st.q.toLowerCase();
    return rows.filter((r) => (!st.status || r.status === st.status) && (!st.band || r.band === st.band) && (!q || `${r.name} ${r.owner} ${r.customer_id}`.toLowerCase().includes(q))
      && (!st.flag || (st.flag === 'overdue' && r.overdue) || (st.flag === 'complaint' && r.complaint) || (st.flag === 'renewing' && r.renewal_date && r.renewal_date <= addDays(90))))
      .sort((a, b) => { const x = a[st.sort], y = b[st.sort]; return (x === y ? 0 : x === null || x === undefined ? 1 : y === null || y === undefined ? -1 : x > y ? 1 : -1) * st.dir; });
  }
  const addDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
  const bandChip = (r) => (r.band ? `<span class="chip chip-${r.band === 'red' ? 'red' : r.band === 'amber' ? 'yellow' : 'green'}">${r.health}</span>` : '<span class="v-muted">—</span>');

  function render() {
    const list = view();
    const arr = list.reduce((s, r) => s + (r.acv ?? 0), 0);
    root.innerHTML = `
      <div class="card"><div class="card-body">
        <div class="v-row" style="margin-bottom:10px">
          <input class="form-control form-control-sm" style="max-width:260px" id="c-q" placeholder="Search name, owner, id" value="${esc(st.q)}">
          <select class="form-control form-control-sm" style="max-width:140px" id="c-status"><option value="">All</option><option value="active" ${st.status === 'active' ? 'selected' : ''}>Active</option><option value="churned" ${st.status === 'churned' ? 'selected' : ''}>Churned</option></select>
          <select class="form-control form-control-sm" style="max-width:150px" id="c-band"><option value="">Any health</option>${['red', 'amber', 'green'].map((b) => `<option ${st.band === b ? 'selected' : ''}>${b}</option>`).join('')}</select>
          <select class="form-control form-control-sm" style="max-width:190px" id="c-flag"><option value="">No filter</option><option value="overdue" ${st.flag === 'overdue' ? 'selected' : ''}>Has overdue invoices</option><option value="complaint" ${st.flag === 'complaint' ? 'selected' : ''}>Open complaint</option><option value="renewing" ${st.flag === 'renewing' ? 'selected' : ''}>Renews in 90 days</option></select>
          <span class="v-grow"></span><span class="v-muted">${list.length} customers · ${fmt(arr, 'currency')} ARR</span>
        </div>
        <div class="v-scroll" style="max-height:calc(100vh - 290px)"><table class="v-table"><thead><tr>${COLS.map((c) => `<th class="${c.num ? 'num' : ''}" data-sort="${c.key}" style="cursor:pointer">${esc(c.label)}${st.sort === c.key ? (st.dir < 0 ? ' ↓' : ' ↑') : ''}</th>`).join('')}</tr></thead>
        <tbody>${list.slice(0, 600).map((r) => `<tr data-id="${esc(r.customer_id)}" style="cursor:pointer">${COLS.map((c) => `<td class="${c.num ? 'num' : ''}">${c.key === 'name' ? `<strong>${esc(r.name)}</strong>${r.complaint ? ' <span class="chip chip-red">complaint</span>' : ''}` : c.key === 'health' ? bandChip(r) : c.key === 'overdue' ? (r.overdue ? `<span class="tone-red">${r.overdue}</span>` : '0') : fmt(r[c.key], c.format)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
      </div></div>`;
    root.querySelector('#c-q').addEventListener('input', (e) => { st.q = e.target.value; const pos = e.target.selectionStart; render(); const n = root.querySelector('#c-q'); n.focus(); n.setSelectionRange(pos, pos); });
    for (const [id, key] of [['c-status', 'status'], ['c-band', 'band'], ['c-flag', 'flag']]) {root.querySelector(`#${id}`).addEventListener('change', (e) => { st[key] = e.target.value; render(); });}
  }
  root.addEventListener('click', (e) => {
    const th = e.target.closest('[data-sort]');
    if (th) { st.dir = st.sort === th.dataset.sort ? -st.dir : -1; st.sort = th.dataset.sort; render(); return; }
    const tr = e.target.closest('tr[data-id]');
    if (tr) {window.location.href = `customer.html?id=${encodeURIComponent(tr.dataset.id)}`;}
  });
  render();
}
