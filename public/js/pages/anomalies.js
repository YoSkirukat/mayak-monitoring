import { api } from '../api.js';
import {
  badge, button, emptyState, h, icon, loader, pageHeader,
} from '../ui.js';
import {
  fmtDateTime, fmtDateTimeFull, fmtNumber, fmtRelative, plural,
} from '../format.js';

const KIND_META = {
  not_found_scan: { label: 'Несуществующие страницы', icon: 'search' },
  repeated_requests: { label: 'Однотипные запросы', icon: 'refresh' },
  crawler_signature: { label: 'Признаки парсинга', icon: 'activity' },
  request_flood: { label: 'Всплеск запросов', icon: 'network' },
  sensitive_paths: { label: 'Чувствительные пути', icon: 'lock' },
  server_error_spike: { label: 'Ошибки 5xx', icon: 'alertTriangle' },
  log_error_spike: { label: 'Всплеск ошибок в журнале', icon: 'alertTriangle' },
  repeated_log_errors: { label: 'Повторяющиеся ошибки', icon: 'refresh' },
};
const KIND_OPTIONS = Object.entries(KIND_META);
const RANGE_TABS = [
  ['1h', '1 час'], ['6h', '6 часов'], ['24h', '24 часа'],
  ['7d', '7 дней'], ['30d', '30 дней'], ['all', 'Всё время'],
];
const SEVERITY_OPTIONS = [
  ['', 'Любая важность'], ['critical', 'Критические'], ['warning', 'Предупреждения'],
];
const DETAIL_FIELDS = [
  ['requests', 'Запросов'],
  ['totalRequests', 'Всего запросов в окне'],
  ['notFound', 'Ответов 404/410'],
  ['ratio', 'Доля, %'],
  ['perMinute', 'Запросов в минуту'],
  ['distinctPaths', 'Разных путей'],
  ['automatedRequests', 'Автоматизированных запросов'],
  ['errors5xx', 'Ответов 5xx'],
  ['events', 'Событий'],
  ['userAgent', 'User-Agent'],
  ['errors', 'Ошибок в журнале'],
  ['criticalEvents', 'Критических ошибок'],
  ['uniqueMessages', 'Разных сообщений'],
  ['occurrences', 'Повторов'],
  ['totalErrors', 'Всего ошибок в окне'],
  ['template', 'Шаблон сообщения'],
];

function statCard({ label, iconName, value, sub = '', tone = 'neutral' }) {
  return h('article', { class: `stat-card stat-${tone}` },
    h('div', { class: 'stat-card-top' },
      h('span', { class: 'stat-label' }, label),
      h('span', { class: 'stat-icon' }, icon(iconName, 19)),
    ),
    h('div', { class: 'stat-value' }, value),
    h('div', { class: 'stat-sub' }, sub),
  );
}

function kindInfo(kind) {
  return KIND_META[kind] || { label: kind || 'Аномалия', icon: 'activity' };
}

function detailValue(key, value) {
  if (key === 'ratio') return `${fmtNumber(value, 1)}%`;
  if (typeof value === 'number') return fmtNumber(value, 1);
  return String(value ?? '');
}

function anomalyDetails(a) {
  const facts = [
    ['Окно', `${fmtDateTimeFull(a.bucketStart)} — ${fmtDateTimeFull(a.bucketEnd)}`],
    ['Первое событие', fmtDateTimeFull(a.firstSeen)],
    ['Последнее событие', fmtDateTimeFull(a.lastSeen)],
  ];
  if (a.ip) facts.push(['IP-адрес', a.ip]);
  if (a.method) facts.push(['Метод', a.method]);
  if (a.path) facts.push(['Путь', a.path]);
  const details = a.details || {};
  for (const [key, label] of DETAIL_FIELDS) {
    if (details[key] === undefined || details[key] === null || details[key] === '') continue;
    facts.push([label, detailValue(key, details[key])]);
  }
  const nodes = [h('div', { class: 'anomaly-facts' }, ...facts.map(([label, value]) =>
    h('div', { class: 'anomaly-fact' }, h('span', null, label), h('strong', null, value))))];
  if (Array.isArray(details.topPaths) && details.topPaths.length > 0) {
    nodes.push(h('div', { class: 'anomaly-paths' },
      h('div', { class: 'anomaly-paths-label' }, 'Частые пути в этом окне'),
      h('ul', null, ...details.topPaths.map((entry) =>
        h('li', null, h('code', null, entry.path), h('span', null, `${fmtNumber(entry.count, 0)} раз`)))),
    ));
  }
  if (Array.isArray(details.topPatterns) && details.topPatterns.length > 0) {
    nodes.push(h('div', { class: 'anomaly-paths' },
      h('div', { class: 'anomaly-paths-label' }, 'Частые сообщения об ошибках'),
      h('ul', null, ...details.topPatterns.map((entry) =>
        h('li', null, h('code', null, entry.path), h('span', null, `${fmtNumber(entry.count, 0)} раз`)))),
    ));
  }
  return h('div', { class: 'anomaly-details-body' }, ...nodes);
}

