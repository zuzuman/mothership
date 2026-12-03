// The view renderers are pure: data in, HTML out.
import { describe, expect, it } from 'vitest';
import { blocksHtml, cardHtml, checksHtml, customerAnswerHtml, dueLabel, healthHtml, insightHtml, itemRowHtml, lanesOf, monthLabel, narrativeHtml, nextStepsHtml, panelHtml, readerHtml, sparkHtml } from '../src/app/views/render.js';

const item = {
  id: 'finance~FIN-1:INV-1', tool: 'finance', process: 'FIN-1', kind: 'collection', title: '$1,200.00 from <Acme>', summary: 'INV-1 · 20 days late', team: 'finance',
  customer: { id: 'C-1', name: 'Acme' }, priority: 'high', score: 1, due: '2026-10-30', amount: 1200, lane: 'send', owner: 'Ava', tags: ['Reminder 2'],
  reasons: ['20 days past due'], facts: [{ label: 'Amount', value: 1200, format: 'currency', tone: '' }], quote: '', draft: { to: 'a@acme.com', subject: 'Reminder', body: 'Hi', by: 'company template' },
  ai: [{ id: 'draft', label: 'Write with AI', hint: '', drafts: true }, { id: 'explain', label: 'Explain', hint: '' }],
  actions: [{ id: 'approve', label: 'Approve reminder', status: 'approved', variant: 'primary', needsNote: false, sendsDraft: true, roles: [], hint: 'Saved for you to send' }, { id: 'hold', label: 'Pause', status: 'held', variant: 'default', needsNote: true, sendsDraft: false, roles: [], hint: '' }],
  decision: null, open: true,
};

describe('due labels against the data date', () => {
  it('says late, today, tomorrow, in n days', () => {
    expect(dueLabel('2026-10-29', '2026-10-31')).toEqual({ text: '2 days late', cls: 'late' });
    expect(dueLabel('2026-10-31 14:00', '2026-10-31').text).toBe('due today 14:00');
    expect(dueLabel('2026-11-01', '2026-10-31').text).toBe('due tomorrow');
    expect(dueLabel('2026-11-10', '2026-10-31').text).toBe('due in 10 days');
    expect(dueLabel('', '2026-10-31').text).toBe('');
  });
});

describe('item views', () => {
  it('escapes everything from the data', () => {
    const html = itemRowHtml(item, { asOf: '2026-10-31' }) + cardHtml(item) + readerHtml(item, { asOf: '2026-10-31' });
    expect(html).not.toContain('<Acme>');
    expect(html).toContain('&lt;Acme&gt;');
  });
  it('reader shows evidence, facts, AI help, then the draft it writes, then decisions', () => {
    const html = readerHtml(item, { asOf: '2026-10-31' });
    const pos = (s) => html.indexOf(s);
    expect(pos('Why this is here')).toBeLessThan(pos('data-ai="draft"'));
    expect(pos('data-ai="draft"')).toBeLessThan(pos('data-composer'));
    expect(pos('data-composer')).toBeLessThan(pos('decide-bar'));
    expect(html).toContain('processes.html#');
    expect(html).toContain('data-action="approve"');
    expect(html).toContain('Nothing is sent from here');
    expect(html).toContain('customer.html?id=C-1');
  });
  it('a decided item shows who decided and an undo, and no decision bar', () => {
    const html = readerHtml({ ...item, open: false, decision: { status: 'held', note: 'waiting', by: 'dana@x', at: '2026-10-31T10:00:00Z' } }, {});
    expect(html).toContain('data-undo');
    expect(html).not.toContain('decide-bar');
  });
  it('fact checks show missing facts in red', () => {
    expect(checksHtml([{ label: 'Due date', value: '2026-09-27', ok: false }])).toContain('check bad');
  });
});

describe('boards', () => {
  it('puts items in their lane, unknown lanes in the last one', () => {
    const lanes = lanesOf([{ ...item, lane: 'send' }, { ...item, id: 'x', lane: 'weird' }], { lanes: [{ id: 'send', label: 'Send' }, { id: 'hold', label: 'Hold' }] });
    expect(lanes[0].items).toHaveLength(1);
    expect(lanes[1].items.map((i) => i.id)).toEqual(['x']);
  });
});

