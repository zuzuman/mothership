// Insights: the numbers from every process you can see, one tab per topic
// (Cognitive Load, Selective Attention: one topic on screen at a time; the
// template's underlined tabs), with "Write with AI" narratives and a question
// box grounded on all the cards.
import { api, toolApi } from '../api.js';
import { esc, errorBox } from '../util.js';
import { mountSeries } from '../views/charts.js';
import { blocksHtml, byBadge, insightHtml, insightIsEmpty, narrativeHtml } from '../views/render.js';

const TOPICS = ['Cash & revenue', 'Growth & pipeline', 'Customers', 'Support', 'Spend', 'Quality of the tools'];

export default async function insights() {
  const root = document.getElementById('ms-root');
  root.innerHTML = '<div class="card"><div class="card-body"><span class="spinner spinner-sm"></span> Collecting the numbers…</div></div>';
  let data;
  try { data = await api('/views/insights'); } catch (e) { root.innerHTML = errorBox(e.message); return; }
  const cards = data.cards;
  root.innerHTML = `
    <div class="card" style="margin-bottom:6px"><div class="card-body">
      <form class="ask-box" id="ask"><input class="form-control" name="q" placeholder="Ask the numbers: e.g. 'How much overdue cash is really overdue, and why?'" aria-label="Question"><button class="btn btn-primary">✦ Ask</button></form>
      <div class="v-muted" style="font-size:12px;margin-top:6px">Answers use only the cards on this page, quote their numbers and say what they cannot tell.</div>
      <div id="answer"></div>
    </div></div>
    ${data.errors?.length ? errorBox(`Not loaded: ${data.errors.map((e) => `${e.tool} (${e.error})`).join(', ')}`) : ''}
    <div class="tabs-underline insight-tabs" role="tablist" aria-label="Topics"></div>
    <div id="i-panel" role="tabpanel"></div>`;

  const topics = TOPICS.filter((t) => cards.some((c) => c.topic === t));
  const fromHash = decodeURIComponent(location.hash.slice(1));
  let topic = topics.includes(fromHash) ? fromHash : topics[0];
  function show(t) {
    topic = t;
    root.querySelector('.insight-tabs').innerHTML = topics.map((x) => `<button class="tab${x === topic ? ' active' : ''}" role="tab" aria-selected="${x === topic}" data-topic="${esc(x)}">${esc(x)} <span class="v-muted">${cards.filter((c) => c.topic === x).length}</span></button>`).join('');
    const panel = root.querySelector('#i-panel');
    // Cards with nothing in them yet go last, as one line each (Serial Position, Cognitive Load).
    panel.innerHTML = `<div class="insight-grid" style="margin-top:16px">${cards.filter((c) => c.topic === topic).sort((a, b) => Number(insightIsEmpty(a)) - Number(insightIsEmpty(b)) || a.order - b.order).map(insightHtml).join('')}</div>`;
    mountSeries(panel);
    history.replaceState(null, '', `#${encodeURIComponent(topic)}`);
  }
  show(topic);
  root.querySelector('.insight-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-topic]'); if (b) {show(b.dataset.topic);} });

  root.querySelector('#ask').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = root.querySelector('#answer');
    out.innerHTML = '<div style="margin-top:10px"><span class="spinner spinner-sm"></span> Reading the cards…</div>';
    try {
      const r = await toolApi('assistant', '/assist/ask-data', { method: 'POST', body: { question: e.target.q.value, insights: cards.map((c) => ({ title: c.title, topic: c.topic, data: c.data })) } });
      out.innerHTML = `<div class="ai-out" style="margin-top:10px">${blocksHtml([{ title: 'Answer', text: r.answer }, { title: 'Numbers used', lines: r.numbers_used.map((n) => `${n.label}: ${n.value} (${n.source})`) }, { title: 'Cannot tell', lines: r.cannot_tell }])}<div style="margin-top:6px">${byBadge(r.written_by)}</div></div>`;
    } catch (err) { out.innerHTML = errorBox(err.message); }
  });

  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-narrate]');
    if (!b) {return;}
    const cardEl = b.closest('[data-insight]');
    const [tool, id] = cardEl.dataset.insight.split(':');
    const card = cards.find((c) => c.tool === tool && c.id === id);
    const out = cardEl.querySelector('[data-narrative]');
    b.disabled = true; out.innerHTML = '<div style="margin-top:10px"><span class="spinner spinner-sm"></span> Writing…</div>';
    try {
      const r = await toolApi(tool, card.narrate, { method: 'POST', body: {} });
      out.innerHTML = `<div class="ai-out" style="margin-top:12px">${narrativeHtml(r)}<div style="margin-top:6px">${byBadge(r.written_by)}</div></div>`;
    } catch (err) { out.innerHTML = errorBox(err.message); }
    b.disabled = false;
  });
}
