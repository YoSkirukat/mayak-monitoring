import { api } from '../api.js';
import {
  badge, button, emptyState, h, icon, loader, pageHeader, panel, statusDot,
} from '../ui.js';
import { mountTimeChart } from '../charts.js';
import {
  computeAttention, metricView, serverOnlineInfo, siteExpiry, siteStatusInfo,
} from '../components.js';
import {
  fmtBitrate, fmtDaysShort, fmtDuration, fmtMs, fmtPct, fmtRelative, fmtWeekday,
} from '../format.js';

const RANGE_TABS = [['1h', '1 час'], ['6h', '6 часов'], ['24h', '24 часа'], ['7d', '7 дней']];
const METRIC_TABS = [['cpu', 'CPU', 'cpu'], ['ram', 'RAM', 'memory'], ['disk', 'Диск', 'hardDrive'], ['network', 'Сеть', 'network']];
const VALID_RANGES = new Set(RANGE_TABS.map(([key]) => key));
const VALID_METRICS = new Set(METRIC_TABS.map(([key]) => key));

function readStorage(key, fallback = null) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function writeStorage(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* noop */ }
}

function statCard({ label, iconName, value, sub = '', tone = 'neutral', title = '' }) {
  return h('article', { class: `stat-card stat-${tone}`, title: title || undefined },
    h('div', { class: 'stat-card-top' },
      h('span', { class: 'stat-label' }, label),
      h('span', { class: 'stat-icon' }, icon(iconName, 19)),
    ),
    h('div', { class: 'stat-value' }, value),
    h('div', { class: 'stat-sub' }, sub),
  );
}

function miniMetric(label, value) {
  return h('div', { class: 'server-mini' }, h('span', null, label), h('strong', null, value));
}

function compactSiteRow(site) {
  const info = siteStatusInfo(site);
  const exp = siteExpiry(site);
  return h('a', { class: 'site-preview-row', href: '/sites' },
    h('div', { class: 'site-preview-main' },
      statusDot(info.tone, info.tone === 'ok'),
      h('div', { class: 'site-preview-name' }, h('strong', null, site.name), h('span', null, site.host || site.url)),
    ),
    h('span', { class: 'site-preview-status' }, badge(info.short, info.tone)),
    h('span', { class: 'site-ms', title: 'Время ответа HTTP' }, fmtMs(site.responseMs)),
    h('span', { class: 'site-exp', title: 'Срок SSL-сертификата' }, icon('lock', 13), fmtDaysShort(exp.tlsDays)),
    h('span', { class: 'site-exp', title: 'Срок регистрации домена' }, icon('calendar', 13), fmtDaysShort(exp.domainDays)),
    icon('chevronRight', 15, 'site-row-arrow'),
  );
}

