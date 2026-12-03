// The visual blocks are pure: data in, HTML out (tools/lib/views/contract.ts, Visual). Every type draws, escapes
// what it shows, and a block it does not know or cannot draw is skipped rather than breaking the reader.
import { describe, expect, it } from 'vitest';
import { datetimeText } from '../src/app/util.js';
import { insightHtml, insightIsEmpty, panelHtml, readerHtml } from '../src/app/views/render.js';
import { cardMeterHtml, funnelHtml, rankHtml, visualHtml, vt, weeksHtml } from '../src/app/views/visuals.js';

const ONE = {
  path: { type: 'path', title: 'Policy', steps: [{ label: 'Due', state: 'done' }, { label: 'Reminder <2>', state: 'active', sub: 'day 66' }, { label: 'Legal', state: 'next' }], progress: 0.5 },
  meter: { type: 'meter', title: 'Match', value: 0.72, max: 1, format: 'percent', mark: { value: 0.85, label: '85%: posts' }, zones: [{ label: 'ask', to: 0.6 }, { label: 'check', to: 0.85 }, { label: 'post', to: 1 }] },
  parts: { type: 'parts', format: 'currency', label: '$10', segments: [{ label: 'Paid', value: 6 }, { label: 'Empty', value: 0 }, { label: 'Late', value: 4, tone: 'red', count: '2 invoices' }] },
  compare: { type: 'compare', left: 'Receipt', right: 'Invoice', rows: [{ label: 'Amount', left: '$10', right: '$10', state: 'ok', check: 'same' }, { label: 'Name', left: 'ACME', right: 'Acme', state: 'bad', check: 'differs' }] },
  timeline: { type: 'timeline', events: [{ label: 'Came in', at: 'Sat 31 Oct', state: 'done' }, { label: 'Respond by', state: 'late', detail: 'passed' }] },
  people: { type: 'people', link: '≠', people: [{ name: 'Harriet Hume', role: 'rules' }, { name: 'Nico Thackeray', role: 'Zendesk', off: true }] },
  bars: { type: 'bars', format: 'number', ref: { value: 2, label: 'average' }, rows: [{ label: 'A', value: 3 }, { label: 'B', value: 1, note: '1 of 2' }] },
  waterfall: { type: 'waterfall', format: 'number', start: { label: 'Start', value: 75 }, steps: [{ label: 'Usage', value: -35 }, { label: 'CSAT', value: -8 }], end: 'Health now', max: 100, bands: [{ label: 'red', to: 50, tone: 'red' }, { label: 'green', to: 100, tone: 'green' }] },
  ledger: { type: 'ledger', lines: [{ account: 'Deferred revenue', debit: 100, credit: 0 }, { account: 'Revenue', debit: 0, credit: 100 }] },
  checks: { type: 'checks', items: [{ label: 'Not disputed', state: 'ok' }, { label: 'On hold', state: 'bad' }, { label: 'Read it', state: 'info' }] },
  spark: { type: 'spark', format: 'number', points: [{ label: 'May', value: 70 }, { label: 'Jun', value: 40, tone: 'red' }], ref: { value: 50, label: 'red under 50' } },
  groups: { type: 'groups', format: 'currency', groups: [{ label: 'Reminder 1', count: 2, value: 20, rows: [['INV-1', '$10'], ['INV-2', '$10']] }] },
  stats: { type: 'stats', stats: [{ label: 'ARR', value: 110, format: 'currency', series: [90, 100, 110], prev: 100, target: 120, better: 'higher', sub: '12 months' }] },
};

describe('visual blocks', () => {
  it('draws every type as a card with its title', () => {
    for (const [type, v] of Object.entries(ONE)) {
      const html = visualHtml(v);
      expect(html, type).toContain(`vz-${type}`);
      expect(html.length, type).toBeGreaterThan(80);
    }
    expect(visualHtml(ONE.path)).toContain('Policy');
  });
  it('escapes what it shows', () => {
    expect(visualHtml(ONE.path)).toContain('Reminder &lt;2&gt;');
    expect(visualHtml(ONE.path)).not.toContain('Reminder <2>');
  });
  it('skips what it does not know or cannot draw (Postel)', () => {
    expect(visualHtml({ type: 'gauge', value: 1 })).toBe('');
    expect(visualHtml(null)).toBe('');
    expect(visualHtml({ type: 'parts' })).toBe('');
  });
  it('puts the mark on the meter and lights the zone the value is in', () => {
    const html = visualHtml(ONE.meter);
    expect(html).toContain('left:85.0%');
    expect(html).toContain('width:72.0%');
    expect(html).toMatch(/class="on"[^>]*>check</);
  });
  it('lists only the parts that have something in them', () => {
    const html = visualHtml(ONE.parts);
    expect(html).toContain('Late');
    expect(html).not.toContain('>Empty<');
    expect(html).toContain('2 invoices');
  });
  it('ticks each field of a side-by-side and says whether a journal balances', () => {
    expect(visualHtml(ONE.compare)).toContain('check bad');
    expect(visualHtml(ONE.ledger)).toContain('balances');
    expect(visualHtml({ ...ONE.ledger, lines: [{ account: 'A', debit: 100 }, { account: 'B', credit: 90 }] })).toContain('off by $10');
  });
  it('ends a waterfall at the start plus its steps', () => {
    expect(visualHtml(ONE.waterfall)).toContain('>32</text>');
  });
  it('marks a stat that is off its target', () => {
    expect(visualHtml(ONE.stats)).toContain('Off target');
    expect(visualHtml(ONE.stats)).toContain('↑ $10');
  });
  it('writes values in the block\'s unit', () => {
    expect(vt(0.684, 'percent')).toBe('68.4%');
    expect(vt(-12.5, 'currency')).toBe('−$12.50');
    expect(vt(1, 'days')).toBe('1 day');
  });
});

