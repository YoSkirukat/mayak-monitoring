import { api } from '../api.js';
import {
  button, emptyState, h, icon, loader, pageHeader, toast,
} from '../ui.js';
import { mountTimeChart } from '../charts.js';
import { metricView, serverOnlineInfo, serverVersionLabel } from '../components.js';
import {
  fmtBitrate, fmtBytes, fmtDuration, fmtPct, fmtRelative,
} from '../format.js';
import { openServerForm } from './server-form.js';

const RANGE_TABS = [['1h', '1 час'], ['6h', '6 часов'], ['24h', '24 часа'], ['7d', '7 дней']];
const VALID_RANGES = new Set(RANGE_TABS.map(([key]) => key));

function infoCard({ iconName, label, value, sub = '', title = '' }) {
  return h('div', { class: 'info-card', title: title || undefined },
    h('span', { class: 'info-card-icon' }, icon(iconName, 18)),
    h('div', { class: 'info-card-copy' },
      h('span', { class: 'info-card-label' }, label),
      h('strong', null, value),
      sub ? h('span', { class: 'info-card-sub' }, sub) : null,
    ),
  );
}

function diskTone(pct) {
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warning';
  return 'accent';
}

export async function renderServerDetail(ctx, { id }) {
  const root = ctx.root;
  let range = '1h';
  let detail = null;
  let destroyed = false;
  let charts = [];
  let reloadTimer = null;
  let reloading = false;
  let reloadAgain = false;
  let loadToken = 0;
  let polling = false;

  root.append(loader('Открываем сервер…'));
  try {
    detail = await api(`/api/servers/${id}?range=${range}`);
  } catch (err) {
    if (err?.status === 404) {
      root.replaceChildren(h('div', { class: 'page-error' },
        h('div', { class: 'empty-icon' }, icon('server', 28)),
        h('h2', 'Сервер не найден'),
        h('p', 'Возможно, он был удалён. Откройте список серверов и выберите другой.'),
        button('К списку серверов', { variant: 'primary', iconName: 'arrowLeft', onClick: () => ctx.navigate('/servers') }),
      ));
      return null;
    }
    throw err;
  }

  const alertBox = h('div', { class: 'server-alerts' });
  const summaryStrip = h('div', { class: 'info-cards-grid' });
  const chartsGrid = h('div', { class: 'charts-grid' });
  const rangeButtons = new Map();
  const rangeTabs = h('div', { class: 'segmented range-tabs', role: 'tablist', 'aria-label': 'Период графиков' },
    RANGE_TABS.map(([key, label]) => {
      const btn = h('button', {
        type: 'button', class: 'segment-btn range-tab', role: 'tab', dataset: { range: key },
        on: { click: () => setRange(key) },
      }, label);
      rangeButtons.set(key, btn);
      return btn;
    }),
  );

  const pollBtn = button('Опросить', {
    variant: 'secondary', iconName: 'refresh',
    onClick: async () => {
      if (polling) return;
      polling = true;
      pollBtn.disabled = true;
      pollBtn.classList.add('is-loading');
      try {
        await api(`/api/servers/${id}/poll`, { method: 'POST' });
        toast('Запрос к агенту выполнен', 'success', 2600);
        await reload(true);
      } catch (err) {
        toast(err.message || 'Не удалось опросить агент', 'error');
      } finally {
        polling = false;
        pollBtn.disabled = false;
        pollBtn.classList.remove('is-loading');
      }
    },
  });
  const configureBtn = button('Настроить', {
    variant: 'secondary', iconName: 'settings',
    onClick: () => openServerForm({ server: detail.server, onSaved: () => reload(true) }),
  });

  const titleNode = h('span', { class: 'title-with-tag' }, detail.server.name,
    detail.server.isLocal ? h('span', { class: 'tiny-tag' }, 'локальный') : null,
  );
  const headSubtitle = h('p', { class: 'page-subtitle' });
  const headTitle = h('h1', null, titleNode);
  const pageHeaderNode = pageHeader({
    eyebrow: 'Сервер',
    title: headTitle,
    actions: h('div', { class: 'inline-actions' }, pollBtn, configureBtn),
  });
  // pageHeader создаёт собственный h1; подменяем его содержимое и подзаголовок.
  pageHeaderNode.querySelector('h1').replaceWith(headTitle);
  pageHeaderNode.querySelector('.page-heading').appendChild(headSubtitle);

  const page = h('div', { class: 'page server-detail-page' },
    h('a', { class: 'back-link', href: '/servers' }, icon('arrowLeft', 15), 'Все серверы'),
    pageHeaderNode,
    alertBox,
    summaryStrip,
    h('div', { class: 'charts-toolbar' },
      h('div', { class: 'charts-toolbar-title' }, icon('activity', 17), 'История нагрузки'),
      h('div', { class: 'charts-toolbar-controls' }, rangeTabs),
    ),
    chartsGrid,
  );

  function destroyCharts() {
    for (const chart of charts) chart.destroy();
    charts = [];
  }

  function renderHeader() {
    const server = detail.server;
    titleNode.replaceChildren(server.name, server.isLocal ? h('span', { class: 'tiny-tag' }, 'локальный') : null);
    const state = serverOnlineInfo(server);
    const version = serverVersionLabel(server.info || detail.latest?.system);
    const host = server.info?.hostname || detail.latest?.system?.hostname;
    headSubtitle.textContent = `${version}${host ? ` · ${host}` : ''} · ${state.label.toLowerCase()}`;
    document.title = `${server.name} — Маяк`;
  }

  function renderAlerts() {
    const server = detail.server;
    const nodes = [];
    if (!server.enabled) {
      nodes.push(h('div', { class: 'alert-banner alert-neutral' }, icon('info', 18),
        h('div', null, h('strong', null, 'Мониторинг сервера отключён'), h('span', null, 'Включите его в настройках, чтобы возобновить опросы.')),
      ));
    } else if (!server.online && server.lastAttemptAt) {
      nodes.push(h('div', { class: 'alert-banner alert-danger' }, icon('wifiOff', 18),
        h('div', null,
          h('strong', null, 'Сервер не отвечает'),
          h('span', null, `${server.lastError || 'Агент недоступен'} · последняя попытка ${fmtRelative(server.lastAttemptAt)}`),
        ),
      ));
    } else if (server.online && server.lastOkAt) {
      const parts = [`ответ ${fmtRelative(server.lastOkAt)}`];
      if (server.lastLatencyMs != null) parts.push(`задержка агента ${Math.round(server.lastLatencyMs)} мс`);
      nodes.push(h('div', { class: 'server-live-note' }, h('span', { class: 'live-mini-dot' }), h('span', null, `Агент на связи · ${parts.join(' · ')}`)));
    }
    alertBox.replaceChildren(...nodes);
  }

  function renderSummary() {
    const latest = detail.latest;
    const system = latest?.system || {};
    const memory = latest?.memory || {};
    const cpu = latest?.cpu || {};
    const info = detail.server.info || {};
    summaryStrip.replaceChildren(
      infoCard({
        iconName: 'clock', label: 'Аптайм', value: latest ? fmtDuration(system.uptimeSec) : '—',
        sub: latest ? 'с последней загрузки' : 'нет данных',
      }),
      infoCard({
        iconName: 'cpu', label: 'Процессор', value: cpu.cores ? `${cpu.cores} ядер` : '—',
        sub: cpu.model || info.cpuModel || '', title: cpu.model || info.cpuModel || '',
      }),
      infoCard({
        iconName: 'memory', label: 'Оперативная память', value: fmtBytes(memory.total),
        sub: memory.total ? `свободно ${fmtBytes(memory.available)}` : 'нет данных',
      }),
      infoCard({
        iconName: 'server', label: 'Система', value: info.distro || system.distro || system.osName || info.osName || '—',
        sub: system.arch ? `${system.arch} · ядро ${system.kernel || system.release || '—'}` : (info.arch || ''),
      }),
    );
  }

  function renderCharts() {
    destroyCharts();
    const latest = detail.latest || {};
    const summary = detail.summary || {};
    const defs = ['cpu', 'ram', 'disk', 'network'];
    chartsGrid.replaceChildren(...defs.map((metricKey) => {
      const def = metricView(metricKey, detail);
      const isCpu = metricKey === 'cpu';
      const isRam = metricKey === 'ram';
      const isDisk = metricKey === 'disk';
      const isNet = metricKey === 'network';
      const iconEl = h('span', { class: 'metric-card-icon' }, icon(def.iconName, 17));
      iconEl.style.color = def.color;
      let headline = '—';
      let subline = '';
      if (isCpu) {
        headline = fmtPct(latest.cpu?.usage, 1);
        subline = latest.cpu?.loadAvg?.some((v) => Number(v) > 0)
          ? `load average ${latest.cpu.loadAvg.map((v) => (Number(v) || 0).toFixed(2)).join(' · ')}`
          : 'текущая загрузка';
      } else if (isRam) {
        headline = fmtPct(latest.memory?.usagePct, 1);
        subline = latest.memory ? `${fmtBytes(latest.memory.used)} из ${fmtBytes(latest.memory.total)}` : '';
      } else if (isDisk) {
        headline = fmtPct(summary.diskMax, 1);
        subline = 'максимальная занятость за период';
      } else if (isNet) {
        headline = fmtBitrate((latest.network?.rxBps || 0) + (latest.network?.txBps || 0));
        subline = `↓ ${fmtBitrate(latest.network?.rxBps)}   ↑ ${fmtBitrate(latest.network?.txBps)}`;
      }

      const chartArea = h('div', { class: 'metric-chart-area' });
      const chartFoot = h('div', { class: 'metric-card-stats' });
      const stats = def.stats.filter((stat) => {
        if (isCpu) return ['Среднее', 'Пик', 'Ядер'].includes(stat.label);
        if (isRam) return ['Среднее', 'Объём', 'Свободно'].includes(stat.label);
        if (isNet) return stat.label !== 'Пик входа';
        return true;
      });
      chartFoot.replaceChildren(...stats.map((stat) => h('div', { class: 'metric-card-stat' },
        h('span', null, stat.label), h('strong', null, stat.value),
      )));
      if (isNet) {
        chartFoot.appendChild(h('div', { class: 'metric-card-stat' },
          h('span', null, 'Пик входа'), h('strong', null, fmtBitrate((summary.netRxMaxMbps || 0) * 1e6 / 8)),
        ));
      }

      const card = h('section', { class: `metric-card metric-card-${metricKey}` },
        h('div', { class: 'metric-card-head' },
          h('div', { class: 'metric-card-title' }, iconEl, h('div', null, h('h2', null, def.title), h('span', { class: 'metric-card-now' }, subline))),
          h('strong', { class: 'metric-card-value' }, headline),
        ),
        chartArea,
        isDisk ? buildDiskList(latest.disks || []) : null,
        chartFoot,
      );
      return card;
    }));

    // Контейнеры уже в DOM — можно монтировать адаптивные графики.
    const cards = [...chartsGrid.children];
    defs.forEach((metricKey, index) => {
      const def = metricView(metricKey, detail);
      const area = cards[index]?.querySelector('.metric-chart-area');
      if (!area) return;
      const chart = mountTimeChart(area, {
        data: detail.series,
        xKey: 'ts',
        series: def.series,
        height: 232,
        yMax: def.yMax,
        yFormat: def.yFormat,
        tooltipFormat: def.tooltipFormat,
        emptyText: 'Нет истории за выбранный период',
        ariaLabel: `${def.title}: ${detail.server.name}`,
      });
      charts.push(chart);
    });
  }

  function buildDiskList(disks) {
    if (!disks.length) return h('div', { class: 'disk-list disk-list-empty' }, 'Разделы дисков не обнаружены');
    return h('div', { class: 'disk-list' }, ...disks.map((disk) => {
      const pct = Math.min(100, Math.max(0, Number(disk.usagePct) || 0));
      return h('div', { class: 'disk-row' },
        h('div', { class: 'disk-row-head' },
          h('div', { class: 'disk-name' }, h('strong', null, disk.mount), h('span', null, disk.fs || '')),
          h('span', { class: 'disk-usage-text' }, `${fmtBytes(disk.used)} из ${fmtBytes(disk.total)}`),
          h('strong', { class: `disk-percent text-${diskTone(pct)}` }, fmtPct(pct, 0)),
        ),
        h('div', { class: 'meter' }, h('span', { class: `meter-fill meter-${diskTone(pct)}`, style: { width: `${pct}%` } })),
      );
    }));
  }

  function syncRangeTabs() {
    for (const [key, btn] of rangeButtons) {
      const active = key === range;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  function renderAll() {
    renderHeader();
    renderAlerts();
    renderSummary();
    syncRangeTabs();
    renderCharts();
  }

  async function setRange(next) {
    if (!VALID_RANGES.has(next) || next === range) return;
    range = next;
    syncRangeTabs();
    await reload(false);
  }

  async function reload(quiet = true) {
    if (reloading) { reloadAgain = true; return; }
    reloading = true;
    const token = ++loadToken;
    chartsGrid.classList.add('is-updating');
    try {
      const next = await api(`/api/servers/${id}?range=${range}`);
      if (destroyed || token !== loadToken) return;
      detail = next;
      renderAll();
    } catch (err) {
      if (!quiet && !destroyed) toast(err.message || 'Не удалось обновить данные сервера', 'error');
      else console.warn(err);
    } finally {
      reloading = false;
      if (token === loadToken) chartsGrid.classList.remove('is-updating');
      if (reloadAgain && !destroyed) { reloadAgain = false; reload(true); }
    }
  }

  function scheduleReload() {
    if (destroyed || reloadTimer) return;
    reloadTimer = setTimeout(() => { reloadTimer = null; reload(true); }, 350);
  }

  renderAll();
  root.replaceChildren(page);
  ctx.subscribe((message) => {
    if (!message) return;
    if ((message.type === 'servers' || message.type === 'metrics') && (!message.serverId || message.serverId === id)) scheduleReload();
  });
  ctx.onCleanup(() => {
    destroyed = true;
    clearTimeout(reloadTimer);
    destroyCharts();
    document.title = 'Маяк — мониторинг серверов';
  });
  return null;
}
