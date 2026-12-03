import { api } from '../api.js';
import { showModal } from '../../v4/modal.js';
import { chip, dot, errorBox, esc, relative } from '../util.js';

export default async function system() {
  const root = document.getElementById('ms-root');
  document.getElementById('ms-actions').innerHTML = '<button class="btn btn-outline" id="reload">Refresh</button>';
  const load = async () => {
    let d;
    try { d = await api('/system'); } catch (e) { root.innerHTML = errorBox(e.message); return; }
    const up = d.tools.filter((t) => t.online).length;
    root.innerHTML = `
      <div class="ms-kpis">
        <div class="card ms-kpi ${d.database.ok ? 'tone-green' : 'tone-red'}"><div class="label">Database</div><div class="value">${d.database.ok ? 'OK' : 'DOWN'}</div><div class="hint">Postgres</div></div>
        <div class="card ms-kpi ${d.llm_proxy.ok ? 'tone-green' : 'tone-red'}"><div class="label">LLM proxy</div><div class="value">${d.llm_proxy.ok ? 'OK' : 'DOWN'}</div><div class="hint">${d.llm_proxy.models} models · master key ${d.llm_proxy.master_key_set ? 'set' : 'missing'}</div></div>
        <div class="card ms-kpi ${up === d.tools.length ? 'tone-green' : 'tone-red'}"><div class="label">Tools online</div><div class="value">${up} / ${d.tools.length}</div><div class="hint">checked every ${Math.round(d.poll_ms / 1000)} s</div></div>
        <div class="card ms-kpi"><div class="label">Mothership</div><div class="value">v${esc(d.version)}</div><div class="hint">up ${Math.round(d.uptime_s / 60)} min · node ${esc(d.node)}</div></div>
      </div>
      <div class="card"><div class="card-header"><div class="card-title">Tools</div></div>
        <div class="table-responsive"><table class="table"><thead><tr><th>Tool</th><th>URL</th><th>Status</th><th>Last seen</th><th>Settings</th><th>Error</th><th></th></tr></thead><tbody>
        ${d.tools.map((t, i) => `<tr><td class="cell-strong">${esc(t.name)}</td><td class="cell-mono">${esc(t.url)}</td><td>${dot(t.online)}${t.online ? 'online' : 'offline'}${t.enabled ? '' : ` ${chip('disabled', 'red')}`}</td>
          <td>${t.last_seen_at ? esc(relative(t.last_seen_at)) : 'never'}</td>
          <td>v${t.config_version}${t.health?.platform ? (t.health.platform.config_version === t.config_version ? ` ${chip('in sync', 'green')}` : ` ${chip('pending', 'yellow')}`) : ''}</td>
          <td><span class="truncate">${esc(t.last_error || '')}</span></td><td><button class="btn btn-sm btn-outline" data-h="${i}">Health JSON</button></td></tr>`).join('')}
        </tbody></table></div></div>
      <div class="card" style="margin-top:16px"><div class="card-header"><div class="card-title">LLM proxy</div></div><div class="card-body"><dl class="ms-kv"><dt>Internal URL</dt><dd class="ms-mono">${esc(d.llm_proxy.url)}</dd><dt>Public URL</dt><dd class="ms-mono">${esc(d.llm_proxy.public_url)}</dd></dl></div></div>`;
    root.onclick = (e) => {
      const b = e.target.closest('[data-h]');
      if (b) {const t = d.tools[Number(b.dataset.h)]; showModal({ title: `${t.name} /health`, size: 'lg', body: `<pre class="ms-json">${esc(JSON.stringify(t.health, null, 2))}</pre>`, actions: [{ label: 'Close', variant: 'primary' }] });}
    };
  };
  document.getElementById('reload').addEventListener('click', load);
  await load();
}