describe('panels, insights, AI output', () => {
  it('renders every panel kind', () => {
    for (const p of [
      { kind: 'facts', data: [{ label: 'A', value: 1, format: 'number' }] }, { kind: 'list', data: ['x'] },
      { kind: 'table', data: { columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] } }, { kind: 'score', data: { score: 40, band: 'red', reasons: ['x'] } },
      { kind: 'series', data: { x: 'm', rows: [], series: [] } },
    ]) {expect(panelHtml({ id: 'p', title: 'T', team: 't', tone: 'red', ...p })).toContain('card');}
  });
  it('a red panel colours its border, not its text', () => {
    expect(panelHtml({ id: 'p', title: 'T', team: 't', tone: 'red', kind: 'list', data: [] })).toContain('panel-tone-red');
  });
  it('insight cards render by kind and offer AI narratives', () => {
    expect(insightHtml({ id: 'i', tool: 'f', title: 'KPIs', kind: 'kpis', data: [{ label: 'ARR', value: 1, format: 'currency' }], narrate: '/x' })).toContain('data-narrate');
    expect(insightHtml({ id: 'i', tool: 'f', title: 'T', kind: 'table', data: { columns: [], rows: [] }, narrate: '' })).not.toContain('data-narrate');
  });
  it('renders any narrative shape', () => {
    const html = narrativeHtml({ headline: 'Up', bullets: ['a', 'b'], written_by: 'AI' });
    expect(html).toContain('<h4>Headline</h4>');
    expect(html).not.toContain('Written by');
    expect(blocksHtml([{ title: 'Next', lines: ['call'] }, { title: 'Empty' }])).toBe('<h4>Next</h4><ul><li>call</li></ul>');
  });
});

describe('plain words for the person reading', () => {
  it('does not tell the VP Finance to escalate to the VP Finance', async () => {
    const { personalize, readerHtml: rh } = await import('../src/app/views/render.js');
    const dana = { title: 'VP Finance' };
    expect(personalize('INV-1 · 95 days late · Escalate to VP Finance', dana)).toBe('INV-1 · 95 days late · Escalated to you');
    expect(personalize('Escalate to VP Finance', { title: 'AR Specialist' })).toBe('Escalate to VP Finance');
    const html = rh({ ...item, actions: [{ id: 'esc', label: 'Escalate to VP Finance', status: 'escalated', variant: 'default', hint: '' }] }, { user: dana });
    expect(html).toMatch(/I(&#39;|'|&#x27;)ll handle it/);
  });
  it('labels who wrote a draft without raw errors', async () => {
    const { byBadge } = await import('../src/app/views/render.js');
    expect(byBadge('AI (claude-haiku-5-5)')).toContain('AI · claude-haiku-5-5');
    expect(byBadge('company template (AI key rejected)')).toContain('Company template · AI key rejected');
    expect(byBadge('rules (AI is not set up)')).toContain('Rules · AI is not set up');
  });
});

describe('customer health', () => {
  const d = { score: 4, band: 'red', start: 75, as_of: '2026-10-31',
    reasons: [{ factor: 'usage', points: -35, detail: '4/15 seats active' }, { factor: 'invoicing', points: -10, detail: 'invoices <34 → 15>' }],
    history: [{ at: '2026-04-30', score: 65, band: 'amber' }, { at: '2026-10-31', score: 4, band: 'red' }],
    changes: [{ at: '2026-10-31', from: 65, to: 4, lines: ['usage -12 → -35: 4/15 seats active'] }],
    next_steps: [{ who: 'Nadia Upton', team: 'Customer Success', step: 'Call Greta', why: 'Health 4', due: '2026-11-07' }] };
  it('shows the number with its scale, band, points and what changed', () => {
    const h = healthHtml(d);
    expect(h).toContain('<b>4</b><span>/100</span>');
    expect(h).toContain('Red · at risk');
    expect(h).toContain('−35');
    expect(h).toContain('65 in Apr → 4 now');
    expect(h).toContain('What changed, month by month');
    expect(h).toContain('invoices &lt;34 → 15&gt;');
    expect(healthHtml(null)).toBe('');
  });
  it('labels months and draws one dot per point', () => {
    expect(monthLabel('2026-05-31', '2026-10-31')).toBe('May');
    expect(monthLabel('2026-10-31', '2026-10-31')).toBe('Oct 31');
    expect((sparkHtml(d.history, d.as_of).match(/<circle/g) ?? []).length).toBe(2);
    expect(sparkHtml([d.history[0]])).toBe('');
  });
  it('lists who does what, and says so when nothing needs action', () => {
    expect(nextStepsHtml(d.next_steps, '2026-10-31')).toContain('Nadia Upton');
    expect(nextStepsHtml([], '2026-10-31')).toContain('No next steps');
  });
  it('folds the evidence under the answer', () => {
    const h = customerAnswerHtml({ question: 'Why?', answer: 'Usage fell.', facts_used: ['a', 'b'], unknown: [], not_sent: ['ticket text'] });
    expect(h).toContain('<summary>Facts used (2)</summary>');
    expect(h).not.toContain('cannot tell');
    expect(h).toContain('Not sent to AI: ticket text');
  });
});
