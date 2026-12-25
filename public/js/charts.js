import { h, s, icon } from './ui.js';
import { fmtAxis, fmtDateTime, fmtNumber } from './format.js';

export const chartColors = {
  accent: '#f9ca24',
  ink: '#22211c',
  inkSoft: '#787162',
  muted: '#9a9384',
};

let chartSequence = 0;

function niceCeil(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const fraction = value / 10 ** exponent;
  let nice;
  if (fraction <= 1) nice = 1;
  else if (fraction <= 2) nice = 2;
  else if (fraction <= 2.5) nice = 2.5;
  else if (fraction <= 5) nice = 5;
  else nice = 10;
  return nice * 10 ** exponent;
}

function defaultFormat(value) {
  return fmtNumber(value, value >= 100 ? 0 : value >= 10 ? 1 : 2);
}

function buildChart(options, width) {
  const {
    data = [],
    xKey = 'ts',
    series = [],
    height = 270,
    yMin = 0,
    yMax = null,
    yFormat = defaultFormat,
    tooltipFormat = null,
    emptyText = 'Нет данных за этот период',
  } = options;
  if (!Array.isArray(data) || data.length === 0) {
    return h('div', { class: 'chart-empty', style: { height: `${height}px` } },
      icon('activity', 26),
      h('span', emptyText),
    );
  }

  const left = 48;
  const right = 14;
  const top = 16;
  const bottom = 28;
  const safeWidth = Math.max(280, width);
  const plotW = Math.max(80, safeWidth - left - right);
  const plotH = Math.max(60, height - top - bottom);

  const xs = data.map((d) => Number(d[xKey])).filter(Number.isFinite);
  let xMin = Math.min(...xs);
  let xMax = Math.max(...xs);
  if (xMax === xMin) { xMin -= 30_000; xMax += 30_000; }
  const span = xMax - xMin;

  let allValues = [];
  for (const line of series) {
    for (const d of data) {
      const raw = d[line.key];
      const n = Number(raw);
      if (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(n)) allValues.push(n);
    }
  }
  const resolvedMin = yMin;
  const resolvedMax = yMax ?? niceCeil(Math.max(...allValues, resolvedMin + 1) * 1.15);
  const ySpan = resolvedMax - resolvedMin || 1;
  const xScale = (v) => left + ((v - xMin) / span) * plotW;
  const yScale = (v) => top + plotH - ((Math.min(resolvedMax, Math.max(resolvedMin, v)) - resolvedMin) / ySpan) * plotH;
  const baselineY = top + plotH;
  const uid = ++chartSequence;

  const svg = s('svg', {
    class: 'chart-svg',
    viewBox: `0 0 ${safeWidth} ${height}`,
    width: safeWidth,
    height,
    role: 'img',
    'aria-label': options.ariaLabel || 'График',
  });
  const defs = s('defs', {});
  series.forEach((line, index) => {
    const gid = `chart-grad-${uid}-${index}`;
    const fillColor = line.fillColor || line.color;
    const grad = s('linearGradient', { id: gid, x1: '0', y1: '0', x2: '0', y2: '1' },
      s('stop', { offset: '0%', 'stop-color': fillColor, 'stop-opacity': line.fillOpacity ?? 0.5 }),
      s('stop', { offset: '100%', 'stop-color': fillColor, 'stop-opacity': '0' }),
    );
    defs.appendChild(grad);
  });
  svg.appendChild(defs);

  const grid = s('g', { class: 'chart-grid' });
  const ticks = 4;
  for (let i = 0; i <= ticks; i += 1) {
    const value = resolvedMin + (ySpan * i) / ticks;
    const y = yScale(value);
    grid.appendChild(s('line', { x1: left, x2: safeWidth - right, y1: y, y2: y, class: 'chart-grid-line' }));
    const label = s('text', { x: left - 10, y: y + 4, 'text-anchor': 'end', class: 'chart-axis-label' });
    label.textContent = yFormat(value);
    grid.appendChild(label);
  }
  svg.appendChild(grid);

  const xLabels = Math.min(5, Math.max(2, Math.floor(plotW / 110)));
  const axis = s('g', { class: 'chart-axis' });
  for (let i = 0; i < xLabels; i += 1) {
    const ts = xMin + (span * i) / (xLabels - 1);
    const x = xScale(ts);
    const anchor = i === 0 ? 'start' : i === xLabels - 1 ? 'end' : 'middle';
    const text = s('text', { x, y: height - 7, 'text-anchor': anchor, class: 'chart-axis-label' });
    text.textContent = fmtAxis(ts, span);
    axis.appendChild(text);
  }
  svg.appendChild(axis);

  const plots = s('g', {});
  const seriesMeta = [];
  series.forEach((line, index) => {
    const points = [];
    data.forEach((d) => {
      const raw = d[line.key];
      const value = Number(raw);
      const ts = Number(d[xKey]);
      if (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(value) && Number.isFinite(ts)) points.push({ x: xScale(ts), y: yScale(value), ts, value });
    });
    if (points.length === 0) return;
    const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(' ');
    if (line.fill !== false && points.length > 1) {
      const areaPath = `${linePath} L${points[points.length - 1].x.toFixed(2)} ${baselineY} L${points[0].x.toFixed(2)} ${baselineY} Z`;
      plots.appendChild(s('path', { d: areaPath, fill: `url(#chart-grad-${uid}-${index})`, stroke: 'none' }));
    }
    plots.appendChild(s('path', {
      d: linePath,
      fill: 'none',
      stroke: line.color,
      'stroke-width': line.width ?? 2.2,
      'stroke-dasharray': line.dash || null,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'vector-effect': 'non-scaling-stroke',
    }));
    const last = points[points.length - 1];
    plots.appendChild(s('circle', {
      cx: last.x, cy: last.y, r: 3.6, fill: line.color,
      stroke: '#fffefb', 'stroke-width': 2,
    }));
    seriesMeta.push({ line, points });
  });
  svg.appendChild(plots);

  const hoverGroup = s('g', { class: 'chart-hover', style: 'display:none' });
  const guide = s('line', { y1: top, y2: baselineY, class: 'chart-guide' });
  hoverGroup.appendChild(guide);
  const hoverDots = series.map((line) => {
    const dot = s('circle', { r: 4.2, fill: line.color, stroke: '#fffefb', 'stroke-width': 2 });
    hoverGroup.appendChild(dot);
    return dot;
  });
  svg.appendChild(hoverGroup);

  const overlay = s('rect', {
    x: left, y: top, width: plotW, height: plotH, fill: 'transparent', style: 'cursor: crosshair',
  });
  svg.appendChild(overlay);

  const tooltip = h('div', { class: 'chart-tooltip', hidden: true });
  const wrapper = h('div', { class: 'time-chart', style: { height: `${height}px` } }, svg, tooltip);

  function hideTooltip() {
    hoverGroup.style.display = 'none';
    tooltip.hidden = true;
  }

  overlay.addEventListener('pointermove', (event) => {
    const rect = svg.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / Math.max(1, rect.width)) * safeWidth;
    if (px < left || px > safeWidth - right) { hideTooltip(); return; }
    const tsTarget = xMin + ((px - left) / plotW) * span;
    let bestIndex = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < data.length; i += 1) {
      const dist = Math.abs(Number(data[i][xKey]) - tsTarget);
      if (dist < bestDistance) { bestDistance = dist; bestIndex = i; }
    }
    const point = data[bestIndex];
    const gx = xScale(Number(point[xKey]));
    guide.setAttribute('x1', gx);
    guide.setAttribute('x2', gx);
    hoverGroup.style.display = '';
    let visible = false;
    series.forEach((line, index) => {
      const raw = point[line.key];
      const v = Number(raw);
      const dot = hoverDots[index];
      if (raw === null || raw === undefined || raw === '' || !Number.isFinite(v)) { dot.style.display = 'none'; return; }
      visible = true;
      dot.style.display = '';
      dot.setAttribute('cx', gx);
      dot.setAttribute('cy', yScale(v));
    });
    if (!visible) { hideTooltip(); return; }
    tooltip.replaceChildren();
    tooltip.appendChild(h('div', { class: 'chart-tooltip-time' }, fmtDateTime(Number(point[xKey]))));
    series.forEach((line) => {
      const raw = point[line.key];
      const v = Number(raw);
      if (raw === null || raw === undefined || raw === '' || !Number.isFinite(v)) return;
      tooltip.appendChild(h('div', { class: 'chart-tooltip-row' },
        h('span', { class: 'chart-tooltip-key' }, h('i', { style: { background: line.color } }), line.label),
        h('strong', (tooltipFormat || yFormat)(v)),
      ));
    });
    tooltip.hidden = false;
    const tipWidth = 184;
    let tipLeft = gx + 14;
    if (tipLeft + tipWidth > safeWidth - 4) tipLeft = gx - tipWidth - 14;
    tipLeft = Math.max(4, tipLeft);
    tooltip.style.left = `${tipLeft}px`;
    tooltip.style.top = `${Math.max(4, top + 2)}px`;
  });
  overlay.addEventListener('pointerleave', hideTooltip);
  return wrapper;
}

