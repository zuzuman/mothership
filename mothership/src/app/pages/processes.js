// Processes: every recurring job in plain words, grouped by team, as one compact
// table per team: job, owner, waiting, coverage, and one button into the work
// (Today, filtered to that process). Everything else is folded under the row.
//
// Laws of UX applied: Cognitive Load and Miller's Law (one line per process, five
// columns; what it is for, what AI does, the steps and the files folded away),
// Jakob (a table like any directory), Hick (team filter + search), Von Restorff
// (the waiting count and the steps that did not run are the only accents),
// Goal-gradient (coverage measured from what actually ran, per process and at the top).
import { api } from '../api.js';
import { openSettings } from '../views/settings.js';
import { errorBox, esc, params } from '../util.js';

const TEAM_LABEL = { finance: 'Finance', sales: 'Sales', marketing: 'Marketing', customer_success: 'Customer Success', support: 'Support', operations: 'Operations', all: 'Everyone' };
const teamLabel = (t) => TEAM_LABEL[t] ?? String(t).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
// How a step of the brief is covered: the tool does it, prepares it for a person, leaves it to a person, or not yet.
const STEP = { auto: ['Done by the tool', 'auto'], assist: ['Prepared for you to approve', 'assist'], person: ['Stays with a person', 'person'], gap: ['Not covered yet', 'gap'] };
// The same four, said of what actually ran (lib/coverage.ts in the tools).
const RAN = { auto: ['Done by the tool', 'auto'], assist: ['Prepared, then a person approved', 'assist'], person: ['With a person', 'person'], gap: ['Did not run', 'gap'] };
const stepCounts = (steps = []) => ({ auto: steps.filter((x) => x[1] === 'auto').length, assist: steps.filter((x) => x[1] === 'assist').length, person: steps.filter((x) => x[1] === 'person').length, gap: steps.filter((x) => x[1] === 'gap').length, all: steps.length });
function coverageBar(steps = [], big = false) {
  const c = stepCounts(steps);
  if (!c.all) {return '';}
  const seg = (k) => (c[k] ? `<span class="cov-seg cov-${k}" style="flex:${c[k]}" title="${c[k]} ${STEP[k][0].toLowerCase()}"></span>` : '');
  return `<div class="cov${big ? ' cov-big' : ''}" role="img" aria-label="${c.auto} of ${c.all} steps done by the tool, ${c.assist} prepared for a person, ${c.person} with a person, ${c.gap} not covered">${seg('auto')}${seg('assist')}${seg('person')}${seg('gap')}</div>`;
}

/** The steps as one flow, left to right: who does each (the tool, the tool then a person, a person) and what ran,
 *  with the steps that did not run outlined in red (Uniform Connectedness, Von Restorff). Ordered list for screen
 *  readers; it scrolls sideways on a narrow screen. */
function flowHtml(steps, m) {
  return `<ol class="vz-flow" aria-label="Steps">${steps.map(([step, how, note, designed], i) => `${i ? '<li class="link" aria-hidden="true">→</li>' : ''}<li class="node ${esc(how)}">
    <span class="tag">${esc((m ? RAN : STEP)[how]?.[0] ?? how)}</span><div>${esc(step)}</div>${note ? `<div class="ev">${esc(note)}</div>` : ''}${m && designed && designed !== how ? `<div class="built">built: ${esc(STEP[designed]?.[0]?.toLowerCase() ?? designed)}</div>` : ''}</li>`).join('')}</ol>`;
}

