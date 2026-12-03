// One customer: everything every team knows, the open work, and "ask".
import { api, toolApi } from '../api.js';
import { esc, errorBox, fmt, params } from '../util.js';
import { mountSeries } from '../views/charts.js';
import { openDrawer } from '../views/drawer.js';
import { byBadge, customerAnswerHtml, dueHtml, healthHtml, nextStepsHtml, panelHtml, priorityChip } from '../views/render.js';

export default async function customer({ user }) {
  const root = document.getElementById('ms-root');
  const id = params().get('id');
  root.innerHTML = '<div class="card"><div class="card-body"><span class="spinner spinner-sm"></span> Gathering everything we know…</div></div>';
  let d;
  async function load() { d = await api(`/views/customers/${encodeURIComponent(id)}`); render(); }
  try { await load(); } catch (e) { root.innerHTML = errorBox(e.message); return; }

  function render() {
    const h = d.header;
    document.getElementById('ms-title').textContent = h.name;
    document.getElementById('ms-pretitle').textContent = `${h.customer_id} · ${h.industry} · ${h.region}`;
    document.title = `${h.name} · Customers`;
    const days = h.renewal_date ? Math.round((Date.parse(h.renewal_date) - Date.parse(d.asOf)) / 86400000) : null;
    const open = d.items.filter((i) => i.open);
    const hd = h.health_detail;
    const quiet = hd && hd.band !== 'green' ? 'No task is in anyone\'s queue for this account yet. The next steps above are what the rules suggest.' : 'Nothing open.';
    root.innerHTML = `
      <div class="card" style="margin-bottom:16px"><div class="card-body"><div class="cust-head">
        ${h.health === null ? `<span class="chip chip-red">${esc(h.status)}</span>` : ''}
        <div class="stat"><div class="k">Plan</div><div class="v">${esc(h.plan)} · ${esc(h.seats)} seats</div></div>
        <div class="stat"><div class="k">ARR</div><div class="v">${fmt(h.acv, 'currency')}</div></div>
        <div class="stat"><div class="k">Renews</div><div class="v ${days !== null && days <= 60 ? 'tone-yellow' : ''}">${esc(h.renewal_date || '—')}${days !== null ? ` <span class="v-muted" style="font-size:12px">(${days} days)</span>` : ''}</div></div>
        <div class="stat"><div class="k">Owner</div><div class="v">${esc(h.owner)}</div></div>
        <div class="stat"><div class="k">Unpaid</div><div class="v ${h.overdue ? 'tone-red' : ''}">${fmt(h.unpaid, 'currency')}${h.overdue ? ` <span style="font-size:12px">(${h.overdue} overdue)</span>` : ''}</div></div>
        <div class="stat"><div class="k">Open tickets</div><div class="v ${h.complaint ? 'tone-red' : ''}">${h.open_tickets}${h.complaint ? ' · complaint' : ''}</div></div>
        <div class="stat"><div class="k">Seat use</div><div class="v">${fmt(h.seat_use, 'percent')}</div></div>
      </div></div></div>

      ${hd ? `<div class="card health-card band-${esc(hd.band)}" style="margin-bottom:16px"><div class="card-body">${healthHtml(hd)}</div></div>
      <div class="card" style="margin-bottom:16px"><div class="card-header"><h3 class="card-title">Next steps (${hd.next_steps.length})</h3><span class="v-muted" style="font-size:11px">from the rules · nothing is sent from here</span></div><div class="card-body">${nextStepsHtml(hd.next_steps, d.asOf)}</div></div>` : ''}

      <div class="card" style="margin-bottom:16px"><div class="card-body">
        <form class="ask-box" id="ask"><input class="form-control" name="q" placeholder="Ask about ${esc(h.name)}: e.g. 'Is it safe to chase them this week?'" aria-label="Question"><button class="btn btn-primary">✦ Ask</button></form>
        <div id="answer"></div>
      </div></div>

      <div class="card work-strip" style="margin-bottom:16px"><div class="card-header"><h3 class="card-title">Open work on this account (${open.length})</h3></div><div class="card-body">
        ${open.length ? open.map((i) => `<div class="item" data-item="${esc(i.id)}">${priorityChip(i.priority)}<span class="v-muted" style="min-width:150px">${esc(d.kinds.find((k) => k.kind === i.kind)?.label ?? i.kind)}</span><span class="title v-grow">${esc(i.title)}</span>${dueHtml(i.due, d.asOf)}</div>`).join('') : `<span class="v-muted">${quiet}</span>`}
      </div></div>

      ${d.hidden ? `<div class="alert alert-info" style="margin-bottom:12px"><div class="alert-body">${esc(d.hidden)}</div></div>` : ''}
      <div class="panel-grid">${d.panels.map(panelHtml).join('')}</div>`;
    mountSeries(root);
    root.querySelector('#ask').addEventListener('submit', ask);
  }

  async function ask(e) {
    e.preventDefault();
    const q = e.target.q.value.trim();
    const out = root.querySelector('#answer');
    out.innerHTML = '<div style="margin-top:10px"><span class="spinner spinner-sm"></span> Reading the record…</div>';
    try {
      const r = await toolApi('assistant', `/assist/customer/${encodeURIComponent(id)}`, { method: 'POST', body: { question: q } });
      out.innerHTML = `<div style="margin-top:10px">${customerAnswerHtml(r)}<div style="margin-top:6px">${byBadge(r.written_by)}</div></div>`;
    } catch (err) { out.innerHTML = errorBox(err.message); }
  }

  root.addEventListener('click', (e) => {
    const it = e.target.closest('[data-item]');
    if (!it) {return;}
    const item = d.items.find((i) => i.id === it.dataset.item);
    if (item) {openDrawer(item, { kinds: d.kinds, asOf: d.asOf, isAdmin: user.role === 'admin', onDecided: load });}
  });
}
