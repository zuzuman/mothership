// Static named imports so the bundler tree-shakes ECharts down to what we use: line, bar and pie for the numbers,
// treemap (spend by function) and sankey (channels to revenue) from the template's chart set (Assets/template
// src/v4/charts.js), and mark lines for targets.
import * as core from 'echarts/core';
import { LineChart, BarChart, PieChart, TreemapChart, SankeyChart } from 'echarts/charts';
import { GridComponent, TooltipComponent, LegendComponent, MarkLineComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

core.use([LineChart, BarChart, PieChart, TreemapChart, SankeyChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer]);
export default core;
