// Data & connections (leads and admins): every file of the data room with the
// live system that replaces it and where it comes from right now, the checks
// that summary files agree with their sources, the state of each live system
// and AI provider. Technical detail (column mapping) is folded away.
//
// Laws of UX: chunking (files grouped by the data room's own folders), progressive
// disclosure (one folder open, technical tables folded), Von Restorff (only
// problems are coloured), Jakob (a plain file list, as in the data room).
import { api } from '../api.js';
import { showToast } from '../../v4/toast.js';
import { errorBox, esc, fmt } from '../util.js';

const STATE_TONE = { live: 'green', 'partly live': 'yellow', 'failed: using files': 'red', 'not set up': 'muted', 'set up (not loaded yet)': 'yellow' };
const SOURCE = { api: ['Live system', 'green'], room: ['Data room file', 'blue'], missing: ['Missing', 'red'] };
// Where a data room file comes from now.
const FROM = { live: ['Live', 'green'], derived: ['Rebuilt from live data', 'green'], 'data room': ['Placeholder (platform/data/room)', 'blue'], missing: ['Missing', 'red'] };
const FOLDERS = [['docs', 'Documents'], ['customers', 'Customers'], ['finance', 'Finance'], ['sales', 'Sales'], ['marketing', 'Marketing'], ['support', 'Support'], ['product', 'Product'], ['people', 'People']];
const chip = (label, tone) => `<span class="chip chip-${tone || 'muted'}">${esc(label)}</span>`;

