// Boards: one kanban per process family (collections, cash, pipeline,
// renewals, leads, support). Columns are computed by the engines from the
// evidence, so cards are not dragged: open one to decide.
import { esc, errorBox, fmt, params } from '../util.js';
import { loadKinds, loadWork } from '../views/actions.js';
import { openDrawer } from '../views/drawer.js';
import { cardHtml, lanesOf } from '../views/render.js';
import { funnelHtml, weeksHtml } from '../views/visuals.js';

export default async function board({ user }) {
  const root = document.getElementById('ms-root');
  const id = params().get('id') || 'collections';
  // opened: folded lanes (spam, students, vendors on the Leads board) the person opened to check.
  const st = { scope: user.role === 'admin' ? 'all' : 'team', showDone: false, q: '', opened: new Set() };
  let data;

  async function load() {
    const kinds = await loadKinds();
    const kind = kinds.find((k) => k.board?.id === id);
    if (!kind) { root.innerHTML = errorBox(`No board called "${id}" (or you cannot see it).`); return; }
    document.getElementById('ms-title').textContent = kind.board.title;
    document.getElementById('ms-pretitle').textContent = kind.help;
    document.title = `${kind.board.title} · Boards`;
    data = await loadWork({ kind: kind.kind, scope: st.scope });
    data.kind = kind;
    render();
  }

  function render() {
    const kind = data.kind;
    const q = st.q.toLowerCase();
    const items = data.items.filter((i) => (st.showDone || i.open) && (!q || `${i.title} ${i.summary}`.toLowerCase().includes(q)));
    const lanes = lanesOf(items, kind.board);
    // Lanes that need no decision fold to a chip with their count (Hick's Law); the rest are columns.
    const shown = lanes.filter((l) => !l.fold || st.opened.has(l.id));
    const folded = lanes.filter((l) => l.fold && !st.opened.has(l.id) && l.items.length);
    const total = (l) => l.items.reduce((s, i) => s + (Number(i.amount) || 0), 0);
    const dot = (l) => `var(--${l.tone === 'yellow' ? 'orange' : l.tone || 'text-muted'})`;
    // A picture over the lanes: the pipeline as a funnel, renewals as weeks (Common Region).
    const header = kind.board.header === 'funnel' ? funnelHtml(lanes) : kind.board.header === 'weeks' ? weeksHtml(lanes, data.asOf) : '';
    root.innerHTML = `
      <div class="v-row" style="margin-bottom:12px"><input class="form-control form-control-sm" style="max-width:280px" id="b-q" placeholder="Search cards" value="${esc(st.q)}">
        <label class="v-muted" style="font-size:12.5px"><input type="checkbox" id="b-done" ${st.showDone ? 'checked' : ''}> show decided</label>
        <span class="v-grow"></span><span class="v-muted">${items.length} cards</span></div>
      ${header}
      ${folded.length ? `<div class="kanban-folded-lanes" title="Cards here need no decision from this team; open a lane to check them"><span>Folded:</span>${folded.map((l) => `<button class="lane-chip" data-open-lane="${esc(l.id)}"><span class="dot" style="background:${dot(l)}"></span>${esc(l.label)} <b>${l.items.length}</b></button>`).join('')}</div>` : ''}
      <div class="board-wrap"><div class="kanban-board" style="grid-template-columns:repeat(${shown.length}, minmax(260px,1fr))">${shown.map((l) => `
        <section class="kanban-column"><header class="kanban-column-head"><span class="dot" style="background:${dot(l)}"></span><span class="title">${esc(l.label)}</span><span class="count">${l.items.length}</span>${l.fold ? `<button class="btn btn-ghost btn-sm lane-toggle" data-fold-lane="${esc(l.id)}" title="Fold this lane back to a chip">Fold</button>` : ''}</header>
          ${total(l) && kind.board.header !== 'funnel' ? `<div class="v-muted" style="font-size:11.5px;padding:0 12px 6px">${fmt(total(l), 'currency')}</div>` : ''}
          <div class="kanban-column-body">${l.items.slice(0, 80).map((i) => cardHtml(i, { asOf: data.asOf })).join('') || '<div class="v-muted" style="padding:10px;font-size:12px">Empty</div>'}${l.items.length > 80 ? `<div class="v-muted" style="padding:8px">+${l.items.length - 80} more: search to narrow</div>` : ''}</div>
        </section>`).join('')}</div></div>`;
    root.querySelector('#b-q').addEventListener('input', (e) => { st.q = e.target.value; const pos = e.target.selectionStart; render(); const n = root.querySelector('#b-q'); n.focus(); n.setSelectionRange(pos, pos); });
    root.querySelector('#b-done').addEventListener('change', (e) => { st.showDone = e.target.checked; render(); });
  }

  root.addEventListener('click', (e) => {
    const o = e.target.closest('[data-open-lane]');
    if (o) { st.opened.add(o.dataset.openLane); render(); return; }
    const f = e.target.closest('[data-fold-lane]');
    if (f) { st.opened.delete(f.dataset.foldLane); render(); return; }
    const c = e.target.closest('.kanban-card');
    if (!c) {return;}
    const item = data.items.find((i) => i.id === c.dataset.id);
    if (item) {openDrawer(item, { kinds: data.kinds, asOf: data.asOf, isAdmin: user.role === 'admin', onDecided: load });}
  });
  root.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.closest('.kanban-card')) {e.target.click();} });
  try { await load(); } catch (e) { root.innerHTML = errorBox(e.message); }
}