export async function renderOverview(ctx) {
  const root = ctx.root;
  let servers = [];
  let sites = [];
  let events = [];
  let detail = null;
  let selectedServerId = Number(readStorage('mayak:overviewServer')) || null;
  let range = readStorage('mayak:overviewRange', '1h');
  if (!VALID_RANGES.has(range)) range = '1h';
  let metric = readStorage('mayak:overviewMetric', 'cpu');
  if (!VALID_METRICS.has(metric)) metric = 'cpu';
  let destroyed = false;
  let chart = null;
  let refreshTimer = null;
  let refreshing = false;
  let refreshAgain = false;
  let loadToken = 0;

  const [serversRes, sitesRes, eventsRes] = await Promise.all([
    api('/api/servers'), api('/api/sites'), api('/api/events?limit=12'),
  ]);
  servers = serversRes.servers;
  sites = sitesRes.sites;
  events = eventsRes.events;
  if (!servers.some((s) => s.id === selectedServerId)) selectedServerId = servers[0]?.id ?? null;
  if (selectedServerId) detail = await api(`/api/servers/${selectedServerId}?range=${range}`);

  const statsRow = h('div', { class: 'stats-grid' });

  const serverSelect = h('select', { class: 'select select-server', 'aria-label': 'Выбрать сервер' });
  const chartOrb = h('span', { class: 'chart-orb' }, icon('activity', 17));
  const chartTitle = h('h2', null, 'Динамика нагрузки');
  const chartSub = h('p', { class: 'chart-sub' });
  const chartArea = h('div', { class: 'chart-area' });
  const chartStats = h('div', { class: 'chart-stats' });
  const metricButtons = new Map();
  const rangeButtons = new Map();

  const metricTabs = h('div', { class: 'segmented metric-tabs', role: 'tablist', 'aria-label': 'Показатель' },
    METRIC_TABS.map(([key, label, iconName]) => {
      const btn = h('button', {
        type: 'button', class: 'segment-btn metric-tab', role: 'tab', dataset: { metric: key },
        on: { click: () => setMetric(key) },
      }, icon(iconName, 15), h('span', null, label));
      metricButtons.set(key, btn);
      return btn;
    }),
  );
  const rangeTabs = h('div', { class: 'segmented range-tabs', role: 'tablist', 'aria-label': 'Период' },
    RANGE_TABS.map(([key, label]) => {
      const btn = h('button', {
        type: 'button', class: 'segment-btn range-tab', role: 'tab', dataset: { range: key },
        on: { click: () => setRange(key) },
      }, label);
      rangeButtons.set(key, btn);
      return btn;
    }),
  );

  const chartPanel = h('section', { class: 'panel chart-panel' },
    h('div', { class: 'chart-panel-head' },
      h('div', { class: 'chart-heading' },
        h('div', { class: 'title-line' }, chartOrb, chartTitle),
        chartSub,
      ),
      h('label', { class: 'server-picker' }, icon('server', 15), serverSelect, icon('chevronDown', 14)),
    ),
    h('div', { class: 'chart-toolbar' }, metricTabs, rangeTabs),
    chartArea,
    chartStats,
  );

  const serverList = h('div', { class: 'server-list' });
  const serverPanel = panel('Серверы', {
    subtitle: 'Текущая нагрузка и доступность агентов',
    actions: h('a', { href: '/servers', class: 'link-more' }, 'Все серверы', icon('arrowRight', 14)),
    className: 'server-panel',
  }, serverList);

  const sitePreview = h('div', { class: 'site-preview' });
  const sitesPanel = panel('Сайты под наблюдением', {
    actions: h('a', { href: '/sites', class: 'link-more' }, 'Все сайты', icon('arrowRight', 14)),
    className: 'sites-panel',
  }, sitePreview);

  const eventsBody = h('div', { class: 'events-list' });
  const eventsPanel = panel('Лента событий', { subtitle: 'Переходы состояний серверов и сайтов', className: 'events-panel' }, eventsBody);

  const page = h('div', { class: 'page overview-page' },
    pageHeader({
      eyebrow: 'Панель наблюдения',
      title: 'Обзор',
      subtitle: 'Главное о ваших серверах и сайтах — на одном экране.',
      actions: h('div', { class: 'date-chip' }, icon('calendar', 15), fmtWeekday()),
    }),
    statsRow,
    h('div', { class: 'overview-grid' }, chartPanel, serverPanel),
    h('div', { class: 'overview-bottom' }, sitesPanel, eventsPanel),
  );

  function savePrefs() {
    if (selectedServerId) writeStorage('mayak:overviewServer', selectedServerId);
    writeStorage('mayak:overviewRange', range);
    writeStorage('mayak:overviewMetric', metric);
  }

  function setMetric(next) {
    if (!VALID_METRICS.has(next) || next === metric) return;
    metric = next;
    savePrefs();
    renderChart();
  }

  function setRange(next) {
    if (!VALID_RANGES.has(next) || next === range) return;
    range = next;
    savePrefs();
    loadDetail();
  }

  function renderStats() {
    const online = servers.filter((s) => s.enabled && s.online).length;
    const enabledServers = servers.filter((s) => s.enabled).length;
    const upSites = sites.filter((s) => s.enabled && s.ok === true).length;
    const enabledSites = sites.filter((s) => s.enabled).length;
    const loadCandidates = servers.filter((s) => s.enabled && s.online && s.latest);
    const hottest = [...loadCandidates].sort((a, b) => (b.latest?.cpu?.usage || 0) - (a.latest?.cpu?.usage || 0))[0];
    const attention = computeAttention(servers, sites);
    statsRow.replaceChildren(
      statCard({
        label: 'Серверы', iconName: 'server', value: [String(online), h('span', { class: 'stat-of' }, `/ ${enabledServers}`)],
        sub: attention.parts.some((p) => p.key === 'server') ? 'Есть серверы не на связи' : enabledServers ? 'Все на связи' : 'Добавьте агент',
        tone: online < enabledServers ? 'danger' : enabledServers ? 'ok' : 'neutral',
      }),
      statCard({
        label: 'Сайты', iconName: 'globe', value: [String(upSites), h('span', { class: 'stat-of' }, `/ ${enabledSites}`)],
        sub: attention.parts.some((p) => p.key === 'site') ? 'Есть недоступные сайты' : enabledSites ? 'Отвечают без ошибок' : 'Добавьте первый сайт',
        tone: attention.parts.some((p) => p.key === 'site') ? 'danger' : enabledSites ? 'ok' : 'neutral',
      }),
      statCard({
        label: 'CPU · максимум сейчас', iconName: 'cpu',
        value: hottest ? fmtPct(hottest.latest.cpu?.usage, 0) : '—',
        sub: hottest ? `на сервере «${hottest.name}»` : 'нет данных о нагрузке',
        tone: hottest && hottest.latest.cpu?.usage >= 90 ? 'danger' : hottest && hottest.latest.cpu?.usage >= 75 ? 'warning' : 'neutral',
      }),
      statCard({
        label: 'Требуют внимания', iconName: 'shield', value: String(attention.count),
        sub: attention.text, title: attention.text,
        tone: attention.count === 0 ? 'ok' : attention.parts.some((p) => ['site', 'server', 'tls', 'domain'].includes(p.key)) ? 'warning' : 'neutral',
      }),
    );
  }

  function renderServerSelect() {
    serverSelect.replaceChildren(...servers.map((s) => h('option', { value: String(s.id) }, `${s.name}${s.online ? '' : ' · не в сети'}`)));
    serverSelect.disabled = servers.length === 0;
    if (selectedServerId) serverSelect.value = String(selectedServerId);
  }

  function renderServerList() {
    if (servers.length === 0) {
      serverList.replaceChildren(emptyState({
        iconName: 'server', title: 'Серверов пока нет', compact: true,
        text: 'Запустите агент на сервере и добавьте его в разделе «Серверы».',
        action: button('К серверам', { variant: 'secondary', size: 'sm', iconName: 'server', onClick: () => ctx.navigate('/servers') }),
      }));
      return;
    }
    serverList.replaceChildren(...servers.map((server) => {
      const state = serverOnlineInfo(server);
      const latest = server.latest;
      const diskPct = latest ? Math.max(0, ...(latest.disks || []).map((d) => Number(d.usagePct) || 0)) : 0;
      const net = latest ? (latest.network?.rxBps || 0) + (latest.network?.txBps || 0) : 0;
      return h('a', { class: `server-card-link ${selectedServerId === server.id ? 'is-selected' : ''}`, href: `/servers/${server.id}` },
        h('div', { class: 'server-card-head' },
          h('div', { class: 'server-name-line' },
            statusDot(state.tone, state.tone === 'ok'),
            h('strong', null, server.name),
            server.isLocal ? h('span', { class: 'tiny-tag' }, 'локальный') : null,
          ),
          h('span', { class: `server-state-text text-${state.tone}` }, state.label),
          icon('chevronRight', 15, 'server-arrow'),
        ),
        latest ? [
          h('div', { class: 'server-meta-line' },
            h('span', null, server.info?.hostname || latest.system?.hostname || '—'),
            h('span', { class: 'meta-sep' }, '·'),
            h('span', null, `uptime ${fmtDuration(latest.system?.uptimeSec)}`),
          ),
          h('div', { class: 'server-mini-grid' },
            miniMetric('CPU', fmtPct(latest.cpu?.usage, 0)),
            miniMetric('RAM', fmtPct(latest.memory?.usagePct, 0)),
            miniMetric('Диск', fmtPct(diskPct, 0)),
            miniMetric('Сеть', fmtBitrate(net)),
          ),
        ] : h('p', { class: 'server-meta-line' }, server.lastError || 'Данные ещё не получены'),
        !server.online && server.lastAttemptAt && server.lastError
          ? h('div', { class: 'server-offline-note' }, icon('alertCircle', 14), h('span', null, server.lastError))
          : null,
      );
    }));
  }

  function renderChart() {
    for (const [key, btn] of metricButtons) {
      const active = key === metric;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    for (const [key, btn] of rangeButtons) {
      const active = key === range;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    if (!selectedServerId || !detail) {
      if (chart) { chart.destroy(); chart = null; }
      chartSub.textContent = 'Нет сервера для отображения';
      chartArea.replaceChildren(emptyState({
        iconName: 'server', title: 'Нужен хотя бы один сервер', compact: true,
        text: 'Добавьте агент — графики появятся после первых опросов.',
        action: button('Добавить сервер', { variant: 'secondary', size: 'sm', iconName: 'plus', onClick: () => ctx.navigate('/servers') }),
      }));
      chartStats.replaceChildren();
      return;
    }
    const def = metricView(metric, detail);
    chartOrb.style.color = def.color;
    chartTitle.textContent = def.title;
    chartSub.textContent = `${def.short}${def.unit === '%' ? '' : ` · ${def.unit}`} · ${detail.server.name}${detail.server.online ? '' : ' · данные с последнего успешного опроса'}`;
    const options = {
      data: detail.series,
      xKey: 'ts',
      series: def.series,
      height: 292,
      yMax: def.yMax,
      yFormat: def.yFormat,
      tooltipFormat: def.tooltipFormat,
      emptyText: 'История появится после первых опросов сервера',
      ariaLabel: `${def.title}: ${detail.server.name}`,
    };
    if (chart) chart.update(options);
    else chart = mountTimeChart(chartArea, options);
    chartStats.replaceChildren(...def.stats.map((stat) => h('div', { class: 'chart-stat' },
      h('span', null, stat.label), h('strong', null, stat.value),
    )));
  }

  function renderSites() {
    if (sites.length === 0) {
      sitePreview.replaceChildren(emptyState({
        iconName: 'globe', title: 'Пока ни одного сайта', compact: true,
        text: 'Добавьте адрес — Маяк проверит доступность, SSL и срок домена.',
        action: button('Добавить сайт', { variant: 'secondary', size: 'sm', iconName: 'plus', onClick: () => ctx.navigate('/sites') }),
      }));
      return;
    }
    const sorted = [...sites].sort((a, b) => {
      const aBad = a.ok === false ? 0 : a.ok === null ? 2 : 1;
      const bBad = b.ok === false ? 0 : b.ok === null ? 2 : 1;
      return aBad - bBad || a.name.localeCompare(b.name, 'ru');
    }).slice(0, 5);
    const head = h('div', { class: 'site-preview-head' },
      h('span', null, 'Сайт'), h('span', null, 'Ответ'), h('span', null, 'Время'), h('span', null, 'SSL'), h('span', null, 'Домен'), h('span', null, ''),
    );
    sitePreview.replaceChildren(head, ...sorted.map(compactSiteRow));
  }

  function renderEvents() {
    if (events.length === 0) {
      eventsBody.replaceChildren(emptyState({
        iconName: 'clock', title: 'Пока тихо', compact: true,
        text: 'Здесь появятся события доступности серверов и сайтов.',
      }));
      return;
    }
    eventsBody.replaceChildren(...events.slice(0, 8).map((event) => {
      const tone = event.level === 'critical' ? 'danger' : event.level === 'warning' ? 'warning' : 'ok';
      const iconName = event.level === 'critical' ? 'alertTriangle' : event.level === 'warning' ? 'alertCircle' : 'checkCircle';
      return h('div', { class: `event-item event-${tone}` },
        h('span', { class: 'event-icon' }, icon(iconName, 16)),
        h('div', { class: 'event-copy' },
          h('strong', null, event.title),
          event.detail ? h('span', null, event.detail) : null,
        ),
        h('time', { class: 'event-time', title: new Date(event.ts).toLocaleString('ru-RU') }, fmtRelative(event.ts)),
      );
    }));
  }

  async function loadDetail() {
    savePrefs();
    renderChart();
    if (!selectedServerId) { detail = null; renderChart(); return; }
    const token = ++loadToken;
    chartArea.classList.add('is-updating');
    try {
      const next = await api(`/api/servers/${selectedServerId}?range=${range}`);
      if (destroyed || token !== loadToken) return;
      detail = next;
      renderChart();
    } catch (err) {
      if (token !== loadToken || destroyed) return;
      if (err?.status === 404) {
        await refreshAll(true);
      } else {
        console.warn(err);
      }
    } finally {
      if (token === loadToken) chartArea.classList.remove('is-updating');
    }
  }

  async function refreshAll(quiet = true) {
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    try {
      const [serversNext, sitesNext, eventsNext] = await Promise.all([
        api('/api/servers'), api('/api/sites'), api('/api/events?limit=12'),
      ]);
      if (destroyed) return;
      servers = serversNext.servers;
      sites = sitesNext.sites;
      events = eventsNext.events;
      if (!servers.some((s) => s.id === selectedServerId)) {
        selectedServerId = servers[0]?.id ?? null;
        detail = null;
      }
      renderStats();
      renderServerSelect();
      renderServerList();
      renderSites();
      renderEvents();
      if (selectedServerId) {
        try {
          const next = await api(`/api/servers/${selectedServerId}?range=${range}`);
          if (!destroyed) { detail = next; renderChart(); }
        } catch (err) {
          if (err?.status !== 404) console.warn(err);
        }
      } else {
        detail = null;
        renderChart();
      }
    } catch (err) {
      if (!quiet && !destroyed) console.warn(err);
    } finally {
      refreshing = false;
      if (refreshAgain && !destroyed) {
        refreshAgain = false;
        scheduleRefresh();
      }
    }
  }

  function scheduleRefresh() {
    if (destroyed || refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshAll(true);
    }, 350);
  }

  serverSelect.addEventListener('change', () => {
    selectedServerId = Number(serverSelect.value) || null;
    savePrefs();
    renderServerList();
    loadDetail();
  });

  renderStats();
  renderServerSelect();
  renderServerList();
  renderSites();
  renderEvents();
  renderChart();
  root.replaceChildren(page);

  ctx.subscribe((message) => {
    if (!message || message.type === 'logs') return;
    scheduleRefresh();
  });

  ctx.onCleanup(() => {
    destroyed = true;
    clearTimeout(refreshTimer);
    if (chart) { chart.destroy(); chart = null; }
  });
  return null;
}
