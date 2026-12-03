import { api } from '../api.js';
import { formModal } from '../forms.js';
import { showToast } from '../../v4/toast.js';
import { chip, emptyState, errorBox, esc } from '../util.js';

export default async function models() {
  const root = document.getElementById('ms-root');
  document.getElementById('ms-actions').innerHTML = '<button class="btn btn-primary" id="add">Add model</button>';
  let list = [];
  const load = async () => {
    try { list = await api('/admin/models'); } catch (e) { root.innerHTML = errorBox(e.message); return; }
    root.innerHTML = `<div class="card"><div class="card-header"><div><div class="card-title">Models on the LLM proxy</div><div class="card-subtitle">Tools ask for an alias (e.g. <span class="ms-mono">fast</span>), never a provider model, so you can swap providers here without touching a tool.</div></div></div>
      ${list.length ? `<div class="table-responsive"><table class="table"><thead><tr><th>Alias</th><th>Provider model</th><th>Source</th><th>$ / 1M in</th><th>$ / 1M out</th><th></th></tr></thead><tbody>
      ${list.map((m, i) => `<tr data-i="${i}"><td class="cell-strong cell-mono">${esc(m.model_name)}</td><td class="cell-mono">${esc(m.provider_model || '—')}</td>
        <td>${m.from_db ? chip('added here', 'blue') : chip('config.yaml')}</td>
        <td>${m.input_cost != null ? (m.input_cost * 1e6).toFixed(2) : '—'}</td><td>${m.output_cost != null ? (m.output_cost * 1e6).toFixed(2) : '—'}</td>
        <td style="text-align:end;white-space:nowrap"><button class="btn btn-sm btn-outline" data-act="test">Test</button>
        ${m.from_db ? '<button class="btn btn-sm btn-danger" data-act="del">Remove</button>' : ''}</td></tr>`).join('')}
      </tbody></table></div>` : emptyState('No models visible', 'Is the LLM proxy running?')}</div>`;
  };
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) {return;}
    const m = list[Number(b.closest('tr').dataset.i)];
    if (b.dataset.act === 'test') {
      b.setAttribute('aria-busy', 'true');
      const r = await api('/admin/models/test', { method: 'POST', body: { model: m.model_name } }).catch((err) => ({ ok: false, error: err.message }));
      b.removeAttribute('aria-busy');
      showToast(r.ok ? `${m.model_name} answered in ${r.latency_ms} ms` : `${m.model_name} failed: ${r.error}`, { variant: r.ok ? 'success' : 'error', duration: 6000 });
      return;
    }
    formModal({ title: `Remove ${m.model_name}?`, description: 'Tools that ask for this alias will start failing.', fields: [], submitLabel: 'Remove', variant: 'danger',
      onSubmit: async () => { await api(`/admin/models/${encodeURIComponent(m.id)}`, { method: 'DELETE' }); showToast('Model removed', { variant: 'success' }); load(); } });
  });
  document.getElementById('add').addEventListener('click', () => formModal({
    title: 'Add a model', submitLabel: 'Add model',
    description: 'Stored in the proxy database. Provider keys entered here are encrypted by LiteLLM; leave empty to use the key from the environment.',
    fields: [
      { key: 'model_name', label: 'Alias tools will use', required: true, placeholder: 'smart' },
      { key: 'provider_model', label: 'Provider model', required: true, placeholder: 'anthropic/claude-sonnet-4-5', help: 'LiteLLM format: provider/model' },
      { key: 'api_key', label: 'Provider API key', type: 'password' },
      { key: 'api_base', label: 'API base URL', placeholder: 'optional' },
      { key: 'input_cost', label: 'Input cost per token (USD)', type: 'number', min: 0 },
      { key: 'output_cost', label: 'Output cost per token (USD)', type: 'number', min: 0 }
    ],
    onSubmit: async (v) => {
      const body = Object.fromEntries(Object.entries(v).filter(([, x]) => x !== '' && x !== null));
      await api('/admin/models', { method: 'POST', body }); showToast('Model added', { variant: 'success' }); load();
    }
  }));
  await load();
}
