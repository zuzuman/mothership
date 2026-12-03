// Today: one inbox of everything that needs a person, from every process the
// person can see. Left: folders and kinds. Middle: the queue. Right: the item.
// Keys: j/k move, 1-3 decide, x select, / search, b brief me.
//
// Laws of UX: opens on "Mine" with the next five first (Hick's Law, Choice Overload); every item has an owner and
// leads can reassign (Mental Model); "Urgent" holds only what the tools mark urgent by rule (Von Restorff);
// the list arrives 50 at a time and each kind on demand, so it stays under 400 ms (Doherty Threshold).
import { showToast } from '../../v4/toast.js';
import { esc, errorBox, params } from '../util.js';
import { briefing, bulk, loadWork } from '../views/actions.js';
import { mountReader } from '../views/reader.js';
import { byBadge, itemRowHtml, priorityChip } from '../views/render.js';

const FOLDERS = [
  { id: 'open', label: 'Open' }, { id: 'urgent', label: 'Urgent' }, { id: 'due', label: 'Due or late' }, { id: 'done', label: 'Decided' }
];
const PAGE = 50;
const NEXT = 5;
// A new key: everyone starts on "Mine" once, whatever the old page remembered.
const SCOPE_KEY = 'today.scope.v2';

export default async function today({ user }) {
  const root = document.getElementById('ms-root');
  const isAdmin = user.role === 'admin';
  const canAssign = user.role === 'admin' || user.role === 'lead';
  // ?process=FIN-1 (from the Processes page): only that process, everyone's items.
  const onlyProcess = params().get('process') || '';
  const st = {
    scope: onlyProcess ? 'all' : (localStorage.getItem(SCOPE_KEY) || 'mine'), folder: 'open', q: '', sel: null, checked: new Set(),
    data: null, items: [], total: 0, reader: null, process: onlyProcess, loading: false
  };
  document.getElementById('ms-title').textContent = `Good ${new Date().getHours() < 12 ? 'morning' : new Date().getHours() < 18 ? 'afternoon' : 'evening'}, ${user.name.split(' ')[0]}`;
  document.getElementById('ms-actions').innerHTML = `
    <div class="scope-toggle" role="group" aria-label="Whose work">${['mine', 'team', 'all'].map((s) => `<button data-scope="${s}" class="${st.scope === s ? 'active' : ''}" aria-pressed="${st.scope === s}">${s === 'mine' ? 'Mine' : s === 'team' ? 'My team' : 'Everyone'}</button>`).join('')}</div>
    <button class="btn btn-outline btn-sm" id="brief-btn" title="AI picks what to do first (b)">✦ Brief me</button>`;

  root.innerHTML = `
    <div id="briefing"></div>
    <div class="card" style="padding:0;overflow:hidden">
      <div class="inbox-layout today-layout">
        <aside class="inbox-sidebar" id="t-side"></aside>
        <div class="inbox-list-pane" style="display:flex;flex-direction:column;min-height:0">
          <div class="inbox-list-toolbar"><input class="inbox-search" id="t-q" placeholder="Search (/)" aria-label="Search"><label class="v-muted" style="font-size:12px" title="Select every item shown in the list"><input type="checkbox" id="t-all"> select shown</label></div>
          <div id="t-filter"></div>
          <div id="t-bulk"></div>
          <div class="inbox-list" id="t-list" role="listbox" aria-label="Work"></div>
        </div>
        <div class="inbox-reader" id="t-reader"><div class="empty-state inbox-reader-empty"><div class="empty-state-title">Loading your work…</div></div></div>
      </div>
    </div>
    <div class="v-muted" style="margin-top:8px;font-size:12px"><span class="v-kbd">j</span>/<span class="v-kbd">k</span> move · <span class="v-kbd">1</span>-<span class="v-kbd">3</span> decide · <span class="v-kbd">x</span> select · <span class="v-kbd">/</span> search · <span class="v-kbd">b</span> brief me</div>`;

  const $ = (id) => document.getElementById(id);
  const kindOf = (k) => st.data?.kinds.find((x) => x.kind === k);
  const scopeLabel = { mine: 'Mine', team: 'My team', all: 'Everyone' };

  function renderFilter() {
    const el = $('t-filter');
    if (!st.process) {el.innerHTML = ''; return;}
    const kinds = Object.keys(st.data?.counts?.byKind ?? {});
    const label = kinds.map((k) => kindOf(k)?.plural ?? k).join(', ') || st.process;
    el.innerHTML = `<div style="padding:8px 12px 0"><span class="filter-chip">Only: ${esc(label)} <span class="v-muted">(${esc(st.process)})</span><button data-clear-process aria-label="Show all processes" title="Show everything again">✕</button></span></div>`;
  }

  function renderSide() {
    const c = st.data?.counts ?? { open: 0, done: 0, urgent: 0, due: 0, byKind: {} };
    const n = { open: c.open, urgent: c.urgent ?? 0, due: c.due ?? 0, done: c.done };
    const byTeam = new Map();
    for (const k of st.data?.kinds ?? []) {
      const count = c.byKind?.[k.kind] ?? 0;
      if (!count || k.knowledge) {continue;}
      byTeam.set(k.team, [...(byTeam.get(k.team) ?? []), { k, c: count }]);
    }
    $('t-side').innerHTML = `${FOLDERS.map((f) => `<a href="#" class="inbox-folder${st.folder === f.id ? ' active' : ''}" data-folder="${f.id}"${f.id === 'urgent' ? ' title="Urgent by rule: an SLA due within the hour, a sensitive ticket, or a large amount late or due this week"' : ''}>${esc(f.label)}<span class="count">${n[f.id]}</span></a>`).join('')}
      ${[...byTeam].sort(([a], [b]) => Number(b === user.team) - Number(a === user.team)).map(([team, ks]) => { const sum = ks.reduce((t, x) => t + x.c, 0); const openIt = byTeam.size <= 2 || team === user.team || ks.some(({ k }) => st.folder === `kind:${k.kind}`); return `<details class="team-group"${openIt ? ' open' : ''}><summary class="team-label">${esc(team.replace('_', ' '))}<span class="count">${sum}</span></summary>${ks.map(({ k, c: count }) => `<a href="#" class="inbox-folder${st.folder === `kind:${k.kind}` ? ' active' : ''}" data-folder="kind:${esc(k.kind)}" title="${esc(k.help ?? '')}">${esc(k.plural)}<span class="count">${count}</span></a>`).join('')}</details>`; }).join('')}
      ${st.data?.errors?.length ? `<div class="alert alert-warning" style="margin:10px 4px;font-size:11.5px"><div class="alert-body">Not loaded: ${st.data.errors.map((e) => esc(e.tool)).join(', ')}</div></div>` : ''}`;
  }

  function emptyText() {
    if (st.q) {return ['Nothing matches', 'Try another search.'];}
    if (st.folder === 'done') {return ['Nothing decided yet', 'Decisions you make show up here.'];}
    if (st.scope === 'mine' && !st.process) {return ['Nothing waiting for you', 'Your team\'s work is one click away under "My team".'];}
    return ['Nothing waiting here', 'New work appears as the data changes.'];
  }

  function renderList() {
    const list = st.items;
    if (st.sel && !list.some((i) => i.id === st.sel)) {st.sel = list[0]?.id ?? null;}
    if (!st.sel && list.length) {st.sel = list[0].id;}
    const row = (i) => itemRowHtml(i, { kinds: st.data.kinds, asOf: st.data.asOf, selected: i.id === st.sel, checked: st.checked.has(i.id), showOwner: st.scope !== 'mine' });
    // The next five first, then the rest (Serial Position, Hick): only on the plain open queue.
    const split = st.folder === 'open' && !st.q && list.length > NEXT;
    const more = st.total - list.length;
    const [title, text] = emptyText();
    $('t-list').innerHTML = list.length
      ? (split ? `<div class="list-divider">Next up</div>${list.slice(0, NEXT).map(row).join('')}<div class="list-divider">Then <span class="v-muted">${st.total - NEXT}</span></div>${list.slice(NEXT).map(row).join('')}` : list.map(row).join(''))
        + (more > 0 ? `<div class="load-more"><button class="btn btn-outline btn-sm" data-more ${st.loading ? 'disabled' : ''}>${st.loading ? '<span class="spinner spinner-sm"></span> Loading…' : `Show ${Math.min(PAGE, more)} more`}</button><span class="v-muted">${list.length} of ${st.total}</span></div>` : '')
      : `<div class="empty-state"><div class="empty-state-title">${esc(title)}</div><div class="empty-state-text">${esc(text)}</div></div>`;
    renderBulk(list);
  }

  function renderBulk(list) {
    const ids = [...st.checked].filter((id) => list.some((i) => i.id === id));
    if (!ids.length) {$('t-bulk').innerHTML = ''; return;}
    // Actions every selected item shares (by id), so one click is safe for all.
    const items = list.filter((i) => ids.includes(i.id));
    const shared = items[0].actions.filter((a) => !a.sendsDraft && items.every((i) => i.actions.some((b) => b.id === a.id)));
    $('t-bulk').innerHTML = `<div class="bulk-bar"><strong>${ids.length} selected</strong>${shared.map((a) => `<button class="btn btn-sm ${a.variant === 'primary' ? 'btn-primary' : 'btn-outline'}" data-bulk="${esc(a.id)}" data-note="${a.needsNote ? 1 : 0}">${esc(a.label)}</button>`).join('')}
      ${!shared.length ? '<span class="v-muted">No action fits all of them. Drafts must be approved one by one.</span>' : ''}<span class="v-grow"></span><button class="btn btn-ghost btn-sm" data-bulk-clear>Clear</button></div>`;
  }

  function renderReader() {
    const item = st.items.find((i) => i.id === st.sel);
    if (!item) {$('t-reader').innerHTML = '<div class="empty-state inbox-reader-empty"><div class="empty-state-title">Pick something on the left</div></div>'; st.reader = null; return;}
    st.reader = mountReader($('t-reader'), item, {
      kinds: st.data.kinds, asOf: st.data.asOf, isAdmin, canAssign,
      onDecided: (_it, status) => {
        const idx = st.items.findIndex((i) => i.id === item.id);
        // After a reassignment the item may leave "Mine"; after a decision it leaves "Open". Move to the next one.
        st.sel = status === 'assigned' && st.scope !== 'mine' ? item.id : (st.items[idx + 1]?.id ?? st.items[idx - 1]?.id ?? null);
        load({ fresh: true, keep: true });
      }
    });
  }

  function renderAll() { renderFilter(); renderSide(); renderList(); renderReader(); renderProgress(); }

  // Goal gradient: how far through today's queue the person is, as a bar (decided today against what is left).
  // Money only where it means one thing: invoices to collect (adding renewal ARR, deal sizes and receipts together
  // gave a number nobody could use).
  function renderProgress() {
    const c = st.data?.counts;
    const pre = document.getElementById('ms-pretitle');
    if (!pre) {return;}
    const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
    if (!c || !(c.open || c.done)) { pre.textContent = 'Everything waiting for you, from every process'; return; }
    const today = c.doneToday ?? 0;
    const pct = today + c.open ? Math.round((100 * today) / (today + c.open)) : 0;
    pre.innerHTML = `<div class="vz-progress"><span>${esc(scopeLabel[st.scope])}:</span><strong>${today} decided today</strong>
      <span class="progress-thin" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Decided today against what is waiting"><span class="bar" style="display:block;width:${Math.max(pct, today ? 2 : 0)}%"></span></span>
      <span>${c.open} waiting${c.urgent ? ` · ${c.urgent} urgent` : ''}${c.toCollect ? ` · ${usd(c.toCollect)} to collect` : ''}${c.done > today ? ` · ${c.done} decided in all` : ''}${st.process ? ` · ${esc(st.process)} only` : ''}</span></div>`;
  }

  // The server filters, counts and pages (GET /views/work): 50 items at a time.
  async function fetchPage(offset, limit, fresh) {
    return loadWork({ view: 'today', scope: st.scope, folder: st.folder, q: st.q, process: st.process, offset, limit, ...(fresh ? { fresh: 1 } : {}) });
  }

  let seq = 0;
  async function load({ fresh = false, keep = false } = {}) {
    const mine = ++seq;
    // keep: reload as many as are shown now (after a decision), so the person stays where they were.
    const limit = keep ? Math.max(PAGE, st.items.length) : PAGE;
    try {
      const data = await fetchPage(0, limit, fresh);
      if (mine !== seq) {return;}
      st.data = data; st.items = data.items; st.total = data.total;
      if (!keep) {st.sel = null;}
      renderAll();
    } catch (e) {
      if (mine !== seq) {return;}
      root.insertAdjacentHTML('afterbegin', errorBox(`Could not load work: ${e.message}`));
    }
  }

  async function loadMore() {
    if (st.loading || st.items.length >= st.total) {return;}
    st.loading = true; renderList();
    const mine = seq;
    try {
      const data = await fetchPage(st.items.length, PAGE, false);
      if (mine !== seq) {return;}
      const seen = new Set(st.items.map((i) => i.id));
      st.items = [...st.items, ...data.items.filter((i) => !seen.has(i.id))]; st.total = data.total; st.data.counts = data.counts;
    } catch (e) { showToast(`Could not load more: ${e.message}`, { variant: 'error' }); }
    st.loading = false; renderList(); renderSide();
  }

  async function brief() {
    const el = $('briefing');
    // Brief on what is on screen (the process filter, scope and the items loaded), not everything.
    const open = st.items.filter((i) => i.open).slice(0, 60);
    el.innerHTML = '<div class="card briefing" style="margin-bottom:14px"><div class="card-body"><span class="spinner spinner-sm"></span> Reading your queue…</div></div>';
    try {
      const b = await briefing(open, st.data?.asOf);
      const title = (id) => open.find((i) => i.id === id);
      el.innerHTML = `<div class="card briefing" style="margin-bottom:14px"><div class="card-body">
        <div class="v-row"><strong>${esc(b.headline)}</strong><span class="v-grow"></span>${byBadge(b.written_by)}<button class="btn btn-ghost btn-sm" data-close-brief aria-label="Close briefing">✕</button></div>
        <ol>${b.first.map((f) => `<li data-goto="${esc(f.id)}">${priorityChip(title(f.id)?.priority ?? 'normal')} <strong>${esc(title(f.id)?.title ?? f.id)}</strong>: ${esc(f.why)}</li>`).join('')}</ol>
        ${b.can_wait?.length || b.watch?.length ? `<details class="brief-more"><summary>Can wait (${b.can_wait?.length ?? 0}) and to watch (${b.watch?.length ?? 0})</summary>
          ${b.can_wait?.length ? `<div class="v-muted"><strong>Can wait:</strong> ${b.can_wait.map(esc).join(' · ')}</div>` : ''}
          ${b.watch?.length ? `<div class="v-muted"><strong>Watch:</strong> ${b.watch.map(esc).join(' · ')}</div>` : ''}</details>` : ''}</div></div>`;
    } catch (e) { el.innerHTML = errorBox(e.message); }
  }

  // ---------- events ----------
  document.getElementById('ms-actions').addEventListener('click', (e) => {
    const s = e.target.closest('[data-scope]');
    if (s) {
      st.scope = s.dataset.scope; localStorage.setItem(SCOPE_KEY, st.scope);
      document.querySelectorAll('[data-scope]').forEach((b) => { b.classList.toggle('active', b === s); b.setAttribute('aria-pressed', String(b === s)); });
      st.checked.clear(); load();
    }
    if (e.target.closest('#brief-btn')) {brief();}
  });
  $('briefing').addEventListener('click', (e) => {
    if (e.target.closest('[data-close-brief]')) {$('briefing').innerHTML = '';}
    const g = e.target.closest('[data-goto]');
    if (g) { st.sel = g.dataset.goto; renderList(); renderReader(); }
  });
  $('t-filter').addEventListener('click', (e) => {
    if (!e.target.closest('[data-clear-process]')) {return;}
    st.process = ''; const u = new URL(location.href); u.searchParams.delete('process'); history.replaceState(null, '', u); load();
  });
  $('t-side').addEventListener('click', (e) => { const f = e.target.closest('[data-folder]'); if (!f) {return;} e.preventDefault(); st.folder = f.dataset.folder; st.checked.clear(); load(); });
  let typing;
  $('t-q').addEventListener('input', (e) => { clearTimeout(typing); typing = setTimeout(() => { st.q = e.target.value.trim(); load(); }, 250); });
  $('t-all').addEventListener('change', (e) => { st.checked = e.target.checked ? new Set(st.items.filter((i) => i.open).map((i) => i.id)) : new Set(); renderList(); });
  $('t-list').addEventListener('click', (e) => {
    if (e.target.closest('[data-more]')) { loadMore(); return; }
    const cb = e.target.closest('[data-check]');
    if (cb) { cb.checked ? st.checked.add(cb.dataset.check) : st.checked.delete(cb.dataset.check); renderBulk(st.items); return; }
    const row = e.target.closest('[data-id]');
    if (row) { st.sel = row.dataset.id; renderList(); renderReader(); }
  });
  $('t-bulk').addEventListener('click', async (e) => {
    if (e.target.closest('[data-bulk-clear]')) { st.checked.clear(); renderList(); return; }
    const b = e.target.closest('[data-bulk]');
    if (!b) {return;}
    let note = '';
    if (b.dataset.note === '1') { note = window.prompt('Reason (saved with every selected item):') ?? ''; if (!note.trim()) {return;} }
    const ids = [...st.checked];
    if (!window.confirm(`${b.textContent.trim()} for ${ids.length} item(s)?`)) {return;}
    const r = await bulk(ids, b.dataset.bulk, note).catch((err) => ({ done: 0, failed: [{ error: err.message }] }));
    showToast(`${r.done} done${r.failed.length ? `, ${r.failed.length} failed: ${r.failed[0].error}` : ''}`, { variant: r.failed.length ? 'warning' : 'success' });
    st.checked.clear(); load({ fresh: true, keep: true });
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) {return;}
    const list = st.items;
    const idx = list.findIndex((i) => i.id === st.sel);
    if (e.key === 'j' || e.key === 'ArrowDown') {
      if (idx === list.length - 1 && list.length < st.total) {loadMore();}
      st.sel = list[Math.min(idx + 1, list.length - 1)]?.id ?? st.sel; renderList(); renderReader(); scrollSel(); e.preventDefault();
    } else if (e.key === 'k' || e.key === 'ArrowUp') { st.sel = list[Math.max(idx - 1, 0)]?.id ?? st.sel; renderList(); renderReader(); scrollSel(); e.preventDefault(); }
    else if (e.key === 'x' && st.sel) { st.checked.has(st.sel) ? st.checked.delete(st.sel) : st.checked.add(st.sel); renderList(); }
    else if (e.key === '/') { $('t-q').focus(); e.preventDefault(); }
    else if (e.key === 'b') {brief();}
    else if (['1', '2', '3'].includes(e.key)) {st.reader?.key(e.key);}
  });
  const scrollSel = () => document.querySelector('#t-list .inbox-item.selected')?.scrollIntoView({ block: 'nearest' });

  await load();
}
