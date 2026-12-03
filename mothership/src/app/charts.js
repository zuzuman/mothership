// Lazy ECharts (modular import, same pattern as the template). Colours come
// from CSS tokens so light/dark themes redraw correctly.
let core;
async function echarts() {
  if (!core) {core = (await import('./echarts-setup.js')).default;}
  return core;
}
const tok = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const palette = () => [tok('--primary'), tok('--brand-slate') || tok('--blue'), tok('--green'), tok('--yellow'), tok('--purple'), tok('--azure')];

const mounted = new Set();

/** Shade between two line series (spec.band = [low, high] indexes): two stacked, unlabelled series. */
function bandSeries(spec, colors) {
  if (spec.kind !== 'line' || !Array.isArray(spec.band)) {return [];}
  const [a, b] = spec.band.map((i) => spec.series[i]?.data ?? []);
  if (!a.length || !b.length) {return [];}
  const low = a.map((v, i) => (v === null || v === undefined || b[i] === null || b[i] === undefined ? null : Math.min(v, b[i])));
  const gap = a.map((v, i) => (low[i] === null ? null : Math.abs(b[i] - v)));
  const quiet = { name: '', type: 'line', stack: 'band', symbol: 'none', smooth: true, lineStyle: { opacity: 0 }, tooltip: { show: false }, silent: true };
  return [{ ...quiet, data: low }, { ...quiet, data: gap, areaStyle: { color: colors[0], opacity: 0.08 } }];
}
window.addEventListener('resize', () => mounted.forEach((c) => c.resize()));
new MutationObserver(() => mounted.forEach((c) => c.__redraw?.())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

/**
 * @param {HTMLElement} el
 * @param {{ kind?: 'line'|'bar'|'stacked'|'pie'|'treemap'|'sankey', labels: string[], series: {name:string,data:number[]}[],
 *   valueFormat?: (v:number)=>string, scale?: boolean, band?: [number, number], nodes?: {name:string,value:number}[],
 *   links?: {source:string,target:string,value:number}[] }} spec
 *   scale: a line chart's value axis fits the data instead of starting at 0 (bars always start at 0: a bar's length
 *   is its number). band: shade between two series (indexes), e.g. a base and a stress case.
 */
export async function drawChart(el, spec) {
  const ec = await echarts();
  const existing = ec.getInstanceByDom(el);
  if (existing) {mounted.delete(existing); existing.dispose();}
  const chart = ec.init(el);
  const draw = () => {
    const text = tok('--text-muted');
    const grid = tok('--border-color-light');
    const fmtV = spec.valueFormat || ((v) => v);
    const tooltip = { trigger: spec.kind === 'pie' ? 'item' : 'axis', backgroundColor: tok('--bg-surface'), borderColor: grid, textStyle: { color: tok('--text'), fontSize: 12 }, valueFormatter: fmtV };
    if (spec.kind === 'treemap') {
      chart.setOption({ color: palette(), tooltip: { ...tooltip, trigger: 'item' }, series: [{ type: 'treemap', roam: false, nodeClick: false, breadcrumb: { show: false }, width: '100%', height: '100%', top: 0, left: 0,
        label: { color: '#fff', fontSize: 11, formatter: (p) => `${p.name}\n${fmtV(p.value)}` }, itemStyle: { borderColor: tok('--bg-surface'), borderWidth: 2, gapWidth: 2 },
        data: (spec.nodes ?? []).map((n, i) => ({ name: n.name, value: n.value, itemStyle: { color: palette()[i % 2 === 0 ? 0 : 1], opacity: 1 - Math.min(0.5, i * 0.05) } })) }] }, true);
      return;
    }
    if (spec.kind === 'sankey') {
      // Sources labelled on their left, ends on their right, so no label sits on a flow.
      chart.setOption({ tooltip: { ...tooltip, trigger: 'item' }, series: [{ type: 'sankey', left: 120, right: 130, top: 8, bottom: 8, nodeGap: 10, nodeWidth: 12, draggable: false,
        label: { color: text, fontSize: 11 }, levels: [{ depth: 0, label: { position: 'left' } }], lineStyle: { color: 'gradient', opacity: 0.35, curveness: 0.5 }, itemStyle: { color: tok('--primary'), borderWidth: 0 },
        data: (spec.nodes ?? []).map((n) => ({ name: n.name })), links: spec.links ?? [] }] }, true);
      return;
    }
    if (spec.kind === 'pie') {
      chart.setOption({ color: palette(), tooltip, legend: { bottom: 0, textStyle: { color: text } }, series: [{ type: 'pie', radius: ['45%', '70%'], data: spec.labels.map((l, i) => ({ name: l, value: spec.series[0].data[i] })), label: { color: text } }] }, true);
      return;
    }
    chart.setOption({
      color: palette(),
      textStyle: { fontFamily: tok('--font') },
      grid: { left: 56, right: 16, top: 28, bottom: 28 },
      tooltip,
      legend: spec.series.length > 1 ? { top: 0, textStyle: { color: text }, data: spec.series.map((x) => x.name) } : { show: false },
      xAxis: { type: 'category', data: spec.labels, axisLine: { lineStyle: { color: grid } }, axisTick: { show: false }, axisLabel: { color: text, fontSize: 10 } },
      // An axis that fits a line's data (scale) shows a 5% difference; from 0 the lines look like one (Cognitive Bias).
      yAxis: { type: 'value', scale: Boolean(spec.scale) && spec.kind === 'line', splitLine: { lineStyle: { color: grid, type: [4, 3] } }, axisLabel: { color: text, fontSize: 10, formatter: (v) => fmtV(v) } },
      series: [...spec.series.map((s) => ({
        name: s.name, data: s.data,
        type: spec.kind === 'line' ? 'line' : 'bar',
        smooth: true, showSymbol: false, barMaxWidth: 28,
        stack: spec.kind === 'stacked' ? 'total' : undefined,
        areaStyle: spec.kind === 'line' && spec.series.length === 1 && !spec.scale ? { opacity: 0.12 } : undefined
      })), ...bandSeries(spec, palette())]
    }, true);
  };
  chart.__redraw = draw;
  draw();
  mounted.add(chart);
  return chart;
}
