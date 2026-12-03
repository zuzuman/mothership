import { api } from '../api.js';
import { drawChart } from '../charts.js';
import { budgetBar, emptyState, errorBox, esc, fmt, money } from '../util.js';
import { smallMoney } from '../util.js';

export default async function costs() {
  const root = document.getElementById('ms-root');
  document.getElementById('ms-actions').innerHTML = `<select class="form-control" id="days" style="height:32px;width:auto">
    ${[7, 30, 90, 365].map((d) => `<option value="${d}"${d === 30 ? ' selected' : ''}>Last ${d} days</option>`).join('')}</select>`;
  const load = async () => {
    root.innerHTML = '<div class="card"><div class="card-body ms-muted"><span class="spinner spinner-sm"></span> Loading…</div></div>';
    let d;
    try { d = await api('/costs', { query: { days: document.getElementById('days').value } }); } catch (e) { root.innerHTML = errorBox(e.message); return; }
    document.getElementById('ms-pretitle').textContent = `Insights · ${d.scope}`;
    const group = (title, rows, budgets) => `
      <div class="card"><div class="card-header"><div class="card-title">${esc(title)}</div></div>
        ${rows.length ? `<div class="table-responsive"><table class="table"><thead><tr><th>Name</th><th>Requests</th><th>Tokens</th><th>Spend</th>${budgets ? '<th>Budget (month)</th>' : ''}</tr></thead><tbody>
        ${rows.map((r) => { const b = budgets?.find((x) => x.team === r.key); return `<tr><td class="cell-strong">${esc(r.key)}</td><td>${fmt(r.requests, 'number')}</td><td>${fmt(r.tokens, 'number')}</td><td>${fmt(r.spend, 'currency4')}</td>${budgets ? `<td style="min-width:160px">${b ? budgetBar(b.spend_mtd, b.budget) : '<span class="ms-muted">—</span>'}</td>` : ''}</tr>`; }).join('')}
        </tbody></table></div>` : emptyState('No requests in this period')}
      </div>`;
    root.innerHTML = `
      <div class="ms-kpis">
        <div class="card ms-kpi tone-coral"><div class="label">Spend</div><div class="value">${fmt(d.total_spend, 'currency4')}</div><div class="hint">last ${d.days} days</div></div>
        <div class="card ms-kpi"><div class="label">Requests</div><div class="value">${fmt(d.total_requests, 'number')}</div></div>
        <div class="card ms-kpi"><div class="label">Tokens</div><div class="value">${fmt(d.total_tokens, 'number')}</div></div>
        <div class="card ms-kpi"><div class="label">Cost per request</div><div class="value">${d.total_requests ? fmt(d.total_spend / d.total_requests, 'currency4') : '—'}</div></div>
      </div>
      <div class="card" style="margin-bottom:16px"><div class="card-header"><div class="card-title">Spend per day</div></div><div class="card-body"><div class="ms-chart" id="c-day"></div></div></div>
      <div class="row col-2">${group('By team', d.by_team, d.budgets)}${group('By process', d.by_process)}</div>
      <div class="row col-2">${group('By tool', d.by_tool)}${group('By model', d.by_model)}</div>
      <div class="row col-1">${group('By user', d.by_user)}</div>
      <div class="card"><div class="card-header"><div class="card-title">Recent requests</div><div class="card-subtitle">Latest 100 calls through the LLM proxy</div></div>
        ${d.recent.length ? `<div class="table-responsive"><table class="table"><thead><tr><th>When</th><th>Tool</th><th>Process</th><th>Team</th><th>User</th><th>Model</th><th>Tokens</th><th>Cost</th></tr></thead><tbody>
        ${d.recent.map((l) => `<tr><td>${fmt(l.startTime, 'datetime')}</td><td>${esc(l.tool)}</td><td>${esc(l.process)}</td><td>${esc(l.team)}</td><td>${esc(l.user)}</td><td class="cell-mono">${esc(l.model)}</td><td>${fmt(l.totalTokens, 'number')}</td><td>${fmt(l.spend, 'currency4')}</td></tr>`).join('')}
        </tbody></table></div>` : emptyState('No requests yet')}</div>`;
    const el = document.getElementById('c-day');
    if (d.by_day.length) {drawChart(el, { kind: 'bar', labels: d.by_day.map((x) => x.day.slice(5)), series: [{ name: 'Spend', data: d.by_day.map((x) => Number(x.spend.toFixed(5))) }], valueFormat: smallMoney });}
    else {el.outerHTML = emptyState('No spend in this period');}
    void money;
  };
  document.getElementById('days').addEventListener('change', load);
  await load();
}