export default async function processesPage({ user }) {
  const root = document.getElementById('ms-root');
  root.innerHTML = '<div class="card"><div class="card-body v-muted"><span class="spinner spinner-sm"></span> Loading processes…</div></div>';
  let list, work;
  try {
    // Counts only (limit 0): the server counts every open item per process, no items are sent.
    [list, work] = await Promise.all([api('/views/processes'), api('/views/work', { query: { scope: 'all', view: 'all', limit: 0 } }).catch(() => ({ counts: {} }))]);
  } catch (e) { root.innerHTML = errorBox(`Could not load processes: ${e.message}`); return; }
  // Coverage measured from what ran (decisions, sends, write-backs, jobs): filled in when it arrives.
  let measured = {};

  const plural = (kindId) => (work.kinds ?? []).find((k) => k.kind === kindId)?.plural?.toLowerCase() ?? '';
  const waiting = (p) => work.counts?.byProcess?.[p.id] ?? 0;
  const urgent = (p) => work.counts?.urgentByProcess?.[p.id] ?? 0;
  // Measured steps as [step, status, evidence] when the tool reported them; else the catalog's design.
  const stepsOf = (p) => (measured[p.id]?.steps?.length ? measured[p.id].steps.map((s) => [s.step, s.measured, s.evidence, s.designed]) : (p.steps ?? []));
  const isMeasured = (p) => Boolean(measured[p.id]?.steps?.length);
  const teams = [...new Set(list.map((p) => p.team))];
  const fromTool = list.find((p) => p.tool === params().get('tool'))?.team;
  const st = { team: params().get('team') || fromTool || (user.role === 'admin' ? 'all' : teams.includes(user.team) ? user.team : 'all'), q: '' };

  // Say why a team or process someone asked for is not on the page, instead of silently showing another
  // team: the server's focus (ENABLED_PROCESSES) switched it off, or it is not shared with this person.
  const focus = window.__msFocus ?? [];
  const myTools = window.__msTools ?? [];
  const isAdmin = user.role === 'admin';
  const and = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs.join(''));
  const onNames = and(list.filter((p) => focus.includes(p.id)).map((p) => `<strong>${esc(p.name)}</strong>`));
  const howToAll = isAdmin ? ' To show every team\'s processes, empty <code>ENABLED_PROCESSES</code> in <code>platform/.env</code> and restart the stack.' : ' Ask an admin to switch the others on.';
  const wantTool = params().get('tool') ?? '';
  const askedProc = location.hash ? decodeURIComponent(location.hash.slice(1)) : '';
  const toolLabel = (id) => myTools.find((t) => t.id === id)?.name ?? teamLabel(id.replace(/-/g, '_'));
  function missingNote(what, hasAccess) {
    if (focus.length) {return `${what} is switched off on this server: it shows only ${onNames}.${howToAll}`;}
    if (!hasAccess) {return `${what} is not shared with your team, so your own team's processes are shown. Ask an admin for access.`;}
    return `${what} is not available here: its tool is not registered or not running.`;
  }
  let note = '';
  if (wantTool && !fromTool) {note = missingNote(`<strong>${esc(toolLabel(wantTool))}</strong>`, isAdmin || myTools.some((t) => t.id === wantTool));}
  else if (askedProc && /^[A-Z]+-\d+$/.test(askedProc) && !list.some((p) => p.id === askedProc)) {note = missingNote(`<strong>${esc(askedProc)}</strong>`, true);}
  else if (focus.length) {note = `Focus mode: this server shows only ${onNames}, plus the customer page.${howToAll}`;}

  document.getElementById('ms-actions').innerHTML = '';
  root.innerHTML = `
    ${note ? `<div class="alert alert-info proc-note" role="status"><div class="alert-body">${note}</div></div>` : ''}
    <div class="proc-toolbar">
      <input class="form-control proc-search" id="p-q" type="search" placeholder="Find a process: invoices, leads, tickets, renewals…" aria-label="Find a process">
      <div class="segmented proc-teams" role="radiogroup" aria-label="Team">
        ${['all', ...teams].map((t) => `<label><input type="radio" name="team" value="${esc(t)}" ${st.team === t ? 'checked' : ''}><span>${esc(t === 'all' ? 'All teams' : teamLabel(t))}</span></label>`).join('')}
      </div>
    </div>
    <div id="p-cov"></div>
    <div id="p-list"></div>`;

  const match = (p) => {
    if (st.team !== 'all' && p.team !== st.team) {return false;}
    const q = st.q.toLowerCase();
    return !q || `${p.id} ${p.name} ${p.title} ${p.problem} ${p.does} ${p.ai} ${p.person} ${p.owner} ${p.automate ?? ''}`.toLowerCase().includes(q);
  };

  function row(p) {
    // A process without its own queue works on another one's items (demo prep
    // on deals, answer drafts on tickets): count and open those.
    const via = !p.kinds?.length && p.via ? list.find((x) => x.id === p.via) : null;
    const q = via ?? p;
    const n = waiting(q), hot = urgent(q);
    const target = q.knowledge ? 'knowledge.html' : `index.html?process=${encodeURIComponent(q.id)}`;
    const queue = q.kinds?.length ? `<a class="btn btn-outline btn-sm proc-open" href="${target}">${via ? `Open ${esc(plural(via.kinds[0]) || 'items')}` : n ? `Open ${n}` : 'Open'}</a>` : '';
    // A process with a page of its own (e.g. Social posts) opens it first; its queue is the second button.
    const primary = p.link ? `<a class="btn btn-outline btn-sm proc-open" href="${esc(p.link.href)}">${esc(p.link.label)}</a>${queue ? queue.replace('proc-open', '') : ''}`
      : queue || '<a class="btn btn-ghost btn-sm" href="insights.html">Numbers</a>';
    const boards = (p.boards ?? []).map((b) => `<a class="btn btn-ghost btn-sm" href="board.html?id=${encodeURIComponent(b)}">Board</a>`).join('');
    const steps = stepsOf(p), c = stepCounts(steps), m = isMeasured(p);
    // The people, not the escalation path (that is in the details).
    const owner = String(p.owner ?? '').split(/;|\n/)[0].replace(/\s*\(.*$/, '');
    const did = `d-${p.id}`;
    return `<tbody class="proc-body${p.online ? '' : ' offline'}" id="${esc(p.id)}">
      <tr class="proc-tr">
        <td class="proc-job"><button class="proc-toggle" aria-expanded="false" aria-controls="${esc(did)}" title="Show what it does, its steps and its data"><span class="caret" aria-hidden="true">▸</span><span class="proc-title">${esc(p.name)}</span></button> <span class="proc-code" title="Process reference">${esc(p.id)}</span>${p.online ? '' : ' <span class="chip chip-yellow">offline</span>'}</td>
        <td class="proc-own">${esc(owner || '—')}</td>
        <td class="num proc-wait">${q.kinds?.length ? `<strong>${n}</strong>${hot ? `<span class="proc-hot" title="Urgent by rule">${hot} urgent</span>` : ''}` : '<span class="v-muted">—</span>'}</td>
        <td class="proc-cov-cell">${c.all ? `${coverageBar(steps)}<div class="v-muted" title="${m ? `What ran in the last ${measured[p.id].window_days} days` : 'As built (not measured yet)'}">${c.auto + c.assist} of ${c.all} by the tool${c.gap ? ` · <span class="text-danger">${c.gap} ${m ? 'did not run' : 'not covered'}</span>` : ''}</div>` : '<span class="v-muted">no steps in the brief</span>'}</td>
        <td class="proc-act"><div class="proc-actions">${primary}${boards}</div></td>
      </tr>
      <tr class="proc-details" id="${esc(did)}" hidden><td colspan="5">
        ${p.problem ? `<p class="proc-problem">${esc(p.problem)}</p>` : ''}
        <p class="proc-does">${esc(p.does)}</p>
        <dl class="proc-split">
          ${p.ai ? `<div><dt><span class="by-badge ai">✦ AI</span></dt><dd>${esc(p.ai)}</dd></div>` : '<div><dt><span class="by-badge">No AI</span></dt><dd>Rules and numbers only.</dd></div>'}
          ${p.person ? `<div><dt><span class="by-badge person">You decide</span></dt><dd>${esc(p.person)}</dd></div>` : ''}
        </dl>
        ${p.automate ? `<div class="proc-auto"><span class="by-badge auto">To automate fully</span><p>${esc(p.automate)}</p></div>` : ''}
        ${p.owner || p.canConfigure ? `<div class="proc-meta">${p.owner ? `<span class="proc-owner v-muted">Owner: ${esc(p.owner)}</span>` : ''}${p.canConfigure ? `<button class="btn btn-ghost btn-sm" data-settings="${esc(p.tool)}" data-name="${esc(p.toolName)}" data-ids="${esc(p.id)}" data-focus="${esc(p.id)}" title="Settings of ${esc(p.name)}">⚙ Settings</button>` : ''}</div>` : ''}
        ${steps.length ? `<div class="proc-steps-head">${m ? `What ran in the last ${measured[p.id].window_days} days, step by step` : "The brief's steps, as built"}</div>
          ${flowHtml(steps, m)}` : ''}
        ${p.files?.length ? `<details class="proc-more"><summary>Data it uses: ${p.files.filter((f) => f.used).length} file${p.files.filter((f) => f.used).length === 1 ? '' : 's'}${p.files.some((f) => !f.used) ? ` <span class="v-muted">(${p.files.filter((f) => !f.used).length} in the brief not used yet)</span>` : ''}</summary>
          <ul class="proc-files">${p.files.map((f) => `<li class="${f.used ? '' : 'unused'}"><code>${esc(f.path)}</code>${f.brief ? '' : ' <span class="chip chip-muted">also reads</span>'}${f.used ? '' : ` <span class="v-muted">not used: ${esc(f.note)}</span>`}</li>`).join('')}</ul>
          ${user.role !== 'member' ? '<div class="v-muted" style="font-size:12px;margin-top:4px">Where each file comes from now: <a href="data.html">Data &amp; connections</a></div>' : ''}</details>` : ''}
      </td></tr>
    </tbody>`;
  }

  function renderCoverage(shown) {
    const brief = shown.filter((p) => stepsOf(p).length);
    const all = brief.flatMap((p) => stepsOf(p));
    const c = stepCounts(all);
    const m = brief.some(isMeasured);
    document.getElementById('p-cov').innerHTML = c.all ? `<div class="card proc-cov"><div class="card-body">
      <div class="v-row"><strong>${brief.length} of the brief's processes${st.team !== 'all' ? ` in ${esc(teamLabel(st.team))}` : ''}, ${c.all} steps${m ? `: what ran in the last ${Object.values(measured)[0]?.window_days ?? 30} days` : ': as built (measuring…)'}</strong><span class="v-grow"></span><span class="v-muted">open a process to see each step</span></div>
      ${coverageBar(all, true)}
      <div class="cov-legend">${['auto', 'assist', 'person', 'gap'].map((k) => `<span><i class="cov-seg cov-${k}"></i>${c[k]} ${esc((m ? RAN : STEP)[k][0].toLowerCase())}</span>`).join('')}</div>
    </div></div>` : '';
  }

  function render() {
    const shown = list.filter(match);
    renderCoverage(shown);
    const byTeam = new Map();
    for (const p of shown) {byTeam.set(p.team, [...(byTeam.get(p.team) ?? []), p]);}
    document.getElementById('p-list').innerHTML = shown.length ? [...byTeam].map(([team, ps]) => {
      const total = ps.reduce((s, p) => s + waiting(p), 0);
      const tools = [...new Map(ps.filter((p) => p.canConfigure).map((p) => [p.tool, p])).values()];
      const tool = tools[0];
      const settingsBtn = (t) => `<button class="btn btn-ghost btn-sm" data-settings="${esc(t.tool)}" data-name="${esc(t.toolName)}" data-ids="${esc(ps.filter((x) => x.tool === t.tool).map((x) => x.id).join(','))}">⚙ ${tools.length > 1 ? `${esc(t.toolName)} settings` : 'Settings'}</button>`;
      return `<section class="proc-team">
        <header class="proc-team-head"><h2>${esc(teamLabel(team))}</h2><span class="v-muted">${ps.length} process${ps.length === 1 ? '' : 'es'} · ${total} waiting</span><span class="v-grow"></span>
          ${tool ? `<a class="btn btn-ghost btn-sm" href="skills.html?tool=${encodeURIComponent(tool.tool)}" title="Your team's own AI instructions">✦ AI skills</a>${tools.map(settingsBtn).join('')}` : ''}</header>
        <div class="card proc-card"><table class="proc-table">
          <thead><tr><th>Job</th><th>Owner</th><th class="num">Waiting</th><th>Coverage</th><th><span class="visually-hidden">Open</span></th></tr></thead>
          ${ps.map(row).join('')}
        </table></div>
      </section>`;
    }).join('') : `<div class="empty-state"><div class="empty-state-title">No process matches “${esc(st.q)}”</div><div class="empty-state-text">Try another word, or show all teams.</div></div>`;
  }

  root.addEventListener('input', (e) => { if (e.target.id === 'p-q') { st.q = e.target.value; render(); } });
  root.addEventListener('change', (e) => { if (e.target.name === 'team') { st.team = e.target.value; const u = new URL(location.href); u.searchParams.set('team', st.team); history.replaceState(null, '', u); render(); } });
  const toggle = (btn, open) => {
    const det = document.getElementById(btn.getAttribute('aria-controls'));
    const next = open ?? btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(next));
    if (det) {det.hidden = !next;}
  };
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-settings]');
    if (b) {openSettings({ id: b.dataset.settings, name: b.dataset.name }, b.dataset.ids.split(','), { names: Object.fromEntries(list.map((x) => [x.id, x.name])), focus: b.dataset.focus ?? '' });}
    const t = e.target.closest('.proc-toggle');
    if (t) {toggle(t);}
  });
  render();
  // Measured coverage comes from every tool (it reads their decisions and logs): fetched after the first paint.
  api('/views/coverage').then((m) => {
    measured = m ?? {};
    const openIds = [...root.querySelectorAll('.proc-toggle[aria-expanded="true"]')].map((b) => b.closest('tbody')?.id);
    render();
    for (const id of openIds) {const b = document.getElementById(id)?.querySelector('.proc-toggle'); if (b) {toggle(b, true);}}
  }).catch(() => { /* keep the designed coverage */ });
  // Deep link (processes.html#FIN-1): scroll to it and highlight it.
  if (location.hash) {
    const el = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (!el && st.team !== 'all') { st.team = 'all'; root.querySelector('input[name=team][value=all]').checked = true; render(); }
    const t = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (t) { const b = t.querySelector('.proc-toggle'); if (b) {toggle(b, true);} t.scrollIntoView({ block: 'center' }); t.classList.add('flash'); }
  }
}
