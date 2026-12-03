// Draws the tools' visual blocks (tools/lib/views/contract.ts, Visual) with the Gentelella v4 components the
// mothership already compiles from Assets/template: stepper, ips-step timeline, version-bar, storage-bar,
// timeline, avatar-stack, stat + stat-spark. Pure functions (data in, HTML out) so tests can check them.
//
// Laws of UX: one picture per item, chosen by the decision its buttons make (Occam's Razor), drawn above the
// evidence (Serial Position); a path for "where is it" (Mental Model, Uniform Connectedness), a line on a meter for
// "is it over the rule" (Von Restorff, anchoring), parts for "what is it made of" (Chunking, Prägnanz), two records
// side by side (Common Region, Proximity). An unknown type draws nothing (Postel's Law).
import { esc } from '../util.js';

const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** A value as plain text in the block's unit. */
export function vt(v, f = 'number') {
  if (v === null || v === undefined || v === '') {return '—';}
  if (f === 'text') {return String(v);}
  const n = Number(v);
  if (!Number.isFinite(n)) {return String(v);}
  switch (f) {
    case 'currency': {
      const a = Math.abs(n);
      const s = a >= 100 || Number.isInteger(a) ? `$${nf0.format(Math.round(a))}` : `$${a.toFixed(2)}`;
      return n < 0 ? `−${s}` : s;
    }
    case 'percent': {
      const p = n * 100;
      return `${Math.abs(p - Math.round(p)) < 0.05 ? Math.round(p) : p.toFixed(1)}%`;
    }
    case 'days': return `${nf0.format(n)} day${Math.abs(n) === 1 ? '' : 's'}`;
    default: return Number.isInteger(n) ? nf0.format(n) : Math.abs(n) < 10 ? n.toFixed(1) : nf0.format(Math.round(n));
  }
}
/** Short money for axes and tight labels: $8.53M, $45k. */
export function vk(n, f = 'currency') {
  if (f !== 'currency') {return vt(n, f);}
  const a = Math.abs(n), s = a >= 1e6 ? `$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M` : a >= 1e4 ? `$${Math.round(a / 1e3)}k` : vt(a, 'currency');
  return n < 0 ? `−${s}` : s;
}

// Colours: tones mean something (red = danger or late only); parts without a tone take an ordered slate scale.
const TONE = { green: 'var(--green)', red: 'var(--red)', yellow: 'var(--orange)', blue: 'var(--azure)', purple: 'var(--purple)', primary: 'var(--primary)', muted: 'var(--vz-6)' };
const tone = (t) => TONE[t] ?? '';
const PAL = ['var(--vz-1)', 'var(--vz-2)', 'var(--vz-3)', 'var(--vz-4)', 'var(--vz-5)', 'var(--vz-6)'];
const colour = (t, i) => tone(t) || PAL[i % PAL.length];

const AV = ['var(--vz-1)', 'var(--vz-3)', 'var(--green)', 'var(--purple)', 'var(--vz-5)', 'var(--orange)'];
const initialsOf = (name) => String(name || '?').replace(/[&+]/g, ' ').split(/\s+/).filter((p) => /^\p{L}/u.test(p)).map((p) => p[0].toUpperCase()).filter((_, i, a) => i === 0 || i === a.length - 1).join('').slice(0, 2) || '?';
export const avatarHtml = (name, i = 0) => `<span class="avatar avatar-md" style="background:${AV[i % AV.length]}" aria-hidden="true">${esc(initialsOf(name))}</span>`;

const pctOf = (x, max) => Math.max(0, Math.min(100, (Number(x) / (Number(max) || 1)) * 100));

function zonesHtml(v) {
  let from = 0;
  return `<div class="vz-zones">${v.zones.map((z) => {
    const w = pctOf(z.to, v.max) - pctOf(from, v.max);
    const on = v.value >= from && (v.value < z.to || (z.to >= v.max && v.value <= z.to));
    from = z.to;
    return `<div class="${on ? 'on' : ''}" style="width:${w.toFixed(1)}%">${esc(z.label)}</div>`;
  }).join('')}</div>`;
}