export default async function dataPage({ user }) {
  const root = document.getElementById('ms-root');
  if (user.role === 'member') { root.innerHTML = errorBox('Data & connections is for team leads and admins.'); return; }
  document.getElementById('ms-actions').innerHTML = `
    <button class="btn btn-outline btn-sm" id="d-test" title="One test call to each live system and each AI provider">Test connections & AI</button>
    <button class="btn btn-primary btn-sm" id="d-reload" title="Read the data room and live systems again in every tool">↻ Reload data</button>`;
  const st = { data: null, test: null };

  async function load() {
    root.innerHTML = '<div class="card"><div class="card-body v-muted"><span class="spinner spinner-sm"></span> Checking every data source…</div></div>';
    try { st.data = await api('/views/data'); render(); } catch (e) { root.innerHTML = errorBox(`Could not read the data sources: ${e.message}`); }
  }

  function render() {
    const d = st.data;
    const ds = d.datasets ?? [];
    const n = (src) => ds.filter((x) => x.source === src).length;
    const live = (d.connectors ?? []).filter((c) => c.state === 'live' || c.state === 'partly live').length;
    const ai = d.ai ?? {};
    const tested = st.test;
    const room = d.room ?? [], ties = d.ties ?? [];
    const roomMissing = room.filter((f) => f.from === 'missing').length, roomLive = room.filter((f) => f.from === 'live' || f.from === 'derived').length, roomExport = room.filter((f) => f.from === 'data room').length;
    const tiesOk = ties.filter((t) => t.ok).length;

    root.innerHTML = `
      <div class="data-kpis">
        <div class="kpi-tile"><div class="label">Data as of</div><div class="value">${esc(d.summary?.as_of ?? '—')}</div><div class="v-muted">the newest date in the data</div></div>
        <div class="kpi-tile${roomMissing ? ' warn' : ' good'}"><div class="label">Data room files</div><div class="value">${room.length - roomMissing} <small>of ${room.length}</small></div><div class="v-muted">${roomLive ? `${roomLive} live, ${roomExport} from the export` : 'all from the export (no live system yet)'}</div></div>
        <div class="kpi-tile"><div class="label">Live systems</div><div class="value">${live} <small>of ${(d.connectors ?? []).length}</small></div><div class="v-muted">connected and answering</div></div>
        <div class="kpi-tile${ties.length && tiesOk < ties.length ? ' warn' : ties.length ? ' good' : ''}"><div class="label">Summary files vs source</div><div class="value">${tiesOk} <small>of ${ties.length}</small></div><div class="v-muted">agree with the rows they add up</div></div>
        <div class="kpi-tile${ai.kind === 'none' ? ' warn' : ''}"><div class="label">AI</div><div class="value" style="font-size:18px">${ai.kind && ai.kind !== 'none' ? esc(ai.kind === 'anthropic' ? 'Claude' : ai.kind === 'gemini' ? 'Gemini' : 'LiteLLM') : 'Off'}</div><div class="v-muted">${ai.fallbacks?.length ? `then ${esc(ai.fallbacks.join(', '))}, then rules` : ai.kind === 'none' ? 'rules only' : 'then rules'}</div></div>
      </div>

      <div class="card">
        <div class="card-header"><div><h3 class="card-title">The data room, file by file</h3><div class="card-subtitle">Each file is read from its live system when that is set up; otherwise from the placeholder files in <code>platform/data/room</code>. Summary files (ARR bridge, ticket stats, spend, funnel) are rebuilt from live rows.</div></div></div>
        <div class="card-body room-groups">
          ${FOLDERS.map(([key, label], gi) => {
            const files = room.filter((f) => f.path.split('/')[0] === key);
            if (!files.length) {return '';}
            const bad = files.filter((f) => f.from === 'missing').length, lv = files.filter((f) => f.from === 'live' || f.from === 'derived').length;
            return `<details class="room-group"${gi === 0 && !bad ? '' : bad ? ' open' : ''}><summary><strong>${esc(label)}</strong> <span class="v-muted">${files.length} file${files.length === 1 ? '' : 's'}${lv ? ` · ${lv} live` : ''}</span>${bad ? ` ${chip(`${bad} missing`, 'red')}` : ''}</summary>
              <div class="table-responsive"><table class="table room-table"><thead><tr><th>File</th><th>Live system</th><th>Now from</th><th>Used by</th></tr></thead><tbody>
              ${files.map((f) => {
                const [lab, tone] = FROM[f.from] ?? [f.from, 'muted'];
                return `<tr><td><div class="cell-mono">${esc(f.path.split('/').slice(1).join('/'))}</div><div class="v-muted room-what">${esc(f.what)}</div></td>
                  <td><div>${esc(f.system)}</div><div class="v-muted room-api" title="${esc(f.api)}">${esc(f.api)}</div></td>
                  <td>${chip(f.from === 'live' && f.from_system ? `Live: ${f.from_system}` : lab, tone)}${f.rows !== null && f.rows !== undefined ? `<div class="v-muted room-what">${fmt(f.rows, 'number')} rows</div>` : ''}${f.absent?.length ? `<div class="v-muted room-what" title="Fields this export does not have; the tools manage without them">Not in this export: ${esc(f.absent.join(', ').replace(/_/g, ' '))}</div>` : ''}</td>
                  <td><div class="room-used">${(f.processes ?? []).length ? f.processes.map((id) => `<a class="proc-code" href="processes.html#${esc(id)}">${esc(id)}</a>`).join(' ') : '<span class="v-muted">reference</span>'}</div></td></tr>`;
              }).join('')}
              </tbody></table></div></details>`;
          }).join('')}
          ${d.unread?.length ? `<div class="alert alert-warning"><div class="alert-body"><strong>Not read yet:</strong> ${d.unread.map((f) => `<code>${esc(f)}</code>`).join(', ')}. No dataset recognises these file names: add them to <code>tools/lib/data/schema.ts</code>.</div></div>` : ''}
        </div>
      </div>

      ${ties.length ? `<div class="card">
        <div class="card-header"><div><h3 class="card-title">Summary files checked against their source</h3><div class="card-subtitle">The ARR bridge, monthly ticket stats, marketing spend and web funnel rebuilt from the rows they add up. With live systems the rebuild is used; with files it proves the export.</div></div></div>
        <div class="table-responsive"><table class="table"><thead><tr><th>File</th><th>Rebuilt from</th><th>Result</th></tr></thead><tbody>
          ${ties.map((t) => `<tr><td><strong>${esc(t.dataset)}</strong></td><td>${esc(t.against)}</td><td>${chip(t.ok ? 'agrees' : 'differs', t.ok ? 'green' : 'red')} <span class="v-muted" style="font-size:12px">${esc(t.detail)}</span></td></tr>`).join('')}
        </tbody></table></div></div>` : ''}

      <div class="row col-2">
        <div class="card">
          <div class="card-header"><div><h3 class="card-title">Live systems</h3><div class="card-subtitle">When a system is set up but fails, the tools use the data room file instead, and say so here.</div></div></div>
          <div class="table-responsive"><table class="table"><thead><tr><th>System</th><th>State</th><th>Details</th></tr></thead><tbody>
            ${(d.connectors ?? []).map((c) => {
              const t = tested?.systems?.find((x) => x.connector === c.connector);
              return `<tr><td><strong>${esc(c.connector)}</strong></td><td>${chip(c.state ?? c.mode, STATE_TONE[c.state] ?? 'muted')}${t && t.ok !== null ? `<div style="margin-top:4px">${chip(t.ok ? 'test passed' : 'test failed', t.ok ? 'green' : 'red')}</div>` : ''}</td>
                <td class="v-muted" style="font-size:12px">${c.datasets ? `<div>${esc(c.datasets)}</div>` : ''}${c.error ? `<div class="text-danger">${esc(c.error)}</div>` : ''}${c.needs ? `<details class="needs"><summary>How to connect</summary>Add to <code>platform/.env</code>: ${esc(c.needs)}</details>` : ''}${t && t.ok !== null ? `<div>${esc(t.message)}</div>` : ''}</td></tr>`;
            }).join('')}
          </tbody></table></div>
        </div>
        <div class="card">
          <div class="card-header"><div><h3 class="card-title">AI providers</h3><div class="card-subtitle">Tried in this order. If all fail, the rules answer and the screen says why.</div></div></div>
          <div class="card-body">
            ${(ai.providers ?? []).length ? `<ol class="ai-chain">${ai.providers.map((p) => {
              const t = tested?.ai?.find((x) => x.provider === p.kind);
              return `<li><strong>${esc(p.kind === 'anthropic' ? 'Claude (Anthropic)' : p.kind === 'gemini' ? 'Gemini (Google)' : 'LiteLLM proxy')}</strong> <span class="v-muted">${esc(p.model)}</span>${t ? ` ${chip(t.ok ? `answered in ${(t.ms / 1000).toFixed(1)} s` : t.message, t.ok ? 'green' : 'red')}` : ''}${t && !t.ok && t.detail ? `<div class="v-muted" style="font-size:11.5px">${esc(t.detail)}</div>` : ''}</li>`;
            }).join('')}<li><strong>Rules</strong> <span class="v-muted">always available</span></li></ol>` : '<p class="v-muted">No AI key is set, so every AI button uses the rules. Add <code>ANTHROPIC_API_KEY</code> or <code>GEMINI_API_KEY</code> to <code>platform/.env</code>.</p>'}
            ${ai.recent?.calls ? `<p class="v-muted" style="margin-top:10px">Recent calls: ${ai.recent.answered} of ${ai.recent.calls} answered by AI${ai.recent.answered < ai.recent.calls && ai.recent.last_error && ai.recent.last_error !== 'AI unavailable' ? `; last problem: ${esc(ai.recent.last_error)}` : ''}.</p>` : ''}
            ${!tested ? '<p class="v-muted" style="margin-top:6px">Press <em>Test connections & AI</em> to check each one now.</p>' : ''}
          </div>
        </div>
      </div>

      <details class="card tech-details"><summary class="card-header"><div><h3 class="card-title">Technical: datasets and column mapping</h3><div class="card-subtitle">The ${ds.length} datasets the tools load, with notes on columns. For troubleshooting a new export. Reported by ${esc(d.reported_by ?? 'a tool')}.</div></div></summary>
        <div class="card-header" style="border-top:0">
          <div class="segmented" role="radiogroup" aria-label="Show"><label><input type="radio" name="dsf" value="all" checked><span>All</span></label><label><input type="radio" name="dsf" value="missing"><span>Missing</span></label><label><input type="radio" name="dsf" value="problems"><span>Problems</span></label></div></div>
        <div class="table-responsive"><table class="table" id="ds-table"><thead><tr><th>Dataset</th><th>From</th><th>File or system</th><th class="text-end">Rows</th><th>Notes</th></tr></thead><tbody>
          ${ds.map((x) => {
            const [label, tone] = SOURCE[x.source] ?? [x.source, 'muted'];
            const link = (d.links ?? []).find((l) => l.dataset === x.entity);
            const notes = [x.note, x.missing?.length ? `missing columns: ${x.missing.join(', ')}` : '', x.absent?.length ? `not in this export (optional): ${x.absent.join(', ')}` : '', link && link.rate < 0.9 && x.entity !== 'leads' ? `${Math.round(link.rate * 100)}% linked to a customer` : ''].filter(Boolean).join(' · ');
            const problem = x.source === 'missing' || x.missing?.length || x.note;
            return `<tr data-src="${esc(x.source)}" data-problem="${problem ? 1 : 0}"><td><strong>${esc(x.entity.replace(/_/g, ' '))}</strong></td><td>${chip(label, tone)}</td><td class="cell-mono" style="font-size:12px">${esc(x.source === 'api' ? x.system : x.file)}</td><td class="text-end">${fmt(x.rows, 'number')}</td><td class="${problem ? 'text-danger' : 'v-muted'}" style="font-size:12px">${esc(notes)}</td></tr>`;
          }).join('')}
        </tbody></table></div>
      </details>



      <p class="v-muted" style="font-size:12px">Tools: ${(d.tools ?? []).map((t) => `${esc(t.name)} ${t.online ? '' : '(offline)'}`).join(' · ')}. Live systems refresh every 15 minutes; files on Reload.</p>`;
  }

  root.addEventListener('change', (e) => {
    if (e.target.name !== 'dsf') {return;}
    root.querySelectorAll('#ds-table tbody tr').forEach((tr) => { tr.hidden = e.target.value === 'missing' ? tr.dataset.src !== 'missing' : e.target.value === 'problems' ? tr.dataset.problem !== '1' : false; });
  });
  document.getElementById('d-reload').addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true; b.innerHTML = '<span class="spinner spinner-sm"></span> Reloading every tool…';
    try {
      const r = await api('/views/data/reload', { method: 'POST' });
      const bad = r.filter((x) => !x.ok);
      showToast(bad.length ? `Reloaded ${r.length - bad.length} of ${r.length} tools; failed: ${bad.map((x) => x.tool).join(', ')}` : `Reloaded ${r.length} tools. Data as of ${r[0]?.as_of ?? '?'}.`, { variant: bad.length ? 'warning' : 'success', duration: 5000 });
      await load();
    } catch (err) { showToast(err.message, { variant: 'error' }); }
    b.disabled = false; b.textContent = '↻ Reload data';
  });
  document.getElementById('d-test').addEventListener('click', async (e) => {
    const b = e.currentTarget; b.disabled = true; b.innerHTML = '<span class="spinner spinner-sm"></span> Testing (up to 30 s)…';
    try { st.test = await api('/views/data/test', { method: 'POST' }); render(); showToast('Test finished: see the badges below', { variant: 'info' }); } catch (err) { showToast(err.message, { variant: 'error' }); }
    b.disabled = false; b.textContent = 'Test connections & AI';
  });
  await load();
}
