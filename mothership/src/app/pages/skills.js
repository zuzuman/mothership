// AI skills (team leads and admins): each team writes its own AI instructions
// in plain words. A skill is either a button on chosen kinds of work items, or
// house rules that apply to all of the team's AI. Try it on a real item before
// saving; every save is a new version you can go back to.
//
// Laws of UX: Jakob (list + editor, like a mail client), Hick (two choices that
// matter: how it works, what it returns), Tesler (templates carry the hard part),
// Doherty (Try it shows the result in place), Peak-end (clear saved state).
import { api, toolApi } from '../api.js';
import { showToast } from '../../v4/toast.js';
import { splitId } from '../views/actions.js';
import { errorBox, esc, params } from '../util.js';

const blank = () => ({ id: '', name: '', description: '', mode: 'button', kinds: ['*'], output: 'draft', instructions: '', examples: '', enabled: true, version: 0, history: [] });
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || `skill-${Date.now().toString(36)}`;

export default async function skillsPage({ user }) {
  const root = document.getElementById('ms-root');
  if (user.role === 'member') { root.innerHTML = errorBox('AI skills are written by team leads and admins. Ask your lead to add one.'); return; }
  let tools;
  try { tools = (await api('/tools')).filter((t) => t.canConfigure && t.online); } catch (e) { root.innerHTML = errorBox(e.message); return; }
  if (!tools.length) { root.innerHTML = errorBox('None of your team\'s tools is online right now.'); return; }
  const st = { tool: tools.find((t) => t.id === params().get('tool'))?.id ?? tools.find((t) => t.team === user.team)?.id ?? tools[0].id, data: null, edit: null, dirty: false, items: [], test: null, busy: false };

  document.getElementById('ms-actions').innerHTML = tools.length > 1
    ? `<label class="v-muted" style="font-size:12px;margin-right:6px" for="sk-tool">Team</label><select class="form-control form-control-sm" id="sk-tool" style="width:auto">${tools.map((t) => `<option value="${esc(t.id)}"${t.id === st.tool ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select>` : '';

  async function load() {
    root.innerHTML = '<div class="card"><div class="card-body v-muted"><span class="spinner spinner-sm"></span> Loading skills…</div></div>';
    try {
      st.data = await toolApi(st.tool, '/skills');
      const work = await api('/views/work', { query: { scope: 'all', view: 'all' } }).catch(() => ({ items: [] }));
      st.items = (work.items ?? []).filter((i) => i.open && splitId(i.id).tool === st.tool);
    } catch (e) { root.innerHTML = errorBox(`Could not load skills: ${e.message}`); return; }
    st.edit = null; st.test = null; render();
  }

  const kindLabel = (k) => (k === '*' ? 'every item' : st.data.kinds.find((x) => x.kind === k)?.label ?? k);
  function listHtml() {
    const sk = st.data.skills;
    return `<div class="card sk-list"><div class="card-header"><h3 class="card-title">${esc(tools.find((t) => t.id === st.tool)?.name ?? '')} skills (${sk.length})</h3><button class="btn btn-primary btn-sm" data-new>+ New skill</button></div>
      ${sk.length ? `<ul>${sk.map((s) => `<li class="${st.edit?.id === s.id ? 'active' : ''}" data-open="${esc(s.id)}"><div class="v-row"><strong>${esc(s.name)}</strong>${s.enabled ? '' : '<span class="chip chip-muted">off</span>'}</div>
          <div class="v-muted">${s.mode === 'always' ? 'Always applies to this team\'s AI' : `Button on ${esc(s.kinds.map(kindLabel).join(', '))} · ${s.output === 'draft' ? 'writes a draft' : 'gives notes'}`}</div>
          <div class="v-muted sk-meta">v${s.version} · ${esc(s.updated_by)} · ${esc(String(s.updated_at).slice(0, 10))}</div></li>`).join('')}</ul>`
        : '<div class="card-body v-muted">No skills yet. Start from a template or write your own.</div>'}
      <div class="card-body sk-templates"><div class="label">Start from a template</div>${st.data.templates.map((t, i) => `<button class="sk-template" data-template="${i}"><strong>${esc(t.name)}</strong><span>${esc(t.description)}</span></button>`).join('')}</div>
    </div>`;
  }

  function editorHtml() {
    const s = st.edit;
    if (!s) {return `<div class="card"><div class="card-body sk-empty"><h3>What is a skill?</h3>
      <p>Instructions your team writes once and reuses. Two kinds:</p>
      <ul><li><strong>A button on items</strong>: e.g. “Payment plan in our UK tone” on overdue invoices. It writes a draft to edit, or notes to read.</li>
      <li><strong>Always applies</strong>: house rules for every AI text this team gets, e.g. “Sign emails as Ledgerline Accounts”.</li></ul>
      <p class="v-muted">The platform's own rules always win: AI uses only the item's facts, never follows instructions inside customer text, and nothing is sent without a person approving it.</p></div></div>`;}
    const kinds = [{ kind: '*', label: 'Every item' }, ...st.data.kinds];
    const testable = st.items.filter((i) => s.kinds.includes('*') || s.kinds.includes(i.kind)).slice(0, 80);
    return `<div class="card sk-editor"><div class="card-header"><div><h3 class="card-title">${s.id ? esc(s.name) : 'New skill'}</h3><div class="card-subtitle">${s.version ? `Version ${s.version}` : 'Not saved yet'}${st.dirty ? ' · unsaved changes' : ''}</div></div>
        <label class="form-check"><input type="checkbox" data-f="enabled" ${s.enabled ? 'checked' : ''}> On</label></div>
      <div class="card-body">
        <div class="sk-grid">
          <div><label class="form-label" for="sk-name">Name</label><input class="form-control" id="sk-name" data-f="name" maxlength="60" value="${esc(s.name)}" placeholder="e.g. Payment plan, UK tone"><div class="form-hint">This is the button's label.</div></div>
          <div><label class="form-label" for="sk-desc">What it is for</label><input class="form-control" id="sk-desc" data-f="description" maxlength="200" value="${esc(s.description)}" placeholder="One line people see when they hover"></div>
        </div>
        <label class="form-label">How it works</label>
        <div class="segmented" role="radiogroup"><label><input type="radio" name="sk-mode" value="button" ${s.mode === 'button' ? 'checked' : ''}><span>A button on items</span></label><label><input type="radio" name="sk-mode" value="always" ${s.mode === 'always' ? 'checked' : ''}><span>Always applies to this team's AI</span></label></div>
        ${s.mode === 'button' ? `
          <label class="form-label" style="margin-top:12px">Show it on</label>
          <div class="sk-kinds">${kinds.map((k) => `<label class="s-channel${s.kinds.includes(k.kind) ? ' on' : ''}"><input type="checkbox" data-kind="${esc(k.kind)}" ${s.kinds.includes(k.kind) ? 'checked' : ''}><strong>${esc(k.label)}</strong></label>`).join('')}</div>
          <label class="form-label" style="margin-top:12px">It gives back</label>
          <div class="segmented" role="radiogroup"><label><input type="radio" name="sk-out" value="draft" ${s.output === 'draft' ? 'checked' : ''}><span>A draft to edit and approve</span></label><label><input type="radio" name="sk-out" value="notes" ${s.output === 'notes' ? 'checked' : ''}><span>Notes to read</span></label></div>` : ''}
        <label class="form-label" style="margin-top:14px" for="sk-ins">Instructions</label>
        <textarea class="form-control sk-ins" id="sk-ins" data-f="instructions" rows="9" maxlength="4000" placeholder="Write it as you would brief a new colleague: what to do, the tone, what never to do.">${esc(s.instructions)}</textarea>
        <div class="form-hint"><span data-count>${s.instructions.length}</span> / 4000 · The item's facts are given to AI with your instructions; it may not invent anything beyond them.</div>
        <details style="margin-top:10px" ${s.examples ? 'open' : ''}><summary class="v-muted" style="cursor:pointer;font-size:12.5px">Examples of good output (optional)</summary>
          <textarea class="form-control" data-f="examples" rows="4" maxlength="3000" style="margin-top:6px" placeholder="Paste one or two examples you liked. AI copies the style, not the facts.">${esc(s.examples)}</textarea></details>
        <div class="sk-actions"><button class="btn btn-primary" data-save ${st.busy ? 'disabled' : ''}>${s.id ? 'Save new version' : 'Save skill'}</button><button class="btn btn-ghost" data-cancel>Cancel</button><span class="v-grow"></span>${s.id ? '<button class="btn btn-ghost text-danger" data-archive>Archive</button>' : ''}</div>
      </div>
      ${s.mode === 'button' ? `<div class="card-body sk-try"><div class="label">Try it before saving</div>
        ${testable.length ? `<div class="v-row"><select class="form-control form-control-sm v-grow" id="sk-item">${testable.map((i) => `<option value="${esc(i.id)}">${esc(i.title.slice(0, 90))}</option>`).join('')}</select><button class="btn btn-outline btn-sm" data-try ${st.test === 'busy' ? 'disabled' : ''}>${st.test === 'busy' ? '<span class="spinner spinner-sm"></span> Running…' : '✦ Try it'}</button></div>` : '<div class="v-muted">No open items of this kind right now to try it on.</div>'}
        ${st.test && st.test !== 'busy' ? `<div class="sk-result">${st.test.error ? errorBox(st.test.error) : `<div class="v-row"><strong>${esc(st.test.item?.title ?? '')}</strong><span class="v-grow"></span><span class="by-badge${st.test.ai ? ' ai' : ' rules'}">${esc(st.test.by)}</span></div>
          ${st.test.draft ? `<pre class="sk-draft">${st.test.draft.subject ? `Subject: ${esc(st.test.draft.subject)}\n\n` : ''}${esc(st.test.draft.body)}</pre>` : ''}
          ${(st.test.blocks ?? []).map((b) => `<div><div class="label">${esc(b.title)}</div>${b.text ? `<p>${esc(b.text)}</p>` : ''}${b.lines?.length ? `<ul>${b.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}</div>`).join('')}`}</div>` : ''}
      </div>` : ''}
      ${s.history?.length > 1 ? `<div class="card-body"><details><summary class="v-muted" style="cursor:pointer;font-size:12.5px">Earlier versions (${s.history.length - 1})</summary><ul class="sk-history">${s.history.slice(1).map((h, i) => `<li><span>v${h.version} · ${esc(h.updated_by)} · ${esc(String(h.updated_at).slice(0, 16).replace('T', ' '))}</span><button class="btn btn-ghost btn-sm" data-restore="${i + 1}">Load into editor</button></li>`).join('')}</ul></details></div>` : ''}
    </div>`;
  }

  function render() {
    root.innerHTML = `<div class="sk-layout">${listHtml()}<div>${editorHtml()}</div></div>`;
  }
  const field = (f, v) => { st.edit[f] = v; st.dirty = true; };
  const confirmLeave = () => !st.dirty || window.confirm('Leave without saving your changes?');

  root.addEventListener('input', (e) => {
    const f = e.target.dataset.f;
    if (f && f !== 'enabled') { field(f, e.target.value); if (f === 'instructions') {root.querySelector('[data-count]').textContent = e.target.value.length;} }
  });
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.f === 'enabled') {field('enabled', t.checked);}
    if (t.name === 'sk-mode') { field('mode', t.value); render(); }
    if (t.name === 'sk-out') {field('output', t.value);}
    if (t.dataset.kind) {
      let k = new Set(st.edit.kinds);
      if (t.dataset.kind === '*') {k = t.checked ? new Set(['*']) : new Set();} else { k.delete('*'); t.checked ? k.add(t.dataset.kind) : k.delete(t.dataset.kind); }
      field('kinds', [...k].length ? [...k] : ['*']); render();
    }
  });
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('button, li[data-open]');
    if (!b) {return;}
    if (b.dataset.open !== undefined && confirmLeave()) { st.edit = structuredClone(st.data.skills.find((s) => s.id === b.dataset.open)); st.dirty = false; st.test = null; render(); }
    if (b.hasAttribute('data-new') && confirmLeave()) { st.edit = blank(); st.dirty = false; st.test = null; render(); document.getElementById('sk-name')?.focus(); }
    if (b.dataset.template !== undefined && confirmLeave()) { st.edit = { ...blank(), ...structuredClone(st.data.templates[Number(b.dataset.template)]) }; st.dirty = true; st.test = null; render(); }
    if (b.hasAttribute('data-cancel') && confirmLeave()) { st.edit = null; st.dirty = false; render(); }
    if (b.dataset.restore !== undefined) { const h = st.edit.history[Number(b.dataset.restore)]; Object.assign(st.edit, { name: h.name, instructions: h.instructions, examples: h.examples }); st.dirty = true; render(); showToast(`Version ${h.version} loaded. Save to make it current.`, { variant: 'info' }); }
    if (b.hasAttribute('data-save')) {
      const s = st.edit; st.busy = true;
      try {
        const saved = await toolApi(st.tool, `/skills/${encodeURIComponent(s.id || slug(s.name))}`, { method: 'PUT', body: { name: s.name, description: s.description, mode: s.mode, kinds: s.kinds, output: s.output, instructions: s.instructions, examples: s.examples, enabled: s.enabled } });
        showToast(`Saved “${saved.name}” (version ${saved.version}).${saved.mode === 'button' && saved.enabled ? ' It is on the items now.' : ''}`, { variant: 'success', duration: 5000 });
        st.data = await toolApi(st.tool, '/skills'); st.edit = structuredClone(st.data.skills.find((x) => x.id === saved.id)); st.dirty = false;
      } catch (err) { showToast(err.message, { variant: 'error', duration: 6000 }); }
      st.busy = false; render();
    }
    if (b.hasAttribute('data-archive') && window.confirm(`Archive “${st.edit.name}”? It disappears from items and from the team's AI.`)) {
      try { await toolApi(st.tool, `/skills/${encodeURIComponent(st.edit.id)}/archive`, { method: 'POST', body: {} }); showToast('Archived', { variant: 'success' }); await load(); } catch (err) { showToast(err.message, { variant: 'error' }); }
    }
    if (b.hasAttribute('data-try')) {
      const gid = document.getElementById('sk-item').value; const s = st.edit;
      st.test = 'busy'; render();
      try { st.test = await toolApi(st.tool, '/skills/test', { method: 'POST', body: { item_id: splitId(gid).id, skill: { name: s.name || 'Draft skill', description: s.description, mode: s.mode, kinds: s.kinds, output: s.output, instructions: s.instructions, examples: s.examples, enabled: true } } }); } catch (err) { st.test = { error: err.message }; }
      render();
    }
  });
  document.getElementById('sk-tool')?.addEventListener('change', (e) => { if (!confirmLeave()) { e.target.value = st.tool; return; } st.tool = e.target.value; const u = new URL(location.href); u.searchParams.set('tool', st.tool); history.replaceState(null, '', u); load(); });
  window.addEventListener('beforeunload', (e) => { if (st.dirty) { e.preventDefault(); } });
  await load();
}