const R = {
  path(v) {
    const ai = v.steps.findIndex((s) => s.state === 'active');
    return `<div class="stepper vz-path">${v.steps.map((s, i) => {
      let line = '';
      if (i) {
        const prev = v.steps[i - 1];
        const part = i - 1 === ai && isNum(v.progress) ? Math.round(v.progress * 100) : null;
        const cls = part !== null ? 'line part' : prev.state === 'done' && ['done', 'active', 'late'].includes(s.state) ? 'line done' : 'line';
        line = `<div class="${cls}"${part !== null ? ` style="--p:${part}%"` : ''}></div>`;
      }
      return `${line}<div class="step ${esc(s.state)}"${s.state === 'active' ? ' aria-current="step"' : ''}><div class="num"><span>${i + 1}</span></div><div class="label">${esc(s.label)}</div>${s.sub ? `<div class="sub">${esc(s.sub)}</div>` : ''}</div>`;
    }).join('')}</div>`;
  },

  meter(v) {
    const at = pctOf(v.value, v.max);
    const m = v.mark ? pctOf(v.mark.value, v.max) : null;
    const edge = m === null ? '' : m > 82 ? ' edge-r' : m < 18 ? ' edge-l' : '';
    return `<div class="vz-metric"><b>${esc(v.label || vt(v.value, v.format))}</b>${v.caption ? `<span class="vz-muted">${esc(v.caption)}</span>` : ''}</div>
      <div class="vz-meter${m !== null ? ' has-mark' : ''}" role="img" aria-label="${esc(`${v.label || vt(v.value, v.format)} of ${vt(v.max, v.format)}${v.mark ? `; ${v.mark.label}` : ''}`)}"><div class="version-bar"><div class="fill" style="width:${at.toFixed(1)}%;background:${tone(v.tone) || 'var(--primary)'}"></div></div>
      ${m !== null ? `<div class="vz-mark${edge}" style="left:${m.toFixed(1)}%"><span>${esc(v.mark.label)}</span></div>` : ''}</div>${v.zones?.length ? zonesHtml(v) : ''}`;
  },

  parts(v) {
    const total = v.segments.reduce((s, x) => s + Math.max(0, x.value), 0) || 1;
    const big = v.label ? `<div class="vz-metric"><b>${esc(v.label)}</b>${v.caption ? `<span class="vz-muted">${esc(v.caption)}</span>` : ''}</div>` : '';
    return `${big}<div class="storage-bar tall" role="img" aria-label="${esc(v.segments.map((s) => `${s.label} ${vt(s.value, v.format)}`).join(', '))}">${v.segments.map((s, i) => (s.value > 0 ? `<div style="width:${(100 * s.value / total).toFixed(2)}%;background:${colour(s.tone, i)}" title="${esc(`${s.label}: ${vt(s.value, v.format)}`)}"></div>` : '')).join('')}</div>
      <div class="vz-legend">${v.segments.map((s, i) => (s.value > 0 || total === 1 ? `<div class="storage-legend-item"><span class="dot" style="background:${colour(s.tone, i)}"></span>${esc(s.label)}${s.count ? `<span class="cnt">${esc(s.count)}</span>` : ''}<span class="val">${esc(vt(s.value, v.format))}</span></div>` : '')).join('')}</div>`;
  },

  compare(v) {
    const chip = (r) => (r.state ? `<span class="check ${esc(r.state === 'ok' ? 'ok' : r.state === 'bad' ? 'bad' : 'info')}">${r.state === 'ok' ? '✓' : r.state === 'bad' ? '✗' : '●'} ${esc(r.check)}</span>` : (r.check ? `<span class="vz-muted">${esc(r.check)}</span>` : ''));
    return `<div class="v-scroll"><table class="vz-cmp"><thead><tr><th></th><th>${esc(v.left)}</th><th class="a">${esc(v.right)}</th><th></th></tr></thead><tbody>
      ${v.rows.map((r) => `<tr><td class="k">${esc(r.label)}</td><td>${esc(r.left)}</td><td class="a">${esc(r.right)}</td><td class="m">${chip(r)}</td></tr>`).join('')}</tbody></table></div>`;
  },

  timeline(v) {
    if (v.layout === 'list') {
      const cls = { done: 'is-primary', active: 'is-blue', late: 'is-red', next: '', '': '' };
      return `<div class="timeline vz-timeline">${v.events.map((e) => `<div class="timeline-item ${cls[e.state] ?? ''}">${e.at ? `<div class="ti-time">${esc(e.at)}</div>` : ''}<div class="ti-title">${esc(e.label)}</div>${e.detail ? `<div class="ti-desc">${esc(e.detail)}</div>` : ''}</div>`).join('')}</div>`;
    }
    return `<div class="invoice-payment-status vz-clock">${v.events.map((e) => `<div class="ips-step ${esc(e.state)}"><div class="ips-dot"></div><div class="ips-label"><div class="ips-title">${esc(e.label)}</div>${e.at ? `<div class="ips-time">${esc(e.at)}</div>` : ''}${e.detail ? `<div class="ips-time">${esc(e.detail)}</div>` : ''}</div></div>`).join('')}</div>`;
  },

  people(v) {
    const one = (p, i) => `<span class="vz-person${p.off ? ' off' : ''}">${avatarHtml(p.name, i)}<span>${esc(p.name)}${isNum(p.count) ? ` <b>${esc(p.count)}</b>` : ''}${p.role ? `<small>${esc(p.role)}</small>` : ''}</span></span>`;
    const sep = v.link ? `<span class="vz-arrow" aria-hidden="true">${esc(v.link)}</span>` : '';
    return `<div class="vz-route${v.link ? '' : ' group'}">${v.people.map(one).join(sep)}</div>`;
  },

  bars(v) {
    const max = v.max ?? Math.max(...v.rows.map((r) => Math.abs(r.value)), v.ref ? Math.abs(v.ref.value) : 0, 0);
    const ref = v.ref ? `<span class="vz-ref" style="left:${pctOf(v.ref.value, max).toFixed(1)}%" title="${esc(v.ref.label)}"></span>` : '';
    const rows = v.rows.map((r) => {
      const w = pctOf(Math.abs(r.value), max);
      const col = tone(r.tone) || (v.signed ? (r.value < 0 ? 'var(--red)' : 'var(--green)') : PAL[0]);
      const bar = v.signed
        ? `<div class="vz-hbar signed"><div class="neg">${r.value < 0 ? `<i style="width:${w.toFixed(1)}%;background:${col}"></i>` : ''}</div><div class="pos">${r.value >= 0 ? `<i style="width:${w.toFixed(1)}%;background:${col}"></i>` : ''}</div></div>`
        : `<div class="vz-hbar"><i style="width:${w.toFixed(1)}%;background:${col}"></i>${ref}</div>`;
      return `<div class="vz-brow"><span class="lbl" title="${esc(r.label)}">${esc(r.label)}</span>${bar}<span class="val">${esc((v.signed && r.value > 0 ? '+' : '') + vt(r.value, v.format))}${r.note ? `<small>${esc(r.note)}</small>` : ''}</span></div>`;
    }).join('');
    return `<div class="vz-bars">${rows}</div>${v.ref ? `<div class="vz-reflabel">${esc(v.ref.label)}</div>` : ''}`;
  },

  waterfall(v) {
    const w = 520, row = 26, labelW = 150, valW = 56, n = v.steps.length + 2;
    const h = n * row + (v.bands.length ? 30 : 12);
    let end = v.start.value;
    for (const s of v.steps) {end += s.value;}
    const max = v.max ?? Math.max(v.start.value, end, ...v.bands.map((b) => b.to), 1);
    let run = v.start.value, peak = Math.max(v.start.value, end);
    for (const s of v.steps) { run += s.value; peak = Math.max(peak, run); }
    const top = Math.max(max, peak);
    const x0 = labelW, x1 = w - valW, sx = (x) => x0 + (x1 - x0) * Math.max(0, Math.min(top, x)) / top;
    const out = [`<svg class="vz-svg" width="100%" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(`${v.start.label} ${vt(v.start.value, v.format)}, then ${v.steps.map((s) => `${s.label} ${vt(s.value, v.format)}`).join(', ')}: ${v.end} ${vt(end, v.format)}`)}">`];
    let from = 0;
    for (const b of v.bands) {
      out.push(`<rect x="${sx(from).toFixed(1)}" y="0" width="${(sx(b.to) - sx(from)).toFixed(1)}" height="${h - 22}" style="fill:${tone(b.tone) || 'var(--vz-6)'};opacity:.1"></rect><text x="${((sx(from) + sx(b.to)) / 2).toFixed(1)}" y="${h - 8}" text-anchor="middle" style="font-size:10px;fill:${tone(b.tone) || 'var(--text-muted)'}">${esc(b.label)}</text>`);
      from = b.to;
    }
    const lab = (t, y, bold) => `<text x="0" y="${y + 15}" style="font-size:12px;fill:var(--text);${bold ? 'font-weight:700' : ''}">${esc(t)}</text>`;
    const val = (t, y, col, bold) => `<text x="${w}" y="${y + 15}" text-anchor="end" style="font-size:12px;fill:${col};font-weight:${bold ? 700 : 600}">${esc(t)}</text>`;
    let y = 2, cur = v.start.value;
    out.push(lab(v.start.label, y), `<rect x="${sx(0)}" y="${y + 3}" width="${Math.max(2, sx(cur) - sx(0)).toFixed(1)}" height="16" rx="3" style="fill:var(--vz-1);opacity:.35"></rect>`, val(vt(cur, v.format), y, 'var(--text)', true));
    for (const s of v.steps) {
      y += row;
      const nxt = cur + s.value, a = Math.min(cur, nxt), b = Math.max(cur, nxt);
      const col = s.value < 0 ? 'var(--red)' : 'var(--green)';
      out.push(lab(s.label, y), `<line x1="${sx(cur).toFixed(1)}" y1="${y - row + 19}" x2="${sx(cur).toFixed(1)}" y2="${y + 3}" style="stroke:var(--border-color)"></line>`,
        `<rect x="${sx(a).toFixed(1)}" y="${y + 3}" width="${Math.max(2, sx(b) - sx(a)).toFixed(1)}" height="16" rx="3" style="fill:${col}"><title>${esc(`${s.label}: ${vt(s.value, v.format)}${s.note ? ` · ${s.note}` : ''}`)}</title></rect>`,
        val(`${s.value > 0 ? '+' : ''}${vt(s.value, v.format)}`, y, col));
      cur = nxt;
    }
    y += row;
    const endCol = v.bands.find((b) => cur < b.to)?.tone;
    out.push(lab(v.end, y, true), `<rect x="${sx(0)}" y="${y + 3}" width="${Math.max(3, sx(cur) - sx(0)).toFixed(1)}" height="16" rx="3" style="fill:${tone(endCol) || 'var(--vz-1)'}"></rect>`, val(vt(cur, v.format), y, tone(endCol) || 'var(--text)', true), '</svg>');
    return out.join('');
  },

  ledger(v) {
    const dr = v.lines.reduce((s, l) => s + (l.debit || 0), 0), cr = v.lines.reduce((s, l) => s + (l.credit || 0), 0);
    const ok = Math.abs(dr - cr) < 0.005;
    return `<table class="vz-ledger"><thead><tr><th>Account</th><th class="n">Debit</th><th class="n">Credit</th></tr></thead><tbody>
      ${v.lines.map((l) => `<tr><td>${esc(l.account)}${l.memo ? `<span class="memo">${esc(l.memo)}</span>` : ''}</td><td class="n">${l.debit ? esc(vt(l.debit, 'currency')) : ''}</td><td class="n">${l.credit ? esc(vt(l.credit, 'currency')) : ''}</td></tr>`).join('')}
      <tr class="tot"><td>Total ${ok ? '<span class="check ok">✓ balances</span>' : `<span class="check bad">✗ off by ${esc(vt(Math.abs(dr - cr), 'currency'))}</span>`}</td><td class="n">${esc(vt(dr, 'currency'))}</td><td class="n">${esc(vt(cr, 'currency'))}</td></tr></tbody></table>`;
  },

  checks(v) {
    const sym = { ok: '✓', bad: '✗', info: '●' };
    return `<div class="checks">${v.items.map((c) => `<span class="check ${esc(c.state)}">${sym[c.state] ?? ''} ${esc(c.label)}</span>`).join('')}</div>`;
  },

  spark(v) {
    const w = 520, h = v.kind === 'bars' ? 112 : 116, pl = 6, pr = 6, pt = 18, pb = 20;
    const vals = v.points.map((p) => p.value);
    const lo = v.min ?? Math.min(0, ...vals, v.ref?.value ?? Infinity), hi = v.max ?? Math.max(...vals, v.ref?.value ?? -Infinity);
    const span = hi - lo || 1;
    const sy = (x) => pt + (h - pt - pb) * (1 - (x - lo) / span);
    const n = v.points.length;
    const out = [`<svg class="vz-svg" width="100%" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(v.points.map((p) => `${p.label} ${vt(p.value, v.format)}`).join(', '))}">`];
    if (v.ref) {out.push(`<line x1="${pl}" x2="${w - pr}" y1="${sy(v.ref.value).toFixed(1)}" y2="${sy(v.ref.value).toFixed(1)}" style="stroke:var(--text-muted);stroke-dasharray:4 3"></line><text x="${w - pr}" y="${(sy(v.ref.value) - 4).toFixed(1)}" text-anchor="end" style="font-size:10.5px;fill:var(--text-muted)">${esc(v.ref.label)}</text>`);}
    if (v.kind === 'bars') {
      const bw = (w - pl - pr) / n;
      v.points.forEach((p, i) => {
        const x = pl + i * bw + bw * 0.2, top = sy(Math.max(p.value, lo)), base = sy(Math.max(lo, 0));
        out.push(`<rect x="${x.toFixed(1)}" y="${Math.min(top, base).toFixed(1)}" width="${(bw * 0.6).toFixed(1)}" height="${Math.max(1, Math.abs(base - top)).toFixed(1)}" rx="2" style="fill:${tone(p.tone) || 'var(--vz-1)'}"><title>${esc(`${p.label}: ${vt(p.value, v.format)}`)}</title></rect>`,
          `<text x="${(x + bw * 0.3).toFixed(1)}" y="${(Math.min(top, base) - 4).toFixed(1)}" text-anchor="middle" style="font-size:10.5px;fill:var(--text);font-weight:600">${esc(vk(p.value, v.format))}</text>`,
          `<text x="${(x + bw * 0.3).toFixed(1)}" y="${h - 6}" text-anchor="middle" style="font-size:10px;fill:var(--text-muted)">${esc(p.label)}</text>`);
      });
    } else {
      const step = (w - pl - pr - 40) / Math.max(1, n - 1);
      const xy = v.points.map((p, i) => [pl + 20 + i * step, sy(p.value)]);
      out.push(`<polyline points="${xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}" style="fill:none;stroke:var(--text-muted);stroke-width:1.6"></polyline>`);
      xy.forEach(([x, y], i) => {
        const p = v.points[i];
        out.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" style="fill:${tone(p.tone) || 'var(--vz-1)'}"><title>${esc(`${p.label}: ${vt(p.value, v.format)}`)}</title></circle>`);
        if (i === 0 || i === n - 1 || n <= 8) {out.push(`<text x="${x.toFixed(1)}" y="${h - 6}" text-anchor="middle" style="font-size:10px;fill:var(--text-muted)">${esc(p.label)}</text>`);}
        if (i === 0 || i === n - 1) {out.push(`<text x="${x.toFixed(1)}" y="${(y - 7).toFixed(1)}" text-anchor="middle" style="font-size:10.5px;fill:var(--text);font-weight:600">${esc(vk(p.value, v.format))}</text>`);}
      });
    }
    out.push('</svg>');
    return out.join('');
  },

  groups(v) {
    return `<div class="vz-groups">${v.groups.map((g, i) => `<details class="vz-group"${g.open ? ' open' : ''}><summary><span class="dot" style="background:${colour(g.tone, i)}"></span><span class="g-label">${esc(g.label)}</span>${isNum(g.count) ? `<span class="vz-muted">${esc(g.count)}</span>` : ''}${isNum(g.value) ? `<span class="amt">${esc(vt(g.value, v.format))}</span>` : ''}</summary>
      ${g.rows.length ? `<table><tbody>${g.rows.map((r) => `<tr>${r.map((c, j) => `<td class="${j === r.length - 1 && r.length > 1 ? 'r' : ''}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>` : ''}</details>`).join('')}</div>`;
  },

  stats(v) {
    return `<div class="vz-stats">${v.stats.map((s) => {
      const off = isNum(s.target) && isNum(s.value) && (s.better === 'lower' ? s.value > s.target : s.value < s.target);
      const d = isNum(s.prev) && isNum(s.value) ? s.value - s.prev : null;
      const change = d === null ? '' : Math.abs(d) < 1e-9 ? 'no change' : `${d > 0 ? '↑' : '↓'} ${s.format === 'percent' ? `${(Math.abs(d) * 100).toFixed(1)} pts` : vk(Math.abs(d), s.format)}`;
      const ser = (s.series ?? []).filter(isNum);
      const lo = Math.min(...ser), hi = Math.max(...ser), span = hi - lo || 1;
      const spark = ser.length > 1 ? `<div class="stat-spark" aria-hidden="true">${ser.map((x) => `<div class="bar" style="height:${(25 + 75 * (x - lo) / span).toFixed(0)}%"></div>`).join('')}</div>` : '';
      return `<div class="card vz-stat${off ? ' off' : ''}"><div class="stat"><div class="stat-content"><div class="stat-label">${esc(s.label)}</div>
        <div class="stat-value-row"><span class="stat-value">${esc(vt(s.value, s.format))}</span>${change ? `<span class="stat-change">${esc(change)}</span>` : ''}</div>
        <div class="stat-subtext">${off ? '<strong>Off target</strong> · ' : ''}${esc(s.sub)}${isNum(s.target) ? `${s.sub ? ' · ' : ''}target ${esc(vt(s.target, s.format))}` : ''}</div></div>${spark}</div></div>`;
    }).join('')}</div>`;
  }
};

/** One visual block as a card. ctx.bare: the body only (a board card, an insight card that has its own title). */
export function visualHtml(v, ctx = {}) {
  if (!v || typeof v !== 'object' || !R[v.type]) {return '';}
  let body;
  try { body = R[v.type](v); } catch { return ''; }
  if (ctx.bare) {
    const line = v.title || v.sub ? `<div class="vz-sub">${v.title ? `<strong>${esc(v.title)}</strong>${v.sub ? ' · ' : ''}` : ''}${esc(v.sub)}</div>` : '';
    return `${line}${body}${v.note ? `<div class="vz-note">${esc(v.note)}</div>` : ''}`;
  }
  const head = v.title || v.sub ? `<div class="vz-head"><span class="t">${esc(v.title)}</span>${v.sub ? `<span class="s">${esc(v.sub)}</span>` : ''}</div>` : '';
  return `<div class="vz vz-card vz-${esc(v.type)}">${head}${body}${v.note ? `<div class="vz-note">${esc(v.note)}</div>` : ''}</div>`;
}

export const visualsHtml = (list = []) => (Array.isArray(list) ? list.map((v) => visualHtml(v)).join('') : '');

/** The small meter a board card shows (the item's first meter marked card: true). */
export function cardMeterHtml(item) {
  const v = (item.visual ?? []).find((x) => x?.type === 'meter' && x.card);
  if (!v) {return '';}
  const m = v.mark ? pctOf(v.mark.value, v.max) : null;
  return `<div class="vz-cardmeter" title="${esc(v.title)}"><div class="version-bar"><div class="fill" style="width:${pctOf(v.value, v.max).toFixed(0)}%;background:${tone(v.tone) || 'var(--primary)'}"></div>${m !== null ? `<span class="tick" style="left:${m.toFixed(0)}%"></span>` : ''}</div>
    <div class="lbl"><span>${esc(v.label || vt(v.value, v.format))}${v.caption ? ` ${esc(v.caption)}` : ''}</span>${v.mark ? `<span>${esc(v.mark.label)}</span>` : ''}</div></div>`;
}

/** Pipeline funnel over a board's lanes: count, amount, expected value and items that need a look. */
export function funnelHtml(lanes) {
  const stats = lanes.map((l) => ({
    l, n: l.items.length,
    amount: l.items.reduce((s, i) => s + (Number(i.amount) || 0), 0),
    expected: l.items.reduce((s, i) => s + (Number(i.expected) || 0), 0),
    hot: l.items.filter((i) => i.open && ['urgent', 'high'].includes(i.priority)).length
  }));
  const max = Math.max(...stats.map((s) => s.amount), 1);
  const tot = stats.reduce((s, x) => s + x.amount, 0), totE = stats.reduce((s, x) => s + x.expected, 0);
  return `<div class="vz-funnel" style="grid-template-columns:repeat(${stats.length},minmax(150px,1fr))">${stats.map((s) => `<div class="st"><div class="nm">${esc(s.l.label)} · ${s.n}</div><div class="amt">${esc(vt(s.amount, 'currency'))}</div>
      <div class="w">expected ${esc(vt(s.expected, 'currency'))}${s.hot ? ` · <span class="tone-yellow">${s.hot} need a look</span>` : ''}</div>
      <div class="bar"><i style="width:${(100 * s.expected / max).toFixed(1)}%;background:var(--vz-1)"></i><i style="width:${(100 * Math.max(0, s.amount - s.expected) / max).toFixed(1)}%;background:var(--vz-4)"></i></div></div>`).join('')}</div>
    <div class="vz-funnel-note">${esc(vt(tot, 'currency'))} in all · ${esc(vt(totE, 'currency'))} expected at real win rates · the dark part of each bar is the expected value</div>`;
}

const DAY = 864e5;
const dayOf = (d) => Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LANE_TONE = { red: 'var(--red)', yellow: 'var(--orange)', green: 'var(--green)', blue: 'var(--azure)', purple: 'var(--purple)', muted: 'var(--vz-6)' };

/**
 * Renewals board header: what is due each week for the next n weeks, split by lane (at risk, watch, healthy), as
 * one row of stacked columns (a calendar strip weighted by ARR: Parkinson's Law, Common Region). Week 1 starts on
 * the data date.
 */
export function weeksHtml(lanes, asOf, n = 13) {
  const t0 = dayOf(asOf);
  if (!Number.isFinite(t0)) {return '';}
  const weeks = Array.from({ length: n }, (_, k) => ({ from: t0 + k * 7 * DAY, by: lanes.map(() => 0), count: 0 }));
  lanes.forEach((l, li) => {
    for (const i of l.items) {
      const d = dayOf(i.due);
      if (!Number.isFinite(d) || d < t0) {continue;}
      const k = Math.floor((d - t0) / (7 * DAY));
      if (k >= n) {continue;}
      weeks[k].by[li] += Number(i.amount) || 0;
      weeks[k].count++;
    }
  });
  const max = Math.max(...weeks.map((w) => w.by.reduce((a, b) => a + b, 0)), 1);
  const label = (ms) => { const d = new Date(ms); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; };
  const total = weeks.reduce((t, w) => t + w.by.reduce((a, b) => a + b, 0), 0);
  return `<div class="vz-weeks" role="img" aria-label="${esc(weeks.map((w) => `week of ${label(w.from)}: ${vt(w.by.reduce((a, b) => a + b, 0), 'currency')}`).join('; '))}">${weeks.map((w) => {
    const sum = w.by.reduce((a, b) => a + b, 0);
    return `<div class="wk" title="${esc(`Week of ${label(w.from)}: ${vt(sum, 'currency')} in ${w.count} renewal${w.count === 1 ? '' : 's'}${sum ? ` (${lanes.map((l, li) => (w.by[li] ? `${l.label} ${vt(w.by[li], 'currency')}` : '')).filter(Boolean).join(', ')})` : ''}`)}">
      <div class="amt">${sum ? esc(vk(sum)) : ''}</div>
      <div class="col">${lanes.map((l, li) => (w.by[li] ? `<i style="height:${(100 * w.by[li] / max).toFixed(1)}%;background:${LANE_TONE[l.tone] ?? 'var(--vz-1)'}"></i>` : '')).join('')}</div>
      <div class="lb">${esc(label(w.from))}</div></div>`;
  }).join('')}</div>
    <div class="vz-funnel-note">${esc(vt(total, 'currency'))} of ARR renews in the next ${n} weeks · each column is a week, split by ${lanes.map((l) => l.label.toLowerCase()).join(', ')}</div>`;
}

/**
 * A ranked list (Knowledge: content gaps by mentions, out-of-date articles by views): one row per item, the bar
 * split by source on one scale, the biggest first (Pareto, Serial Position). rows: [{ id, title, total, unit,
 * segs: [{ label, value, tone }], chip }].
 */
export function rankHtml(rows, { legend = true } = {}) {
  const list = [...rows].sort((a, b) => b.total - a.total);
  const max = Math.max(...list.map((r) => r.total), 1);
  const labels = [...new Set(list.flatMap((r) => r.segs.filter((x) => x.value > 0).map((x) => x.label)))];
  const tones = new Map(list.flatMap((r) => r.segs.filter((x) => x.tone).map((x) => [x.label, x.tone])));
  const col = (label) => tone(tones.get(label)) || PAL[Math.max(0, labels.indexOf(label)) % PAL.length];
  return `${legend && labels.length > 1 ? `<div class="gap-legend">${labels.map((l) => `<span><i class="dot" style="background:${col(l)}"></i>${esc(l)}</span>`).join('')}</div>` : ''}
    <div class="gap-rank">${list.map((r) => `<div class="gap-row" data-id="${esc(r.id)}" tabindex="0" role="button"><span class="t" title="${esc(r.title)}">${esc(r.title)}</span>
      <div class="storage-bar" role="img" aria-label="${esc(r.segs.map((x) => `${x.label} ${x.value}`).join(', '))}">${r.segs.map((x) => (x.value > 0 ? `<div style="width:${(100 * x.value / max).toFixed(2)}%;background:${col(x.label)}" title="${esc(`${x.label}: ${nf0.format(x.value)}`)}"></div>` : '')).join('')}</div>
      <span class="n">${esc(nf0.format(r.total))} ${esc(r.unit)}</span><span>${r.chip ?? ''}</span></div>`).join('')}</div>`;
}
