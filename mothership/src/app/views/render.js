// Pure HTML renderers for the work-centred views. No DOM access here, so every
// function can be unit-tested (tests/views.test.js). Pages wire events.
import { esc, fmt, humanize } from '../util.js';
import { cardMeterHtml, visualHtml, visualsHtml } from './visuals.js';

export { cardMeterHtml, funnelHtml, visualHtml, visualsHtml } from './visuals.js';

const TONES = new Set(['green', 'red', 'yellow', 'blue', 'purple', 'muted', 'primary']);
const toneClass = (t) => (TONES.has(t) ? ` tone-${t}` : '');

export function priorityChip(p) {
  return `<span class="prio prio-${esc(p)}">${esc(p)}</span>`;
}

/** "due in 2 days", "3 days late", "today"; compared with the data's as-of date. */
export function dueLabel(due, asOf) {
  if (!due) {return { text: '', cls: '' };}
  const d = String(due).slice(0, 10);
  if (!asOf) {return { text: `due ${d}`, cls: '' };}
  const days = Math.round((Date.parse(d) - Date.parse(String(asOf).slice(0, 10))) / 86400000);
  if (Number.isNaN(days)) {return { text: `due ${esc(due)}`, cls: '' };}
  if (days < 0) {return { text: `${-days} day${days === -1 ? '' : 's'} late`, cls: 'late' };}
  if (days === 0) {return { text: `due today${String(due).length > 10 ? ` ${String(due).slice(11, 16)}` : ''}`, cls: 'today' };}
  if (days === 1) {return { text: 'due tomorrow', cls: 'today' };}
  return { text: `due in ${days} days`, cls: '' };
}
export function dueHtml(due, asOf) {
  const d = dueLabel(due, asOf);
  return d.text ? `<span class="due ${d.cls}" title="${esc(due)}">${esc(d.text)}</span>` : '';
}

