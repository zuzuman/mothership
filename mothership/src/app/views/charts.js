// Draw every [data-series] mount point inside root with the shared ECharts helper.
import { drawChart } from '../charts.js';
import { fmt } from '../util.js';

export function mountSeries(root) {
  root.querySelectorAll('[data-series]').forEach((el) => {
    let d;
    try { d = JSON.parse(el.dataset.series); } catch { return; }
    const rows = d.rows ?? [];
    const plain = (v) => String(fmt(v, d.format === 'currency' ? 'currency' : 'number')).replace(/<[^>]+>/g, '');
    if (d.type === 'treemap') { drawChart(el, { kind: 'treemap', nodes: rows.map((r) => ({ name: String(r[d.x]), value: Number(r[d.series?.[0]?.key ?? 'value']) || 0 })), labels: [], series: [], valueFormat: plain }); return; }
    if (d.type === 'sankey') { drawChart(el, { kind: 'sankey', nodes: d.nodes ?? [], links: d.links ?? [], labels: [], series: [], valueFormat: plain }); return; }
    drawChart(el, { kind: d.type === 'bar' ? 'bar' : d.type === 'stacked' ? 'stacked' : 'line', labels: rows.map((r) => r[d.x]), series: d.series.map((s) => ({ name: s.label, data: rows.map((r) => r[s.key]) })), valueFormat: plain, scale: Boolean(d.scale), band: d.band });
  });
}
