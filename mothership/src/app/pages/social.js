// Social posts (MKT-6): write a post for LinkedIn, Facebook and X with AI from
// a blog post, a content gap, competitor news or your own words; edit each
// version with a live length counter and rule checks; send for approval.
// Approval happens on Today (nothing is published from this page). The right
// column shows the queue and how posts are doing.
//
// Laws of UX: Jakob (previews look like the channel), Doherty (counter and
// checks update as you type; spinner with expected wait on AI), Von Restorff
// (one primary action per step), Miller (three steps: source, channels, write),
// Peak-end (clear confirmation and where to approve).
import { toolApi } from '../api.js';
import { showToast } from '../../v4/toast.js';
import { errorBox, esc, fmt } from '../util.js';

const TOOL = 'marketing';
const STATE = { draft: ['To approve', 'blue'], scheduled: ['Scheduled', 'purple'], published: ['Published', 'green'], manual: ['Post by hand', 'yellow'], failed: ['Failed', 'red'], dropped: ['Dropped', 'muted'] };
const chip = (label, tone) => `<span class="chip chip-${tone}">${esc(label)}</span>`;
const lengthOn = (channel, text) => (channel === 'X' ? text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)).length : text.length);

export default async function socialPage() {
  const root = document.getElementById('ms-root');
  root.innerHTML = '<div class="card"><div class="card-body v-muted"><span class="spinner spinner-sm"></span> Loading…</div></div>';
  // Each part loads on its own. Whatever does not answer gets a placeholder,
  // and writing a post in your own words always works.
  const [srcRes, perfRes] = await Promise.allSettled([toolApi(TOOL, '/mkt6/sources'), toolApi(TOOL, '/mkt6/performance')]);
  if (srcRes.status === 'rejected' && (srcRes.reason?.status === 403 || srcRes.reason?.status === 404 && /not found or no access|not registered/.test(srcRes.reason?.message ?? ''))) {
    root.innerHTML = errorBox('Social posts belongs to the Marketing team.'); return;
  }
  const PLACEHOLDER_SOURCES = { blog: [], topics: [], news: [], best_slots: [], warnings: [],
    channels: [{ name: 'LinkedIn', limit: 3000, connected: false }, { name: 'Facebook', limit: 63206, connected: false }, { name: 'X', limit: 280, connected: false }] };
  const src = srcRes.status === 'fulfilled' ? srcRes.value : { ...PLACEHOLDER_SOURCES, warnings: ['The Marketing tool is not answering right now, so blog posts, content gaps and news are not listed. You can still write in your own words.'] };
  const perf = perfRes.status === 'fulfilled' ? perfRes.value : null;
  const st = { kind: src.blog.length ? 'blog' : 'free', id: src.blog[0]?.id ?? '', brief: '', channels: new Set(['LinkedIn']), link: src.blog[0]?.link ?? '', when: '', result: null, busy: false };

  root.innerHTML = `${src.warnings?.length ? `<div class="alert alert-warning" style="margin-bottom:14px"><div class="alert-body"><strong>Some parts did not load.</strong> ${src.warnings.map(esc).join(' · ')}</div></div>` : ''}<div class="social-layout">
    <div class="card social-compose"><div class="card-header"><div><h3 class="card-title">New post</h3><div class="card-subtitle">AI writes a version per channel. You edit, then send for approval: nothing is published from here.</div></div></div>
      <div class="card-body" id="s-form"></div>
      <div id="s-result"></div>
    </div>
    <aside class="social-side">
      <div class="card"><div class="card-header"><h3 class="card-title">How posts are doing</h3><a class="btn btn-ghost btn-sm" href="insights.html#mkt6-engagement">Insights →</a></div><div class="card-body" id="s-perf"></div></div>
      <div class="card"><div class="card-header"><h3 class="card-title">Your posts</h3><a class="btn btn-ghost btn-sm" href="index.html?process=MKT-6">Approve on Today →</a></div><div id="s-queue"></div></div>
    </aside>
  </div>`;
  const $ = (id) => document.getElementById(id);

  function options() {
    const list = st.kind === 'blog' ? src.blog : st.kind === 'topic' ? src.topics : st.kind === 'news' ? src.news : [];
    return list.map((o) => `<option value="${esc(o.id)}"${o.id === st.id ? ' selected' : ''}>${esc(o.title)}${o.date ? ` (${esc(o.date)})` : o.mentions ? ` (${o.mentions} asks)` : ''}</option>`).join('');
  }
  function renderForm() {
    $('s-form').innerHTML = `
      <div class="s-step"><div class="s-num">1</div><div class="v-grow">
        <label class="form-label">Start from</label>
        <div class="segmented" role="radiogroup" aria-label="Start from">
          ${[['blog', 'Blog post'], ['topic', 'Content gap'], ['news', 'Competitor news'], ['free', 'Your own words']].map(([k, l]) => `<label><input type="radio" name="s-kind" value="${k}" ${st.kind === k ? 'checked' : ''}><span>${l}</span></label>`).join('')}
        </div>
        ${st.kind !== 'free' ? `<select class="form-control" id="s-id" style="margin-top:8px" aria-label="Source">${options() || '<option value="">Nothing here yet</option>'}</select>` : ''}
        <textarea class="form-control" id="s-brief" rows="${st.kind === 'free' ? 4 : 2}" style="margin-top:8px" placeholder="${st.kind === 'free' ? 'What is the post about? Facts only: AI will not add any.' : 'Anything to stress? (optional)'}">${esc(st.brief)}</textarea>
        ${st.kind === 'news' ? '<div class="form-hint">Posts about competitors are checked: keep them factual.</div>' : ''}
      </div></div>
      <div class="s-step"><div class="s-num">2</div><div class="v-grow">
        <label class="form-label">Channels</label>
        <div class="s-channels">${src.channels.map((c) => `<label class="s-channel${st.channels.has(c.name) ? ' on' : ''}"><input type="checkbox" value="${esc(c.name)}" ${st.channels.has(c.name) ? 'checked' : ''}><strong>${esc(c.name)}</strong><span>${c.connected ? 'publishes on approval' : 'you post it by hand'}</span></label>`).join('')}</div>
        <div class="s-row2">
          <div><label class="form-label" for="s-link">Link</label><input class="form-control" id="s-link" placeholder="https://…" value="${esc(st.link)}"></div>
          <div><label class="form-label" for="s-when">Publish</label><input class="form-control" id="s-when" type="datetime-local" value="${esc(st.when)}"><div class="form-hint">Empty: when approved.${src.best_slots?.length ? ` Works best: ${esc(src.best_slots.join(', '))}.` : ''}</div></div>
        </div>
      </div></div>
      <div class="s-step"><div class="s-num">3</div><div class="v-grow">
        <button class="btn btn-primary" id="s-gen" ${st.busy ? 'disabled' : ''}>${st.busy ? '<span class="spinner spinner-sm"></span> Writing… usually 5-15 seconds' : '✦ Write with AI'}</button>
        <span class="v-muted" style="font-size:12px;margin-left:8px">${st.result ? 'Writing again replaces the drafts below.' : ''}</span>
      </div></div>`;
  }

  function checksHtml(checks) {
    return checks.length ? `<ul class="s-checks">${checks.map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '!'} ${esc(c.label)}${c.value ? `: <span>${esc(c.value)}</span>` : ''}</li>`).join('')}</ul>` : '';
  }
  function renderResult() {
    const r = st.result;
    if (!r) { $('s-result').innerHTML = ''; return; }
    $('s-result').innerHTML = `<div class="card-body s-result">
      <div class="v-row"><strong>Drafts</strong><span class="by-badge${/^AI/.test(r.written_by) ? ' ai' : ' rules'}">${esc(/^AI/.test(r.written_by) ? `✦ ${r.written_by}` : r.written_by)}</span>${r.suggested_time ? `<span class="v-muted" style="font-size:12px">Suggested time: ${esc(r.suggested_time)}</span>` : ''}</div>
      ${r.notes ? `<p class="v-muted" style="font-size:12.5px;margin:6px 0 0">${esc(r.notes)}</p>` : ''}
      ${r.posts.map((p, i) => `<div class="s-preview ch-${esc(p.channel.toLowerCase())}" data-i="${i}">
        <div class="s-preview-head"><span class="s-avatar">L</span><div><strong>Ledgerline</strong><div class="v-muted">${esc(p.channel)} · ${p.connected ? 'publishes on approval' : 'post by hand'}</div></div><span class="v-grow"></span><span class="s-count" data-count="${i}"></span></div>
        <textarea class="s-text" data-text="${i}" rows="${p.channel === 'X' ? 4 : 8}" aria-label="${esc(p.channel)} post">${esc(p.text)}</textarea>
        <div data-checks="${i}">${checksHtml(p.checks)}</div>
      </div>`).join('')}
      <div class="s-send"><button class="btn btn-primary" id="s-send">Send ${r.posts.length} for approval</button><span class="v-muted">They appear on Today. Nothing is published until someone approves.</span></div>
    </div>`;
    r.posts.forEach((p, i) => updateCount(i));
  }
  function updateCount(i) {
    const p = st.result.posts[i];
    const n = lengthOn(p.channel, p.text);
    const el = root.querySelector(`[data-count="${i}"]`);
    if (el) { el.textContent = p.limit > 5000 ? `${n} characters (aim for under 500)` : `${n} / ${p.limit}`; el.classList.toggle('over', n > p.limit); el.classList.toggle('warn', p.limit > 5000 && n > 500); }
  }
  let timer;
  function recheck(i) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const p = st.result.posts[i];
      try { p.checks = await toolApi(TOOL, '/mkt6/check', { method: 'POST', body: { channel: p.channel, text: p.text } }); const el = root.querySelector(`[data-checks="${i}"]`); if (el) {el.innerHTML = checksHtml(p.checks);} } catch { /* keep old checks */ }
    }, 500);
  }

  function renderPerf() {
    if (!perf) {
      $('s-perf').innerHTML = `<div class="s-kpis s-placeholder">${['Posts (90 days)', 'Impressions', 'Engagement', 'Clicks'].map((l) => `<div><span>${l}</span><strong>—</strong></div>`).join('')}</div>
        <div class="v-muted" style="font-size:12px">Engagement did not load. It is collected from the channels every few hours; numbers appear here when they answer.</div>`;
      return;
    }
    const ch = perf.by_channel ?? [];
    $('s-perf').innerHTML = `<div class="s-kpis">
        <div><span>Posts (90 days)</span><strong>${fmt(perf.posts, 'number')}</strong></div>
        <div><span>Impressions</span><strong>${fmt(perf.impressions, 'number')}</strong></div>
        <div><span>Engagement</span><strong>${(perf.rate * 100).toFixed(1)}%</strong></div>
        <div><span>Clicks</span><strong>${fmt(perf.clicks, 'number')}</strong></div></div>
      ${ch.length ? `<table class="table s-mini"><thead><tr><th>Channel</th><th class="text-end">Posts</th><th class="text-end">Engagement</th></tr></thead><tbody>${ch.map((c) => `<tr><td>${esc(c.key)}</td><td class="text-end">${c.posts}</td><td class="text-end">${(c.rate * 100).toFixed(1)}%</td></tr>`).join('')}</tbody></table>` : ''}
      ${perf.best_slots?.length ? `<div class="v-muted" style="font-size:12px">Best times: ${esc(perf.best_slots.map((s) => s.key).join(', '))}</div>` : ''}`;
  }
  async function renderQueue() {
    let posts = [];
    try { posts = await toolApi(TOOL, '/mkt6/posts'); } catch (e) {
      $('s-queue').innerHTML = '<div class="card-body s-placeholder-text">Your posts are not available right now. Posts you send for approval are still saved; try again in a minute.</div>';
      return;
    }
    $('s-queue').innerHTML = posts.length ? `<ul class="s-queue">${posts.slice(0, 30).map((p) => {
      const [label, tone] = STATE[p.state] ?? [p.state, 'muted'];
      return `<li><div class="v-row">${chip(label, tone)}<strong>${esc(p.channel)}</strong><span class="v-grow"></span><span class="v-muted" style="font-size:11.5px">${esc((p.published_at || p.scheduled_at || p.created_at || '').slice(0, 16))}</span></div>
        <div class="s-q-text">${esc(p.text.split('\n')[0].slice(0, 120))}</div>
        ${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener" style="font-size:12px">Open post ↗</a>` : ''}${p.metrics ? ` <span class="v-muted" style="font-size:12px">${fmt(p.metrics.impressions, 'number')} impressions · ${fmt((p.metrics.reactions ?? 0) + (p.metrics.comments ?? 0) + (p.metrics.shares ?? 0), 'number')} reactions</span>` : p.state === 'published' ? ` <span class="v-muted" style="font-size:12px">${p.platform_id ? `Engagement: waiting for ${esc(p.channel)}` : 'Posted by hand: no engagement data'}</span>` : ''}
        ${p.state === 'failed' && p.error ? `<div class="text-danger" style="font-size:12px">${esc(p.error.slice(0, 160))}</div>` : ''}</li>`;
    }).join('')}</ul>` : '<div class="card-body v-muted">No posts yet. Write one on the left.</div>';
  }

  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 's-kind') { st.kind = t.value; const list = st.kind === 'blog' ? src.blog : st.kind === 'topic' ? src.topics : st.kind === 'news' ? src.news : []; st.id = list[0]?.id ?? ''; st.link = st.kind === 'blog' ? (list[0]?.link ?? '') : ''; renderForm(); }
    if (t.id === 's-id') { st.id = t.value; if (st.kind === 'blog') { st.link = src.blog.find((b) => b.id === st.id)?.link ?? ''; $('s-link').value = st.link; } }
    if (t.closest('.s-channels')) { t.checked ? st.channels.add(t.value) : st.channels.delete(t.value); t.closest('.s-channel').classList.toggle('on', t.checked); }
    if (t.id === 's-when') {st.when = t.value;}
  });
  root.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 's-brief') {st.brief = t.value;}
    if (t.id === 's-link') {st.link = t.value;}
    if (t.dataset.text !== undefined) { const i = Number(t.dataset.text); st.result.posts[i].text = t.value; updateCount(i); recheck(i); }
  });
  root.addEventListener('click', async (e) => {
    if (e.target.closest('#s-gen')) {
      if (!st.channels.size) { showToast('Pick at least one channel.', { variant: 'warning' }); return; }
      if (st.kind === 'free' && !st.brief.trim()) { $('s-brief').focus(); showToast('Write what the post is about first.', { variant: 'warning' }); return; }
      st.busy = true; renderForm();
      try {
        st.result = await toolApi(TOOL, '/mkt6/generate', { method: 'POST', body: { source: { kind: st.kind, id: st.id }, brief: st.brief, channels: [...st.channels], link: st.link } });
        if (!/^AI/.test(st.result.written_by)) {showToast('AI was not available: these are plain drafts from the source. Edit before sending.', { variant: 'warning', duration: 5000 });}
      } catch (err) {
        // The tool or AI did not answer: placeholder drafts from what you picked, so you can still edit and send.
        const title = st.kind === 'free' ? st.brief : ((st.kind === 'blog' ? src.blog : st.kind === 'topic' ? src.topics : src.news).find((o) => o.id === st.id)?.title ?? st.brief);
        st.result = { written_by: 'placeholder (the tool did not answer)', notes: 'Placeholder drafts: AI or the Marketing tool did not answer. Write the post yourself; the checks run when you send it.', link: st.link, topic: st.kind === 'blog' ? 'blog' : 'other', source: { kind: st.kind, id: st.id, title },
          posts: [...st.channels].map((name) => { const ch = src.channels.find((c) => c.name === name) ?? { limit: 3000, connected: false }; const text = name === 'X' ? `${title}`.slice(0, 250) + (st.link ? ` ${st.link}` : '') : `${title}${st.brief && st.kind !== 'free' ? `\n\n${st.brief}` : ''}${st.link ? `\n\n${st.link}` : ''}`; return { channel: name, text, limit: ch.limit, connected: ch.connected, checks: [] }; }) };
        showToast('The tool did not answer: placeholder drafts added. Edit them before sending.', { variant: 'warning', duration: 6000 });
      }
      st.busy = false; renderForm(); renderResult();
    }
    if (e.target.closest('#s-send')) {
      const r = st.result;
      const over = r.posts.find((p) => lengthOn(p.channel, p.text) > p.limit);
      if (over) { showToast(`The ${over.channel} post is too long. Shorten it first.`, { variant: 'warning' }); return; }
      const b = e.target.closest('#s-send'); b.disabled = true;
      try {
        const out = await toolApi(TOOL, '/mkt6/posts', { method: 'POST', body: { posts: r.posts.map((p) => ({ channel: p.channel, text: p.text })), link: st.link || r.link, topic: r.topic, source: r.source, scheduled_at: st.when, written_by: r.written_by } });
        showToast(`${out.saved} post(s) sent for approval. Approve them on Today.`, { variant: 'success', duration: 5000 });
        st.result = null; renderResult(); renderQueue();
      } catch (err) { showToast(err.message, { variant: 'error' }); b.disabled = false; }
    }
  });

  renderForm(); renderPerf(); renderQueue();
}