export function factsHtml(facts = []) {
  // "Clara Underhill <clara@firm.com>": the name, then the address on its own line (no break in the middle of it).
  const person = (v) => { const m = /^([^<]+?)\s*<([^>]+)>$/.exec(String(v ?? '')); return m ? `${esc(m[1])}<div class="fact-email">${esc(m[2]).replace('@', '@<wbr>')}</div>` : null; };
  const val = (f) => (f.format === 'url' && /^https?:\/\//.test(String(f.value ?? '')) ? `<a href="${esc(f.value)}" target="_blank" rel="noopener noreferrer">${esc(String(f.value).replace(/^https?:\/\//, '').slice(0, 60))} ↗</a>` : person(f.value) ?? fmt(f.value, f.format === 'text' || f.format === 'url' ? undefined : f.format));
  return `<div class="facts">${facts.map((f) => `<div class="fact"><div class="k">${esc(f.label)}</div><div class="v${toneClass(f.tone)}">${val(f)}</div></div>`).join('')}</div>`;
}

export function listHtml(lines = []) {
  return lines.length ? `<ul class="reasons">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : '<span class="v-muted">—</span>';
}

const NUMERIC = new Set(['number', 'integer', 'currency', 'percent', 'pct', 'decimal', 'decimal1']);
export function tableHtml({ columns = [], rows = [], caption = '' } = {}, { max = 200 } = {}) {
  if (!rows.length) {return '<div class="v-muted">No rows.</div>';}
  const cols = columns.length ? columns : Object.keys(rows[0]).filter((k) => typeof rows[0][k] !== 'object').map((k) => ({ key: k, label: humanize(k) }));
  return `${caption ? `<div class="v-muted" style="margin-bottom:6px">${esc(caption)}</div>` : ''}
  <div class="v-scroll"><table class="v-table"><thead><tr>${cols.map((c) => `<th class="${NUMERIC.has(c.format) ? 'num' : ''}">${esc(c.label)}</th>`).join('')}</tr></thead>
  <tbody>${rows.slice(0, max).map((r) => `<tr>${cols.map((c) => `<td class="${NUMERIC.has(c.format) ? 'num' : ''}">${fmt(r[c.key], c.format)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
  ${rows.length > max ? `<div class="v-muted">Showing ${max} of ${rows.length}.</div>` : ''}`;
}

/** Change against last period, in the unit people read: percentage points, dollars or a count. */
export function changeText(t) {
  if (typeof t.prev !== 'number' || typeof t.value !== 'number') {return '';}
  const d = t.value - t.prev;
  const abs = Math.abs(d);
  const text = t.format === 'percent' ? `${(abs * 100).toFixed(1)} pts`
    : t.format === 'currency' ? (abs >= 1e6 ? `$${(abs / 1e6).toFixed(1)}M` : abs >= 1e3 ? `$${Math.round(abs / 1e3)}k` : `$${Math.round(abs)}`)
      : Number(abs.toFixed(1)).toLocaleString('en-US');
  // Nothing visible changed once rounded: say so instead of an arrow over "0.0".
  if (/^\$?0(\.0)?( pts|k)?$/.test(text)) {return 'no change';}
  return `${d > 0 ? '↑' : '↓'} ${text}`;
}
/** Off target: a target is set (a policy, a setting) and the value is on the wrong side of it. A tile's own `tone`
 *  is not used: colour on every worrying count is what made 27 tiles read alike. */
export const offTarget = (t) => typeof t.target === 'number' && typeof t.value === 'number' && (t.better === 'lower' ? t.value > t.target : t.value < t.target);

// The template's stat card (Gentelella .stat): label, value, change against last period, target. Only tiles off
// target get colour (Selective Attention, Von Restorff); the change arrows stay neutral.
export function kpiTilesHtml(tiles = []) {
  return `<div class="kpi-tiles">${tiles.map((t) => {
    const off = offTarget(t), change = changeText(t);
    const sub = [typeof t.prev === 'number' ? 'vs last month' : '', typeof t.target === 'number' ? `target ${fmt(t.target, t.format)}` : ''].filter(Boolean).join(' · ');
    return `<div class="kpi-stat${off ? ' off' : ''}"${t.hint ? ` title="${esc(t.hint)}"` : ''}><div class="stat"><div class="stat-content">
      <div class="stat-label">${esc(t.label)}</div>
      <div class="stat-value-row"><span class="stat-value">${fmt(t.value, t.format === 'text' ? undefined : t.format)}</span>${change ? `<span class="stat-change">${esc(change)}</span>` : ''}</div>
      ${sub || off ? `<div class="stat-subtext">${off && typeof t.target === 'number' ? '<strong>Below target</strong> · ' : ''}${sub}</div>` : ''}
    </div></div></div>`;
  }).join('')}</div>`;
}

/** AI or rules output blocks: [{ title, text? , lines? }] */
export function blocksHtml(blocks = []) {
  return blocks.filter((b) => b && (b.text || b.lines?.length)).map((b) => `<h4>${esc(b.title)}</h4>${b.lines ? `<ul>${b.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : `<p>${esc(b.text)}</p>`}`).join('');
}

/** Any narrative object from an AI endpoint, rendered by shape. */
export function narrativeHtml(obj) {
  if (!obj || typeof obj !== 'object') {return `<p>${esc(obj)}</p>`;}
  const skip = new Set(['written_by', 'month', 'input', 'question', 'tickets']);
  return Object.entries(obj).filter(([k, v]) => !skip.has(k) && v !== '' && v !== null && !(Array.isArray(v) && !v.length)).map(([k, v]) => {
    const title = `<h4>${esc(humanize(k))}</h4>`;
    if (Array.isArray(v)) {return `${title}<ul>${v.map((x) => `<li>${esc(typeof x === 'object' ? Object.values(x).join(' · ') : x)}</li>`).join('')}</ul>`;}
    if (typeof v === 'object') {return `${title}<p>${esc(JSON.stringify(v))}</p>`;}
    return `${title}<p>${esc(v)}</p>`;
  }).join('');
}

export function checksHtml(checks = []) {
  if (!checks.length) {return '';}
  const ph = (c) => /placeholder/i.test(c.label);
  return `<div class="checks">${checks.map((c) => `<span class="check ${c.ok ? 'ok' : 'bad'}" title="${esc(c.value)}">${c.ok ? '✓' : ph(c) ? '✗ unfilled' : '✗ missing'} ${esc(ph(c) && !c.ok ? c.value : c.label)}</span>`).join('')}</div>`;
}

/** Who wrote a text, in plain words: "✦ AI · model", "Company template", "Rules". Reason in the tooltip. */
export function byBadge(by) {
  if (!by) {return '';}
  const ai = /^AI/i.test(by);
  if (ai) {return `<span class="by-badge ai" title="${esc(by)}">✦ ${esc(by.replace(/^AI \((.*)\)(.*)$/, 'AI · $1$2'))}</span>`;}
  // "built in (no company template for failed cards)": the tool's own standard text, not the company's template.
  const builtIn = /^built in/i.test(by);
  const reason = builtIn ? by.replace(/^built in:?\s*/i, '').replace(/^\((.*)\)$/, '$1') : /\(([^)]*)\)/.exec(by)?.[1] ?? '';
  const who = builtIn ? 'Standard text' : /template/i.test(by) ? 'Company template' : 'Rules';
  return `<span class="by-badge rules" title="${esc(reason ? `${who}: ${reason}` : who)}">${who}${reason ? ` · ${esc(reason.replace(/^AI unavailable: /, ''))}` : ''}</span>`;
}

const kindLabel = (kinds, k) => kinds?.find((x) => x.kind === k)?.label ?? humanize(k);

/** One row in the Today list. */
export function itemRowHtml(item, { kinds, asOf, selected, checked, showOwner = false } = {}) {
  return `<div class="inbox-item${selected ? ' selected' : ''}${item.open ? '' : ' done'}" data-id="${esc(item.id)}" role="option" aria-selected="${Boolean(selected)}" tabindex="-1">
    <input type="checkbox" data-check="${esc(item.id)}" ${checked ? 'checked' : ''} aria-label="Select" ${item.open ? '' : 'disabled'}>
    <div class="inbox-item-body">
      <div class="kind">${esc(kindLabel(kinds, item.kind))}${item.customer?.name ? ` · ${esc(item.customer.name)}` : ''}</div>
      <div class="subject">${esc(item.title)}</div>
      <div class="preview">${esc(personalize(item.summary, typeof window !== 'undefined' ? window.__msUser : null))}</div>
    </div>
    <div class="meta">${item.open ? priorityChip(item.priority) : `<span class="chip chip-green">${esc(item.decision?.status ?? 'done')}</span>`}${dueHtml(item.due, asOf)}${showOwner ? `<span class="owner-name" title="Owner">${esc(item.owner || 'Unassigned')}</span>` : ''}</div>
  </div>`;
}

/** One card on a board. A meter the tool marks for cards (a deal's age against won deals) sits under the text. */
export function cardHtml(item, { asOf } = {}) {
  return `<article class="kanban-card${item.open ? '' : ' done'}" data-id="${esc(item.id)}" tabindex="0">
    <div class="kanban-card-labels">${priorityChip(item.priority)}${(item.tags ?? []).slice(0, 2).map((t) => `<span class="kanban-label">${esc(t)}</span>`).join('')}</div>
    <div class="kanban-card-title">${esc(item.title)}</div>
    <div class="kanban-card-desc">${esc(item.summary)}</div>
    ${cardMeterHtml(item)}
    <div class="kanban-card-foot"><div class="kanban-card-meta">${dueHtml(item.due, asOf)}${item.open ? '' : ` <span class="chip chip-green">${esc(item.decision?.status)}</span>`}</div><div class="v-muted" style="font-size:11px">${esc(item.owner ?? '')}</div></div>
  </article>`;
}

/**
 * Words written for "someone else" read oddly to the person they mean: the VP
 * Finance should not be told to "Escalate to VP Finance". Rewrites those for
 * the signed-in person (by job title).
 */
export function personalize(text, user) {
  const t = String(text ?? '');
  const title = user?.title?.trim();
  if (!title) {return t;}
  const re = new RegExp(`Escalate to (the )?${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi');
  return t.replace(re, 'Escalated to you');
}
const actionLabel = (a, user) => (user?.title && new RegExp(`to (the )?${user.title}$`, 'i').test(a.label) ? "I'll handle it" : a.label);

/** The quote: one message stays open; a list of collected questions (knowledge items), or text a picture above
 *  already shows in short (quoteFold: a deal's notes), is folded (Prägnanz). */
function quoteHtml(item, kind) {
  if (!item.quote) {return '';}
  const lines = String(item.quote).split('\n').map((l) => l.trim()).filter(Boolean);
  if ((kind?.knowledge && lines.length > 1) || item.quoteFold) {
    return `<div class="reader-section"><details class="quotes"><summary class="label">${esc(item.quoteLabel || 'What they wrote')} (${lines.length})</summary>${lines.map((l) => `<div class="quote">${esc(l)}</div>`).join('')}</details></div>`;
  }
  return `<div class="reader-section"><div class="label">${esc(item.quoteLabel || 'What they wrote')}</div><div class="quote">${esc(item.quote)}</div></div>`;
}

/** One line above "Approve and send": to whom, the subject, the amount, and the first lines (Fitts's Law: the
 *  fast target sits next to what it sends). Updated live as the draft is edited (reader.js). */
export function sendConfirmHtml(item, draft) {
  if (!draft) {return '';}
  const first = String(draft.body ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ');
  const amount = typeof item.amount === 'number' ? ` · ${fmt(item.amount, 'currency')}` : '';
  return `<div class="send-confirm" data-send-confirm>Sends to <strong data-send-to>${esc(draft.to || 'nobody yet')}</strong>${draft.limit ? '' : ` · <span data-send-subject>${esc(draft.subject || '(no subject)')}</span>`}${amount}
    <div class="send-preview" data-send-preview>${esc(first.length > 220 ? `${first.slice(0, 220)}…` : first)}</div></div>`;
}

export function ownerHtml(item, { canAssign = false } = {}) {
  return `<span class="owner-line" data-owner-line>Owner: <strong>${esc(item.owner || 'Unassigned')}</strong>${canAssign && item.open ? ' <button class="btn btn-ghost btn-sm" data-reassign title="Give this item to someone else in the team">Reassign</button>' : ''}</span>`;
}

/** The full reader for one item: evidence, draft composer, AI and decisions. */
export function readerHtml(item, { kinds, asOf, ai = null, busy = '', user = null, canAssign = false, openDraft = false } = {}) {
  const kind = kinds?.find((k) => k.kind === item.kind);
  const draft = ai?.draft ?? item.draft;
  const sendAction = item.actions.find((a) => a.sendsDraft);
  const decided = item.decision;
  const visuals = (item.visual ?? []).filter(Boolean);
  // AI help keeps the actions that read, check or explain; the ones that write the draft sit with the draft (Proximity),
  // so no action shows twice and only a real writer is offered there. Their answer (what to check) shows there too.
  const writers = (item.ai ?? []).filter((a) => a.drafts);
  const aiBtn = (a, cls = 'btn-outline') => `<button class="btn ${cls} btn-sm" data-ai="${esc(a.id)}" title="${esc(a.hint)}" ${busy ? 'disabled' : ''}>${busy === a.id ? '<span class="spinner spinner-sm"></span> ' : '✦ '}${esc(a.label)}</button>`;
  const aiButtons = (item.ai ?? []).filter((a) => !a.drafts).map((a) => aiBtn(a)).join('');
  const fromWriter = Boolean(ai && writers.some((w) => w.id === ai.id));
  const helpAi = fromWriter ? null : ai;
  const waitHtml = '<span class="ai-wait">usually 3-8 seconds</span>';
  const writing = Boolean(busy && writers.some((w) => w.id === busy));
  // With a picture above, the evidence folds under it (Prägnanz); without one it stays open as before.
  const reasons = item.reasons.map((r) => personalize(r, user));
  const why = !reasons.length ? '' : visuals.length
    ? `<details class="reader-section why-fold"><summary class="label">Why this is here (${reasons.length})</summary>${listHtml(reasons)}</details>`
    : `<div class="reader-section"><div class="label">Why this is here</div>${listHtml(reasons)}</div>`;
  // Facts the picture already shows fold away; they stay in the data (and for AI).
  const facts = item.facts ?? [];
  const shown = facts.filter((f) => !f.covered), covered = facts.filter((f) => f.covered);
  const factsBlock = !facts.length ? '' : `<div class="reader-section">${shown.length ? `<div class="label">Facts</div>${factsHtml(shown)}` : ''}${covered.length ? `<details class="facts-more"${shown.length ? '' : ' open'}><summary>${shown.length ? `${covered.length} more, shown in the picture` : `Facts (${covered.length}), shown in the picture`}</summary>${factsHtml(covered)}</details>` : ''}</div>`;
  // The draft folds to what will be sent (to, subject); the first lines sit above the button. One click opens it, and it
  // stays open for the next items once someone prefers it open (reader.js). With no draft yet: say so, offer the AI
  // that writes it, keep the composer folded one click away (no empty box), and the send button waits for text.
  const hasDraft = Boolean(String(draft?.body ?? '').trim());
  const draftOpen = typeof localStorage !== 'undefined' && (() => { try { return localStorage.getItem('reader.draftOpen') === '1'; } catch { return false; } })();
  const composer = `<div class="composer" data-composer>
        <div class="row"><label for="d-to">To</label><input id="d-to" name="to" value="${esc(draft?.to ?? '')}"></div>
        ${draft?.limit ? `<input type="hidden" name="subject" value="${esc(draft?.subject ?? '')}">` : `<div class="row"><label for="d-subject">Subject</label><input id="d-subject" name="subject" value="${esc(draft?.subject ?? '')}"></div>`}
        <textarea name="body" aria-label="Message"${draft?.limit ? ` data-limit="${Number(draft.limit)}" data-channel="${esc(String(draft.to ?? '').split(' ')[0])}"` : ''}>${esc(draft?.body ?? '')}</textarea>
        <div class="foot">${checksHtml(ai?.checks ?? [])}${draft?.limit ? '<span class="s-count" data-live-count></span>' : ''}<span class="v-grow"></span><span class="v-muted" style="font-size:11px">${draft?.limit ? 'Approving publishes it (or marks it for posting by hand). Nothing else goes out.' : 'Nothing is sent from here: approved drafts are saved for you to send.'}</span></div>
      </div>`;
  const again = hasDraft && writers.length ? `<div class="v-row draft-again" style="margin:0 0 8px">${writers.map((w, i) => (i ? aiBtn(w, 'btn-ghost')
    : `<button class="btn btn-ghost btn-sm" data-ai="${esc(w.id)}" data-fresh="1" title="${esc(w.hint)}" ${busy ? 'disabled' : ''}>${busy === w.id ? '<span class="spinner spinner-sm"></span> ' : '↻ '}Write again with AI</button>`)).join('')}${writing ? waitHtml : ''}</div>` : '';
  const writerOut = fromWriter && !busy ? `${ai.blocks?.length ? `<div class="ai-out" style="margin:0 0 10px">${blocksHtml(ai.blocks)}</div>` : ''}${ai.error ? `<div class="alert alert-error" style="margin:0 0 10px"><div class="alert-body">${esc(ai.error)}</div></div>` : ''}` : '';
  // Nothing to send and no draft yet (a proposal, the case for a budget move): only the AI that writes one, no empty composer.
  const draftBlock = !(draft || sendAction) ? (writers.length ? `<div class="reader-section"><div class="label">Draft</div>
      <div class="v-row">${writers.map((w) => aiBtn(w)).join('')}${writing ? waitHtml : ''}</div>${writerOut ? `<div style="margin-top:10px">${writerOut}</div>` : ''}</div>` : '')
    : `<div class="reader-section"><div class="label">Draft ${hasDraft ? byBadge(draft.by) : ''}</div>
      ${again}
      ${hasDraft ? '' : `<div class="draft-empty" data-draft-empty><span>No draft yet.</span>${writers.length ? `${writers.map((w) => aiBtn(w)).join('')}${writing ? waitHtml : ''}<span class="v-muted">or write it yourself below</span>` : '<span class="v-muted">Write it yourself below.</span>'}</div>`}
      ${writerOut}
      <details class="draft-fold" data-draft-fold${openDraft || (hasDraft && draftOpen) ? ' open' : ''}><summary><span class="to">To <strong data-fold-to>${esc(draft?.to || 'nobody yet')}</strong>${draft?.limit ? '' : ` · <span data-fold-subject>${esc(draft?.subject || '(no subject)')}</span>`}</span><span class="edit">${hasDraft ? 'Read or edit' : 'Write it'}</span></summary>
      ${composer}</details></div>`;
  return `<div class="reader" data-reader="${esc(item.id)}">
    <div class="v-row">${priorityChip(item.priority)}<span class="v-muted">${esc(kind?.label ?? item.kind)}</span>${dueHtml(item.due, asOf)}
      <span class="v-grow"></span>
      ${item.customer?.id ? `<a class="btn btn-ghost btn-sm" href="customer.html?id=${encodeURIComponent(item.customer.id)}">Open ${esc(item.customer.name)} →</a>` : item.customer?.name ? `<span class="v-muted">${esc(item.customer.name)}</span>` : ''}
    </div>
    <h2>${esc(item.title)}</h2>
    <div class="summary">${esc(personalize(item.summary, user))}</div>
    <div class="v-row reader-owner">${ownerHtml(item, { canAssign })}</div>

    ${decided ? `<div class="decided ${esc(decided.status)}"><strong>${esc(humanize(decided.status))}</strong> by ${esc(decided.by)}${decided.at ? ` · ${esc(String(decided.at).slice(0, 16).replace('T', ' '))}` : ''}${decided.note ? `<div>“${esc(decided.note)}”</div>` : ''} <button class="btn btn-ghost btn-sm" data-undo>Undo</button></div>` : ''}

    ${visualsHtml(visuals)}
    ${why}
    ${factsBlock}
    ${quoteHtml(item, kind)}

    ${aiButtons || helpAi ? `<div class="reader-section"><div class="label">AI help</div>
      <div class="v-row">${aiButtons}
      ${helpAi && !busy && (item.ai ?? []).some((a) => a.id === helpAi.id) ? `<button class="btn btn-ghost btn-sm" data-ai="${esc(helpAi.id)}" data-fresh="1" title="Ask again without the cache">↻ Regenerate</button>` : ''}${busy && !writing ? waitHtml : ''}</div>
      ${helpAi?.blocks?.length ? `<div class="ai-out" style="margin-top:10px">${blocksHtml(helpAi.blocks)}<div style="margin-top:8px">${byBadge(helpAi.by)}</div></div>` : ''}
      ${helpAi?.error ? `<div class="alert alert-error" style="margin-top:8px"><div class="alert-body">${esc(helpAi.error)}</div></div>` : ''}
    </div>` : ''}

    ${draftBlock}

    <div class="reader-section"><a class="process-link" href="processes.html#${encodeURIComponent(item.process)}" title="What this process does and who decides">How this process works (${esc(item.process)}) →</a></div>

    ${item.open ? `<div class="decide-bar">
      ${sendAction ? sendConfirmHtml(item, draft) : ''}
      <div class="v-row">${item.actions.map((a, i) => `<button class="btn btn-sm ${a.variant === 'primary' ? 'btn-primary' : a.variant === 'danger' ? 'btn-outline-danger btn-outline' : 'btn-outline'}" data-action="${esc(a.id)}" title="${esc(a.sendsDraft && !hasDraft ? 'Needs a draft first' : a.hint)}"${a.sendsDraft ? ` data-sends-draft="1"${hasDraft ? '' : ' disabled'}` : ''}>${esc(actionLabel(a, user))}${i < 3 ? ` <span class="v-kbd">${i + 1}</span>` : ''}</button>`).join('')}
        <input class="form-control form-control-sm decide-note" data-note placeholder="Note (needed to hold or reject)" aria-label="Note"></div>
      <div class="hint">${esc(sendAction && !hasDraft ? (writers.length ? 'Approving needs a draft: write one above, or let AI write it.' : 'Approving needs a draft: write one above.') : (item.actions.find((a) => a.sendsDraft)?.hint || 'Saved as your decision. Nothing is sent to the customer from here.'))}</div>
    </div>` : ''}
  </div>`;
}

/** Customer profile panel by kind. Series panels get a chart mount point. */
export function panelHtml(p) {
  let body;
  switch (p.kind) {
    case 'facts': body = factsHtml(p.data); break;
    case 'list': body = listHtml(p.data); break;
    case 'table': body = tableHtml(p.data, { max: 50 }); break;
    case 'score': body = `<div class="v-row"><div class="health-ring ${esc(p.data.band)}" style="--v:${Number(p.data.score) || 0}"><span>${esc(p.data.score)}</span></div><div class="v-grow">${listHtml(p.data.reasons)}</div></div>`; break;
    case 'series': body = `<div class="mini-chart" data-series='${esc(JSON.stringify(p.data))}'></div>`; break;
    case 'visual': body = visualHtml(p.data, { bare: true }) || '<span class="v-muted">Nothing to show.</span>'; break;
    case 'timeline': body = timelineHtml(p.data); break;
    default: body = `<pre>${esc(JSON.stringify(p.data, null, 2))}</pre>`;
  }
  return `<div class="card${TONES.has(p.tone) ? ` panel-tone-${p.tone}` : ''}${p.kind === 'timeline' ? ' panel-wide' : ''}"><div class="card-header"><h3 class="card-title">${esc(p.title)}</h3><span class="v-muted" style="font-size:11px">${esc(p.team)}</span></div><div class="card-body">${body}</div></div>`;
}

/** Dated events, newest first: [{ at, label, detail?, tone? }] (the template's timeline). */
export function timelineHtml(events = []) {
  if (!Array.isArray(events) || !events.length) {return '<span class="v-muted">Nothing recorded.</span>';}
  const cls = { red: 'is-red', green: 'is-green', yellow: 'is-yellow', blue: 'is-blue', primary: 'is-primary' };
  return `<div class="timeline">${events.map((e) => `<div class="timeline-item ${cls[e.tone] ?? ''}"><div class="ti-time">${esc(e.at)}</div><div class="ti-title">${esc(e.label)}</div>${e.detail ? `<div class="ti-desc">${esc(e.detail)}</div>` : ''}</div>`).join('')}</div>`;
}

/** An insight card with nothing to show yet (a feed not connected, no posts published, no events imported). */
export function insightIsEmpty(card) {
  const d = card.data;
  if (d === null || d === undefined || d === '') {return true;}
  if (card.kind === 'kpis' || card.kind === 'list') {return Array.isArray(d) && d.length === 0;}
  if (card.kind === 'table' || card.kind === 'chart') {return Array.isArray(d?.rows) && d.rows.length === 0;}
  return false;
}

/** Insight card body by kind. Charts get a mount point; an empty card is one line (Cognitive Load). */
export function insightHtml(card) {
  if (insightIsEmpty(card)) {
    return `<div class="card insight-empty" data-insight="${esc(card.tool)}:${esc(card.id)}"><div class="card-body"><strong>${esc(card.title)}</strong> · nothing yet${card.description ? `: ${esc(card.description)}` : ''}</div></div>`;
  }
  let body;
  switch (card.kind) {
    case 'kpis': body = kpiTilesHtml(card.data); break;
    case 'table': body = tableHtml(card.data); break;
    case 'list': body = listHtml(card.data); break;
    case 'visual': body = visualHtml(card.data, { bare: true }); break;
    case 'chart': body = `<div class="mini-chart" style="height:280px" data-series='${esc(JSON.stringify(card.data))}'></div>${card.data?.note ? `<div class="v-muted" style="margin-top:6px">${esc(card.data.note)}</div>` : ''}`; break;
    default: body = `<p>${esc(card.data)}</p>`;
  }
  const wide = card.kind === 'table' || card.kind === 'chart' || (card.kind === 'visual' && ['stats', 'bars', 'spark'].includes(card.data?.type));
  return `<div class="card${wide ? ' wide' : ''}" data-insight="${esc(card.tool)}:${esc(card.id)}">
    <div class="card-header"><div><h3 class="card-title">${esc(card.title)}</h3>${card.description ? `<div class="v-muted" style="font-size:12px;margin-top:2px">${esc(card.description)}</div>` : ''}</div>
    ${card.narrate ? `<button class="btn btn-outline btn-sm" data-narrate>✦ Write with AI</button>` : ''}</div>
    <div class="card-body">${body}<div data-narrative></div></div></div>`;
}

/** Group items into board lanes; items with an unknown lane go to the last lane. */
export function lanesOf(items, board) {
  const lanes = board.lanes.map((l) => ({ ...l, items: [] }));
  const byId = new Map(lanes.map((l) => [l.id, l]));
  for (const i of items) {(byId.get(i.lane) ?? lanes[lanes.length - 1]).items.push(i);}
  return lanes;
}

// ---------- Customer health: the score, why, what changed, who does what ----------
const BAND = { red: { chip: 'chip-red', text: 'Red · at risk' }, amber: { chip: 'chip-yellow', text: 'Amber · watch' }, green: { chip: 'chip-green', text: 'Green · healthy' } };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** '2026-05-31' -> 'May'; the as-of day keeps its date ('Oct 31'). */
export const monthLabel = (at, asOf) => { const m = MONTHS[Number(String(at).slice(5, 7)) - 1] ?? String(at); return at === asOf ? `${m} ${Number(String(at).slice(8, 10))}` : m; };
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

/** Tiny trend line of the score (0-100), one dot per point, newest last. */
export function sparkHtml(history = [], asOf = '') {
  if (history.length < 2) {return '';}
  const w = 140, h = 36, pad = 4, step = (w - pad * 2) / (history.length - 1);
  const pts = history.map((x, i) => [pad + i * step, pad + (h - pad * 2) * (1 - Math.max(0, Math.min(100, x.score)) / 100)]);
  const tone = (b) => (b === 'red' ? 'var(--red)' : b === 'amber' ? 'var(--orange)' : 'var(--green)');
  return `<svg class="health-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Health over time: ${history.map((x) => `${monthLabel(x.at, asOf)} ${x.score}`).join(', ')}">`
    + `<polyline fill="none" stroke="var(--text-muted)" stroke-width="1.5" points="${pts.map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' ')}"/>`
    + pts.map((p, i) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="3" fill="${tone(history[i].band)}"><title>${esc(monthLabel(history[i].at, asOf))}: ${esc(history[i].score)}</title></circle>`).join('')
    + '</svg>';
}

/** The health card: number with its scale and band, the points that make it, and what changed month by month. */
export function healthHtml(d) {
  if (!d) {return '';}
  const band = BAND[d.band] ?? BAND.amber;
  const hist = d.history ?? [];
  const first = hist[0];
  const trend = first && hist.length > 1 ? `${esc(first.score)} in ${esc(monthLabel(first.at, d.as_of))} → ${esc(d.score)} now` : '';
  const points = (d.reasons ?? []).map((r) => `<li><span class="pts ${r.points < 0 ? 'neg' : 'pos'}">${signed(r.points)}</span><span><b>${esc(humanize(r.factor))}</b> · ${esc(r.detail)}</span></li>`).join('');
  const changes = (d.changes ?? []).slice().reverse().map((c) => `<li><b>${esc(monthLabel(c.at, d.as_of))}: ${esc(c.from)} → ${esc(c.to)}</b>${c.lines.length ? `<ul>${c.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}</li>`).join('');
  return `<div class="health-box">
    <div class="health-score">
      <div class="k">Health</div>
      <div class="health-num tone-${d.band === 'amber' ? 'yellow' : esc(d.band)}"><b>${esc(d.score)}</b><span>/100</span></div>
      <span class="chip ${band.chip}">${band.text}</span>
      ${trend ? `<div class="health-trend">${sparkHtml(hist, d.as_of)}<div class="v-muted">${trend}</div></div>` : ''}
    </div>
    <div class="health-why">
      <div class="k">Why: every account starts at ${esc(d.start ?? 75)}, then</div>
      ${points ? `<ul class="health-points">${points}</ul>` : '<span class="v-muted">Nothing takes points off.</span>'}
      <div class="health-total v-muted">= ${esc(d.score)} (red under 50, amber under 70) · as of ${esc(d.as_of)}</div>
      ${changes ? `<details class="health-changes"><summary>What changed, month by month</summary><ul>${changes}</ul></details>` : ''}
    </div>
  </div>`;
}

/** Who should do what, from the rules. */
export function nextStepsHtml(steps = [], asOf = '') {
  if (!steps.length) {return '<span class="v-muted">No next steps: nothing in the record needs action.</span>';}
  return `<ul class="next-steps">${steps.map((s) => `<li><div class="ns-who"><b>${esc(s.who)}</b><span class="v-muted">${esc(s.team)}</span></div><div class="v-grow"><div>${esc(s.step)}</div><div class="v-muted ns-why">${esc(s.why)}</div></div>${dueHtml(s.due, asOf)}</li>`).join('')}</ul>`;
}

/** Ask-about-the-customer answer: the answer first, the evidence folded away. */
export function customerAnswerHtml(r) {
  const fold = (title, lines = []) => (lines.length ? `<details><summary>${esc(title)} (${lines.length})</summary><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></details>` : '');
  return `<div class="ai-out"><h4>${esc(r.question)}</h4><p>${esc(r.answer)}</p>${fold('Facts used', r.facts_used)}${fold('The record cannot tell', r.unknown)}${r.not_sent?.length ? `<div class="v-muted" style="font-size:12px;margin-top:6px">Not sent to AI: ${esc(r.not_sent.join('; '))}</div>` : ''}</div>`;
}