describe('the reader leads with the picture', () => {
  const item = {
    id: 'sales~SAL-5:OPP-1', tool: 'sales', process: 'SAL-5', kind: 'deal', title: 'Acme: $28,000', summary: 'Demo · 2 warnings', team: 'sales', customer: null, priority: 'high', score: 1,
    due: '2026-11-21', amount: 28000, lane: 'Demo', owner: 'Leila', tags: [], reasons: ['open 112 days'], quote: 'long notes', quoteLabel: 'Latest notes in full', quoteFold: true,
    facts: [{ label: 'Stage', value: 'Demo', format: 'text', tone: '', covered: true }, { label: 'Owner', value: 'Leila', format: 'text', tone: '', covered: false }],
    visual: [ONE.path, { type: 'meter', value: 112, max: 140, format: 'days', label: '112 days', caption: 'open', mark: { value: 70, label: '70 days: won deals' }, card: true }],
    draft: null, ai: [{ id: 'explain', label: 'Explain', hint: '' }], decision: null, open: true,
    actions: [{ id: 'done', label: 'Reviewed', status: 'done', variant: 'primary', needsNote: false, sendsDraft: false, roles: [], hint: '' }],
  };
  it('draws the picture above the evidence, folds the reasons, the covered facts and a folded quote', () => {
    const html = readerHtml(item, { asOf: '2026-10-31' });
    expect(html.indexOf('vz-path')).toBeLessThan(html.indexOf('Why this is here'));
    expect(html).toContain('why-fold');
    expect(html).toContain('1 more, shown in the picture');
    expect(html).toMatch(/<details class="quotes"><summary class="label">Latest notes in full/);
  });
  it('keeps the evidence open when there is no picture', () => {
    const html = readerHtml({ ...item, visual: [] }, { asOf: '2026-10-31' });
    expect(html).not.toContain('why-fold');
    expect(html).toContain('<div class="label">Why this is here</div>');
  });
  it('holds the send button until there is a draft, and offers the AI that writes one', () => {
    const send = { id: 'approve', label: 'Approve reply', status: 'approved', variant: 'primary', needsNote: false, sendsDraft: true, roles: [], hint: '' };
    const empty = readerHtml({ ...item, actions: [send], ai: [{ id: 'answer', label: 'Draft answer', hint: '', drafts: true }, ...item.ai], draft: { to: 'a@b.c', subject: '', body: '', by: '' } }, { asOf: '2026-10-31' });
    expect(empty).toMatch(/data-sends-draft="1" disabled/);
    expect(empty).toContain('No draft yet.');
    expect(empty).toMatch(/draft-empty[\s\S]*data-ai="answer"/);
    // The writer shows once, with the draft; AI help keeps the rest.
    expect(empty.match(/data-ai="answer"/g)).toHaveLength(1);
    expect(empty).toContain('or let AI write it');
    const ready = readerHtml({ ...item, actions: [send], ai: [{ id: 'answer', label: 'Draft answer', hint: '', drafts: true }, ...item.ai], draft: { to: 'a@b.c', subject: 'Hi', body: 'Hello', by: 'rules' } }, { asOf: '2026-10-31' });
    expect(ready).not.toMatch(/data-sends-draft="1" disabled/);
    expect(ready).toMatch(/data-ai="answer" data-fresh="1"[^>]*>↻ Write again with AI/);
  });
  it('never offers an AI action that does not write the draft as the way to write it', () => {
    const send = { id: 'approve', label: 'Approve reply', status: 'approved', variant: 'primary', needsNote: false, sendsDraft: true, roles: [], hint: '' };
    const triage = { id: 'triage', label: 'Re-check category with AI', hint: '' };
    const html = readerHtml({ ...item, actions: [send], ai: [triage, ...item.ai], draft: { to: 'a@b.c', subject: 'Re: x', body: '', by: '' } }, { asOf: '2026-10-31' });
    expect(html.match(/Re-check category with AI/g)).toHaveLength(1);
    expect(/data-draft-empty>([\s\S]*?)<\/div>/.exec(html)?.[1]).not.toContain('data-ai');
    expect(html).toContain('Write it yourself below.');
    expect(html).not.toContain('or let AI write it');
    // What a writer says to check shows with the draft, not under AI help.
    const answered = readerHtml({ ...item, actions: [send], ai: [{ id: 'answer', label: 'Draft reply with AI', hint: '', drafts: true }, triage, ...item.ai], draft: { to: 'a@b.c', subject: 'Re: x', body: '', by: '' } },
      { asOf: '2026-10-31', ai: { id: 'answer', draft: null, blocks: [{ title: 'No reply written', lines: ['A person must answer this one.'] }], checks: [] } });
    expect(answered.indexOf('No reply written')).toBeGreaterThan(answered.indexOf('data-draft-empty'));
    expect(answered).not.toContain('↻ Regenerate');
  });
  it('keeps the writer of an item with nothing to send (a proposal), without an empty composer', () => {
    const html = readerHtml({ ...item, ai: [{ id: 'summary', label: 'Summarise deal', hint: '' }, { id: 'proposal', label: 'Draft proposal', hint: '', drafts: true }, ...item.ai] }, { asOf: '2026-10-31' });
    expect(html.match(/data-ai="proposal"/g)).toHaveLength(1);
    expect(html.match(/data-ai="summary"/g)).toHaveLength(1);
    expect(html.indexOf('data-ai="summary"')).toBeLessThan(html.indexOf('data-ai="proposal"'));
    expect(html).not.toContain('data-composer');
  });
  it('shows a meter on the board card only when the tool asks for it', () => {
    expect(cardMeterHtml(item)).toContain('70 days: won deals');
    expect(cardMeterHtml({ ...item, visual: [ONE.meter] })).toBe('');
  });
});

