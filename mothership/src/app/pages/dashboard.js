import { api } from '../api.js';
import { drawChart } from '../charts.js';
import { ICONS } from '../../v4/shell-render.js';
import { budgetBar, chip, dot, emptyState, errorBox, esc, fmt, money } from '../util.js';
import { smallMoney } from '../util.js';

export default async function dashboard({ user }) {
  const root = document.getElementById('ms-root');
  const hour = new Date().getHours();
  document.getElementById('ms-title').textContent = `Good ${hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}, ${user.name.split(' ')[0]}`;
  document.getElementById('ms-pretitle').textContent = `${user.title || user.role} · ${user.team}`;
  root.innerHTML = '<div class="card"><div class="card-body ms-muted"><span class="spinner spinner-sm"></span> Loading…</div></div>';
  let d;
  try { d = await api('/dashboard'); } catch (e) { root.innerHTML = errorBox(e.message); return; }

  const online = d.tools.filter((t) => t.online).length;
  const myBudget = d.budgets.reduce((a, b) => a + b.budget, 0);
  root.innerHTML = `
    <div class="ms-kpis">
      <div class="card ms-kpi"><div class="label">Tools available</div><div class="value">${d.tools.length}</div><div class="hint">${online} online</div></div>
      <div class="card ms-kpi${online < d.tools.length ? ' tone-red' : ' tone-green'}"><div class="label">Tool health</div><div class="value">${d.tools.length ? Math.round((online / d.tools.length) * 100) : 0}%</div><div class="hint">${d.tools.length - online} offline</div></div>
      <div class="card ms-kpi tone-coral"><div class="label">AI spend this month</div><div class="value">${fmt(d.spend.mtd, 'currency4')}</div><div class="hint">${d.spend.requests_mtd} requests · ${esc(d.spend.scope)}</div></div>
      <div class="card ms-kpi"><div class="label">Monthly AI budget</div><div class="value">${money(myBudget)}</div><div class="hint">${myBudget ? `${((d.spend.mtd / myBudget) * 100).toFixed(1)}% used` : 'no budget set'}</div></div>
    </div>
    <h2 style="font-size:13px;text-transform:uppercase;letter-spacing:.5px;color:var(--text-muted);margin:8px 0 12px">Your tools</h2>
    <div class="ms-tools">${d.tools.map(toolCard).join('') || `<div class="card">${emptyState('No tools yet', user.role === 'admin' ? 'Register one in Administration → Tool registry.' : 'Ask an admin to grant your team access to a tool.')}</div>`}</div>
    <div class="row col-8-4" style="margin-top:16px">
      <div class="card"><div class="card-header"><div class="card-title">AI spend per day</div><div class="card-subtitle">${esc(d.spend.scope)}, last 30 days</div></div><div class="card-body"><div class="ms-chart" id="spend-chart"></div></div></div>
      <div class="card"><div class="card-header"><div class="card-title">Budgets this month</div></div>
        <div class="table-responsive"><table class="table"><tbody>${d.budgets.map((b) => `<tr><td class="cell-strong">${esc(b.name)}</td><td style="width:45%">${budgetBar(b.spend_mtd, b.budget)}</td><td>${fmt(b.spend_mtd, 'currency4')} / ${money(b.budget)}</td></tr>`).join('')}</tbody></table></div>
      </div>
    </div>`;
  const days = d.spend.by_day;
  const el = document.getElementById('spend-chart');
  if (days.length) {
    drawChart(el, { kind: 'bar', labels: days.map((x) => x.day.slice(5)), series: [{ name: 'Spend', data: days.map((x) => Number(x.spend.toFixed(4))) }], valueFormat: smallMoney });
  } else {
    el.outerHTML = emptyState('No AI calls yet', 'Spend appears here as soon as a tool calls the LLM proxy.');
  }
}

function toolCard(t) {
  const items = t.summary?.items || [];
  return `<a class="card ms-tool-card" href="processes.html?tool=${encodeURIComponent(t.id)}" style="text-decoration:none;color:inherit">
    <div class="card-body">
      <div class="ms-gap" style="justify-content:space-between">
        <div class="ms-gap"><span class="stat-icon teal" style="width:34px;height:34px">${ICONS[t.icon] || ICONS.tool}</span><div><div class="cell-strong" style="font-size:14px">${esc(t.name)}</div><div class="ms-muted" style="font-size:12px">${dot(t.online)}${t.online ? 'online' : 'offline'}</div></div></div>
        ${t.processId ? chip(t.processId, 'primary') : ''}
      </div>
      <div class="desc">${esc(t.description)}</div>
      ${items.length ? `<div class="mini">${items.slice(0, 3).map((it) => `<div><b>${fmt(it.value, it.format || 'number')}</b><span>${esc(it.label)}</span></div>`).join('')}</div>` : ''}
      ${t.summary?.error ? `<div class="ms-muted" style="font-size:11.5px;margin-top:8px">Summary unavailable: ${esc(t.summary.error)}</div>` : ''}
    </div>
  </a>`;
}
