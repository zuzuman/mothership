// Knowledge: help articles to fix or write, battlecards, content gaps.
// Same work items and reader as Today, shown as cards.
import { esc, errorBox } from '../util.js';
import { loadWork } from '../views/actions.js';
import { openDrawer } from '../views/drawer.js';
import { priorityChip } from '../views/render.js';
import { rankHtml } from '../views/visuals.js';

// What ranks a kind's items (Pareto: the biggest first): its parts picture (a content gap's mentions by source), or
// one of its facts. Kinds with neither stay cards (battlecards: six products, read side by side).
const MEASURE = { 'article-fix': ['Views (30 days)', 'views'], 'article-gap': ['Tickets', 'tickets'] };
function rankRow(i, kind) {
  const parts = (i.visual ?? []).find((v) => v?.type === 'parts');
  if (parts) {return { id: i.id, title: i.title.replace(/^Write about:\s*/, ''), total: parts.segments.reduce((t, x) => t + (Number(x.value) || 0), 0), unit: 'mentions', segs: parts.segments, chip: i.open ? '' : '<span class="chip chip-green">decided</span>' };}
  const m = MEASURE[kind];
  const f = m && (i.facts ?? []).find((x) => x.label === m[0] && typeof x.value === 'number');
  // Out-of-date articles: dark when the tool is sure (a "high confidence" tag), light when it is probably so.
  const sure = (i.tags ?? []).includes('high confidence');
  const seg = kind === 'article-fix' ? { label: sure ? 'Sure it is out of date' : 'Probably out of date', tone: sure ? 'primary' : 'muted' } : { label: m?.[1], tone: '' };
  return f ? { id: i.id, title: i.title, total: f.value, unit: m[1], segs: [{ ...seg, value: f.value }], chip: i.open ? '' : '<span class="chip chip-green">decided</span>' } : null;
}

export default async function knowledge({ user }) {
  const root = document.getElementById('ms-root');
  let data;
  const st = { kind: '', showDone: false };
  async function load() { data = await loadWork({ view: 'knowledge', scope: 'all' }); render(); }
  function render() {
    const kinds = data.kinds.filter((k) => k.knowledge && data.items.some((i) => i.kind === k.kind));
    const items = data.items.filter((i) => (st.showDone || i.open) && (!st.kind || i.kind === st.kind));
    root.innerHTML = `
      <div class="v-row" style="margin-bottom:14px">${[{ kind: '', plural: 'Everything' }, ...kinds].map((k) => `<button class="btn btn-sm ${st.kind === k.kind ? 'btn-primary' : 'btn-outline'}" data-kind="${esc(k.kind)}">${esc(k.plural)} <span class="v-muted">${data.items.filter((i) => i.open && (!k.kind || i.kind === k.kind)).length}</span></button>`).join('')}
        <span class="v-grow"></span><label class="v-muted" style="font-size:12.5px"><input type="checkbox" id="k-done" ${st.showDone ? 'checked' : ''}> show decided</label></div>
      ${kinds.filter((k) => !st.kind || k.kind === st.kind).map((k) => {
        const mine = items.filter((i) => i.kind === k.kind);
        const ranked = mine.map((i) => rankRow(i, k.kind));
        // A ranked list when every item has a measure; otherwise the cards.
        if (mine.length && ranked.every(Boolean)) {return `<h2 class="insight-topic">${esc(k.plural)}</h2><div class="v-muted" style="margin:-6px 0 10px">${esc(k.help)} Biggest first; open a row to decide.</div>
          <div class="card" style="margin-bottom:18px"><div class="card-body">${rankHtml(ranked)}</div></div>`;}
        return `<h2 class="insight-topic">${esc(k.plural)}</h2><div class="v-muted" style="margin:-6px 0 10px">${esc(k.help)}</div>
        <div class="know-grid">${mine.map((i) => `<div class="card know-card" data-id="${esc(i.id)}" tabindex="0"><div class="card-body">
          <div class="v-row"><span class="kind">${esc(k.label)}</span><span class="v-grow"></span>${i.open ? priorityChip(i.priority) : `<span class="chip chip-green">${esc(i.decision?.status)}</span>`}</div>
          <div style="font-weight:600;margin:6px 0 4px">${esc(i.title)}</div><div class="v-muted" style="font-size:12.5px">${esc(i.summary)}</div>
          ${i.reasons?.[0] ? `<div style="font-size:12px;margin-top:6px">${esc(i.reasons[0])}</div>` : ''}</div></div>`).join('') || '<span class="v-muted">Nothing here.</span>'}</div>`;
      }).join('')}`;
    root.querySelector('#k-done').addEventListener('change', (e) => { st.showDone = e.target.checked; render(); });
  }
  root.addEventListener('click', (e) => {
    const k = e.target.closest('[data-kind]');
    if (k) { st.kind = k.dataset.kind; render(); return; }
    const c = e.target.closest('.know-card, .gap-row');
    if (c) { const item = data.items.find((i) => i.id === c.dataset.id); if (item) {openDrawer(item, { kinds: data.kinds, asOf: data.asOf, isAdmin: user.role === 'admin', onDecided: load });} }
  });
  root.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('.gap-row')) { e.preventDefault(); e.target.click(); } });
  try { await load(); } catch (e) { root.innerHTML = errorBox(e.message); }
}