describe('board headers, ranked lists, insights and panels', () => {
  const lane = (id, label, tone, items) => ({ id, label, tone, items });
  it('adds up each lane of the pipeline with its expected value', () => {
    const html = funnelHtml([lane('Demo', 'Demo', '', [{ amount: 100, expected: 25, open: true, priority: 'high' }]), lane('Proposal', 'Proposal', '', [{ amount: 300, expected: 150, open: true, priority: 'low' }])]);
    expect(html).toContain('Demo · 1');
    expect(html).toContain('$400 in all');
    expect(html).toContain('$175 expected');
    expect(html).toContain('1 need a look');
  });
  it('puts renewals in their week, from the data date', () => {
    const html = weeksHtml([lane('red', 'At risk', 'red', [{ due: '2026-11-03', amount: 22032 }]), lane('green', 'Healthy', 'green', [{ due: '2026-11-09', amount: 10000 }, { due: '2027-06-01', amount: 99 }])], '2026-10-31');
    expect(html).toContain('31 Oct');
    expect(html).toContain('Week of 31 Oct: $22,032');
    expect(html).toContain('Week of 7 Nov: $10,000');
    expect(html).toContain('$32,032 of ARR renews in the next 13 weeks');
  });
  it('ranks rows biggest first, on one scale', () => {
    const html = rankHtml([{ id: 'a', title: 'Small', total: 5, unit: 'mentions', segs: [{ label: 'Support', value: 5 }] }, { id: 'b', title: 'Big <one>', total: 45, unit: 'mentions', segs: [{ label: 'Support', value: 5 }, { label: 'Deals', value: 40 }] }]);
    expect(html.indexOf('Big &lt;one&gt;')).toBeLessThan(html.indexOf('Small'));
    expect(html).toContain('gap-legend');
    expect(html).toContain('width:88.89%');
  });
  it('draws a visual insight bare, and an empty card as one line', () => {
    const html = insightHtml({ id: 'i', tool: 'finance', title: 'Bridge', kind: 'visual', data: { ...ONE.waterfall, sub: 'as of today' }, narrate: '' });
    expect(html).toContain('<svg');
    expect(html).toContain('as of today');
    expect(insightIsEmpty({ kind: 'table', data: { columns: [], rows: [] } })).toBe(true);
    expect(insightIsEmpty({ kind: 'visual', data: ONE.parts })).toBe(false);
    expect(insightHtml({ id: 'e', tool: 'm', title: 'News', kind: 'list', data: [], description: 'Fills when a feed is connected.' })).toContain('nothing yet');
  });
  it('draws visual and timeline panels on the customer page', () => {
    expect(panelHtml({ id: 'a', title: 'Unpaid', team: 'finance', kind: 'visual', data: ONE.parts })).toContain('storage-bar');
    expect(panelHtml({ id: 's', title: 'Sales', team: 'sales', kind: 'timeline', data: [{ at: '2026-10-01', label: 'Form', tone: 'blue' }] })).toContain('is-blue');
  });
});

describe('one way to write a moment', () => {
  it('keeps the company\'s wall clock as written, with the weekday', () => {
    expect(datetimeText('2026-11-02 08:59')).toBe('Mon 2026-11-02 08:59');
    expect(datetimeText('2026-10-31T21:20:00')).toBe('Sat 2026-10-31 21:20');
    expect(datetimeText('2026-10-31')).toBe('Sat 2026-10-31');
    expect(datetimeText('not a date')).toBe('not a date');
  });
  it('shows a zoned stamp in the browser\'s time, in the same shape', () => {
    expect(datetimeText('2026-10-31T12:00:00Z')).toMatch(/^\w{3} 2026-10-3[01] \d{2}:\d{2}$/);
  });
});