/**
 * Создаёт адаптивный график внутри контейнера. Возвращает update/destroy.
 */
export function mountTimeChart(container, initialOptions) {
  let options = initialOptions;
  let frame = null;
  let destroyed = false;

  function draw() {
    if (destroyed) return;
    const width = Math.max(280, Math.floor(container.clientWidth || 680));
    container.replaceChildren(buildChart(options, width));
  }

  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  });
  observer.observe(container);
  draw();

  return {
    update(nextOptions) {
      options = { ...options, ...nextOptions };
      draw();
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
    },
  };
}

export function sparkline(values, { tone = 'teal', height = 38, className = '' } = {}) {
  const clean = (Array.isArray(values) ? values : []).map((v) => (v === null || v === undefined || v === '' ? NaN : Number(v)));
  const width = 120;
  const padX = 2;
  const padY = 4;
  const valid = clean.filter(Number.isFinite);
  const svg = s('svg', {
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: 'none',
    width: '100%',
    height: String(height),
    'aria-hidden': 'true',
    class: 'sparkline-svg',
  });
  if (valid.length === 0) {
    svg.appendChild(s('line', { x1: padX, x2: width - padX, y1: height - 7, y2: height - 7, class: 'sparkline-idle' }));
    return h('span', { class: `sparkline sparkline-${tone} ${className}`.trim() }, svg);
  }
  let min = Math.min(...valid);
  let max = Math.max(...valid);
  if (min === max) { min -= 1; max += 1; }
  const n = clean.length;
  const points = [];
  clean.forEach((v, i) => {
    if (!Number.isFinite(v)) return;
    const x = padX + (n === 1 ? (width - padX * 2) / 2 : (i / (n - 1)) * (width - padX * 2));
    const y = padY + (1 - (v - min) / (max - min)) * (height - padY * 2);
    points.push([x, y]);
  });
  if (points.length > 1) {
    const line = points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
    svg.appendChild(s('path', { class: 'sparkline-area', d: `${line} L${points[points.length - 1][0].toFixed(1)} ${height} L${points[0][0].toFixed(1)} ${height} Z` }));
    svg.appendChild(s('path', { class: 'sparkline-line', d: line, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }));
  }
  const last = points[points.length - 1];
  svg.appendChild(s('circle', { class: 'sparkline-dot', cx: last[0], cy: last[1], r: '2.3' }));
  return h('span', { class: `sparkline sparkline-${tone} ${className}`.trim() }, svg);
}
