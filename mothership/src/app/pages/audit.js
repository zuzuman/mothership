import { api } from '../api.js';
import { errorBox, esc, fmt, emptyState } from '../util.js';

export default async function audit() {
  const root = document.getElementById('ms-root');
  const state = { offset: 0, limit: 50, actor: '', action: '', target: '' };
  root.innerHTML = `<div class="card"><div class="card-header"><div class="card-title">Every sign-in, admin change and tool write</div>
    <div class="ms-filters ms-right"><input class="form-control" data-f="actor" placeholder="Who"><input class="form-control" data-f="action" placeholder="Action, e.g. tool.post"><input class="form-control" data-f="target" placeholder="Target"></div></div><div id="a-body"></div></div>`;
  const body = document.getElementById('a-body');
  const load = async () => {
    let d;
    try { d = await api('/admin/audit', { query: state }); } catch (e) { body.innerHTML = errorBox(e.message); return; }
    if (!d.rows.length) {body.innerHTML = emptyState('No matching events'); return;}
    body.innerHTML = `<div class="table-responsive"><table class="table"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>
      ${d.rows.map((r) => `<tr><td style="white-space:nowrap">${fmt(r.created_at, 'datetime')}</td><td>${esc(r.actor_email)}</td><td class="cell-mono">${esc(r.action)}</td><td class="cell-mono">${esc(r.target)}</td><td><span class="truncate ms-mono" style="display:block;max-width:420px" title="${esc(JSON.stringify(r.details))}">${esc(JSON.stringify(r.details))}</span></td></tr>`).join('')}
      </tbody></table></div>
      <div class="ms-pager"><span>${d.total} events</span><span class="ms-gap"><button class="btn btn-sm btn-ghost" data-p="-1" ${state.offset === 0 ? 'disabled' : ''}>‹ Newer</button><button class="btn btn-sm btn-ghost" data-p="1" ${state.offset + state.limit >= d.total ? 'disabled' : ''}>Older ›</button></span></div>`;
  };
  let t;
  root.addEventListener('input', (e) => {
    const f = e.target.closest('[data-f]');
    if (!f) {return;}
    clearTimeout(t);
    t = setTimeout(() => { state[f.dataset.f] = f.value; state.offset = 0; load(); }, 250);
  });
  root.addEventListener('click', (e) => {
    const p = e.target.closest('[data-p]');
    if (p) {state.offset = Math.max(0, state.offset + Number(p.dataset.p) * state.limit); load();}
  });
  await load();
}