export async function renderAnomalies(ctx) {
  const root = ctx.root;
  let sources = [];
  let range = '24h';
  let kind = '';
  let severity = '';
  let sourceId = '';
  let query = '';
  let items = [];
  let total = 0;
  let summary = { total: 0, critical: 0, warning: 0, monitoredSources: 0 };
  let loading = false;
  let loadingMore = false;
  let error = '';
  let topIps = [];
  let loadSeq = 0;
  let destroyed = false;
  let searchTimer = null;
  let refreshTimer = null;
  const expandedIds = new Set();
  const refs = {};

  root.append(loader('Открываем журнал аномалий…'));
  const initialParams = new URLSearchParams({ range, limit: '50', offset: '0' });
  const [sourcesRes, initialData] = await Promise.all([
    api('/api/log-sources'),
    api(`/api/anomalies?${initialParams.toString()}`),
  ]);
  sources = sourcesRes.sources || [];
  items = initialData.anomalies || [];
  total = initialData.total || 0;
  summary = initialData.summary || summary;
  topIps = initialData.topIps || [];
  if (destroyed) return null;

  function queryParams(offset = 0) {
    const params = new URLSearchParams({ range, limit: '50', offset: String(offset) });
    if (kind) params.set('kind', kind);
    if (severity) params.set('severity', severity);
    if (sourceId) params.set('sourceId', sourceId);
    if (query.trim()) params.set('q', query.trim());
    return params.toString();
  }

  const statsHost = h('div', { class: 'stats-grid anomaly-stats', 'aria-live': 'polite' });
  const topIpsNote = h('p', { class: 'top-ips-note' });
  const topIpsList = h('div', { class: 'top-ips-list' });
  const topIpsPanel = h('section', { class: 'panel anomaly-top-panel' },
    h('div', { class: 'panel-head anomaly-top-head' },
      h('div', { class: 'panel-heading' },
        h('h2', null, 'ТОП-20 IP по количеству запросов'),
        topIpsNote,
      ),
    ),
    topIpsList,
  );
  const listHost = h('div', { class: 'anomaly-list-host' });
  const kindSelect = h('select', { class: 'select anomaly-filter-select', 'aria-label': 'Тип аномалии' },
    h('option', { value: '' }, 'Все типы'),
    ...KIND_OPTIONS.map(([key, meta]) => h('option', { value: key }, meta.label)),
  );
  const severitySelect = h('select', { class: 'select anomaly-filter-select', 'aria-label': 'Важность' },
    ...SEVERITY_OPTIONS.map(([value, label]) => h('option', { value }, label)),
  );
  const sourceSelect = h('select', { class: 'select anomaly-filter-select', 'aria-label': 'Источник логов' },
    h('option', { value: '' }, 'Все источники'),
    ...sources.map((source) => h('option', { value: String(source.id) }, `${source.name} · ${source.serverName || 'сервер'}`)),
  );
  const searchInput = h('input', {
    class: 'input', type: 'search', placeholder: 'IP, путь, тип, источник…', autocomplete: 'off',
    'aria-label': 'Поиск по журналу аномалий',
  });
  const searchBox = h('label', { class: 'search-box anomaly-search' }, icon('search', 15), searchInput);

  const rangeButtons = new Map();
  const rangeTabs = h('div', { class: 'segmented anomaly-range-tabs', role: 'tablist', 'aria-label': 'Период журнала' },
    ...RANGE_TABS.map(([value, label]) => {
      const btn = h('button', {
        type: 'button', class: 'segment-btn', role: 'tab',
        on: { click: () => { if (range === value) return; range = value; updateRangeTabs(); reloadFromStart(); } },
      }, label);
      btn.dataset.range = value;
      rangeButtons.set(value, btn);
      return btn;
    }),
  );

  function updateRangeTabs() {
    for (const [value, btn] of rangeButtons) {
      btn.classList.toggle('is-active', value === range);
      btn.setAttribute('aria-selected', value === range ? 'true' : 'false');
    }
  }

  const refreshBtn = button('Обновить', {
    variant: 'secondary', iconName: 'refresh', size: 'sm',
    onClick: () => reloadFromStart(),
  });

  const toolbar = h('div', { class: 'anomaly-toolbar' },
    h('div', { class: 'anomaly-toolbar-top' }, rangeTabs),
    h('div', { class: 'anomaly-filters' },
      severitySelect,
      kindSelect,
      sourceSelect,
      searchBox,
    ),
  );

  const panelNode = h('section', { class: 'panel anomaly-panel' },
    h('div', { class: 'panel-head anomaly-panel-head' },
      h('div', { class: 'panel-heading' },
        h('h2', null, 'Журнал аномалий'),
        h('p', null, 'Срабатывания анализатора сохраняются отдельно — их можно фильтровать и разбирать.'),
      ),
      h('div', { class: 'panel-actions' }, refreshBtn),
    ),
    toolbar,
    listHost,
  );

  const page = h('div', { class: 'page anomalies-page' },
    pageHeader({
      eyebrow: 'Безопасность логов',
      title: 'Аномалии',
      subtitle: 'Подозрительные запросы, перебор страниц, парсинг и всплески ошибок в access-логах.',
      actions: button('К источникам', { variant: 'secondary', iconName: 'fileText', onClick: () => ctx.navigate('/logs') }),
    }),
    statsHost,
    topIpsPanel,
    panelNode,
  );
  root.replaceChildren(page);

  function renderStats() {
    statsHost.replaceChildren(
      statCard({
        label: 'Найдено аномалий', iconName: 'activity', value: fmtNumber(summary.total, 0),
        sub: 'по текущему периоду и фильтрам', tone: 'neutral',
      }),
      statCard({
        label: 'Критических', iconName: 'alertTriangle', value: fmtNumber(summary.critical, 0),
        sub: summary.critical ? 'требуют внимания' : 'нет в выборке', tone: summary.critical ? 'danger' : 'neutral',
      }),
      statCard({
        label: 'На мониторинге', iconName: 'fileText', value: fmtNumber(summary.monitoredSources, 0),
        sub: summary.monitoredSources === 1 ? 'файловый источник с включённым анализом' : 'файловых источников с включённым анализом', tone: 'ok',
      }),
    );
  }

  function flagNode(item) {
    const code = item.countryCode;
    const label = item.countryName || code || 'Страна не определена';
    if (!code) {
      return h('span', { class: 'top-ip-flag top-ip-flag-unknown', title: label, 'aria-label': label }, icon('globe', 15));
    }
    const img = h('img', {
      class: 'top-ip-flag top-ip-flag-image',
      src: `https://flagcdn.com/w20/${encodeURIComponent(code.toLowerCase())}.png`,
      alt: `Флаг: ${label}`,
      title: `${label} (${code})`,
      width: '20', height: '15', loading: 'lazy', referrerpolicy: 'no-referrer',
    });
    img.addEventListener('error', () => {
      img.replaceWith(h('span', { class: 'top-ip-flag top-ip-flag-code', title: `${label} (${code})` }, code));
    });
    return img;
  }

  function renderTopIp(item, index) {
    return h('div', { class: 'top-ip-row' },
      h('span', { class: 'top-ip-rank' }, String(index + 1).padStart(2, '0')),
      flagNode(item),
      h('span', { class: 'top-ip-who' },
        h('strong', { class: 'top-ip-address mono' }, item.ip),
        h('span', { class: 'top-ip-country' }, item.countryName || 'Страна не определена'),
      ),
      h('span', { class: 'top-ip-requests' },
        h('strong', null, fmtNumber(item.requests, 0)),
        h('small', null, plural(item.requests, 'запрос', 'запроса', 'запросов')),
      ),
    );
  }

  function renderTopIps() {
    topIpsNote.textContent = `За выбранный период${sourceId ? ' · по выбранному источнику' : ' · по источникам с включённым мониторингом'}`;
    if (!topIps.length) {
      topIpsList.style.removeProperty('--top-ip-rows');
      topIpsList.replaceChildren(h('div', { class: 'top-ips-empty' },
        icon('network', 24),
        h('strong', null, 'Пока нет данных о запросах'),
        h('span', null, 'Включите мониторинг у файловых логов в разделе «Анализ логов» — после первого сканирования здесь появится ТОП-20.'),
      ));
      return;
    }
    topIpsList.style.setProperty('--top-ip-rows', String(Math.max(1, Math.ceil(topIps.length / 2))));
    topIpsList.replaceChildren(...topIps.map(renderTopIp));
  }

  function toggleExpanded(id) {
    if (expandedIds.has(id)) expandedIds.delete(id);
    else expandedIds.add(id);
    renderList();
  }

  function renderAnomaly(a) {
    const meta = kindInfo(a.kind);
    const expanded = expandedIds.has(a.id);
    const detailsId = `anomaly-details-${a.id}`;
    const severityTone = a.severity === 'critical' ? 'danger' : 'warning';
    const summaryBtn = h('button', {
      type: 'button', class: 'anomaly-summary',
      'aria-expanded': expanded ? 'true' : 'false',
      'aria-controls': detailsId,
      on: { click: () => toggleExpanded(a.id) },
    },
    h('span', { class: 'anomaly-icon' }, icon(meta.icon, 18)),
    h('span', { class: 'anomaly-copy' },
      h('span', { class: 'anomaly-headline' },
        h('strong', { class: 'anomaly-title' }, a.title),
        badge(a.severity === 'critical' ? 'Критично' : 'Внимание', severityTone, true),
      ),
      h('span', { class: 'anomaly-description' }, a.description),
      h('span', { class: 'anomaly-meta' },
        h('span', { title: fmtDateTimeFull(a.lastSeen) }, fmtDateTime(a.lastSeen)),
        h('span', null, `${a.serverName} · ${a.sourceName}`),
        h('span', { class: 'mono' }, a.ip || 'все IP'),
        h('span', null, `${fmtNumber(a.count, 0)} ${plural(a.count, 'событие', 'события', 'событий')}`),
      ),
    ),
    h('span', { class: 'anomaly-expand-icon' }, icon(expanded ? 'chevronUp' : 'chevronDown', 17)),
    );
    const children = [summaryBtn];
    if (expanded) {
      children.push(h('div', { class: 'anomaly-details', id: detailsId }, anomalyDetails(a)));
    }
    return h('article', { class: `anomaly-item anomaly-${a.severity}` }, ...children);
  }

  function renderList() {
    if (loading && items.length === 0) {
      listHost.replaceChildren(loader('Ищем аномалии…'));
      return;
    }
    if (error) {
      listHost.replaceChildren(h('div', { class: 'page-error page-error-inline' },
        h('div', { class: 'empty-icon' }, icon('alertTriangle', 26)),
        h('h2', null, 'Не удалось загрузить журнал'),
        h('p', null, error),
        button('Повторить', { variant: 'primary', iconName: 'refresh', onClick: () => reloadFromStart() }),
      ));
      return;
    }
    if (items.length === 0) {
      const enabled = summary.monitoredSources > 0;
      listHost.replaceChildren(h('div', { class: 'anomaly-empty' }, emptyState({
        iconName: enabled ? 'shield' : 'activity',
        title: enabled ? 'Аномалий не найдено' : 'Мониторинг ещё не включён',
        text: enabled
          ? 'За выбранный период и фильтры совпадений нет. Попробуйте изменить период или сбросить фильтры.'
          : 'Включите переключатель «Аномалии» у нужного файлового источника в разделе «Анализ логов» — журнал начнёт пополняться.',
        action: enabled
          ? button('Сбросить фильтры', { variant: 'secondary', iconName: 'refresh', onClick: () => resetFilters() })
          : button('Перейти к источникам', { variant: 'primary', iconName: 'fileText', onClick: () => ctx.navigate('/logs') }),
      })));
      return;
    }
    const list = h('div', { class: 'anomaly-list' }, ...items.map(renderAnomaly));
    if (items.length < total) {
      list.append(h('div', { class: 'anomaly-more' },
        button(loadingMore ? 'Загружаем…' : `Показать ещё · осталось ${fmtNumber(total - items.length, 0)}`, {
          variant: 'secondary', iconName: 'chevronDown', disabled: loadingMore, onClick: () => loadMore(),
        }),
      ));
    }
    listHost.replaceChildren(list);
  }

  function resetFilters() {
    kind = '';
    severity = '';
    sourceId = '';
    query = '';
    searchInput.value = '';
    kindSelect.value = '';
    severitySelect.value = '';
    sourceSelect.value = '';
    reloadFromStart();
  }

  async function load({ append = false } = {}) {
    const seq = ++loadSeq;
    if (append) loadingMore = true;
    else { loading = true; error = ''; }
    renderList();
    try {
      const data = await api(`/api/anomalies?${queryParams(append ? items.length : 0)}`);
      if (seq !== loadSeq || destroyed) return;
      items = append ? [...items, ...(data.anomalies || [])] : (data.anomalies || []);
      total = data.total || 0;
      summary = data.summary || summary;
      topIps = data.topIps || [];
      error = '';
      loading = false;
      loadingMore = false;
      renderStats();
      renderTopIps();
      renderList();
    } catch (err) {
      if (seq !== loadSeq || destroyed) return;
      loading = false;
      loadingMore = false;
      error = err?.message || 'Не удалось загрузить журнал аномалий';
      if (append) error = '';
      renderList();
    }
  }

  function reloadFromStart() {
    expandedIds.clear();
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    void load({ append: false });
  }

  async function loadMore() {
    if (loadingMore) return;
    await load({ append: true });
  }

  function scheduleRefresh() {
    if (destroyed || refreshTimer) return;
    refreshTimer = setTimeout(async () => {
      refreshTimer = null;
      try {
        const res = await api('/api/log-sources');
        if (destroyed) return;
        sources = res.sources || [];
        const previous = sourceId;
        sourceSelect.replaceChildren(
          h('option', { value: '' }, 'Все источники'),
          ...sources.map((source) => h('option', { value: String(source.id) }, `${source.name} · ${source.serverName || 'сервер'}`)),
        );
        sourceSelect.value = sources.some((source) => String(source.id) === previous) ? previous : '';
      } catch { /* следующий опрос или ручное обновление */ }
      await load({ append: false });
    }, 450);
  }

  updateRangeTabs();
  severitySelect.value = '';
  kindSelect.value = '';
  sourceSelect.value = '';
  severitySelect.addEventListener('change', () => { severity = severitySelect.value; reloadFromStart(); });
  kindSelect.addEventListener('change', () => { kind = kindSelect.value; reloadFromStart(); });
  sourceSelect.addEventListener('change', () => { sourceId = sourceSelect.value; reloadFromStart(); });
  searchInput.addEventListener('input', () => {
    query = searchInput.value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { searchTimer = null; if (!destroyed) reloadFromStart(); }, 350);
  });

  renderStats();
  renderTopIps();
  renderList();

  ctx.subscribe((message) => {
    if (!message) return;
    if (message.type === 'anomalies' || message.type === 'logs' || message.type === 'servers') scheduleRefresh();
  });
  ctx.onCleanup(() => {
    destroyed = true;
    if (searchTimer) clearTimeout(searchTimer);
    if (refreshTimer) clearTimeout(refreshTimer);
  });
  return null;
}
