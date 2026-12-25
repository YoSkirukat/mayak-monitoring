import { api } from '../api.js';
import {
  badge, button, emptyState, field, h, icon, iconButton, loader, openConfirm, openModal, pageHeader, panel, toast,
} from '../ui.js';
import { chartColors, mountTimeChart, sparkline } from '../charts.js';
import { expiryBadge, siteExpiry, siteStatusInfo } from '../components.js';
import {
  fmtDateFull, fmtDateTimeFull, fmtMs, fmtNumber, fmtRelative, plural,
} from '../format.js';

const HISTORY_RANGES = [['1h', '1 час'], ['6h', '6 часов'], ['24h', '24 часа'], ['7d', '7 дней']];
const INTERVAL_OPTIONS = [30, 60, 120, 300, 600, 1800];

function intervalLabel(sec) {
  if (sec < 60) return `${sec} сек`;
  if (sec % 60 === 0) return `${sec / 60} мин`;
  return `${sec} сек`;
}

function openSiteForm({ site = null, onSaved = null } = {}) {
  return new Promise((resolve) => {
    const editing = Boolean(site);
    let settled = false;
    let busy = false;
    const nameInput = h('input', {
      class: 'input', type: 'text', name: 'name', maxlength: '80', autocomplete: 'off',
      placeholder: editing ? '' : 'Например, «Основной сайт»', value: site?.name || '',
    });
    const urlInput = h('input', {
      class: 'input', type: 'text', name: 'url', autocomplete: 'off', spellcheck: 'false',
      placeholder: 'https://example.com', value: site?.url || '',
    });
    const intervalSelect = h('select', { class: 'select', name: 'intervalSec' },
      INTERVAL_OPTIONS.map((sec) => h('option', { value: String(sec), selected: (site?.intervalSec || 60) === sec }, intervalLabel(sec))),
    );
    const enabledInput = editing ? h('input', { type: 'checkbox', checked: site.enabled !== false }) : null;
    const errorBox = h('div', { class: 'form-error', role: 'alert', hidden: true });
    let toggleCheckbox = null;
    if (editing) {
      toggleCheckbox = h('input', { type: 'checkbox', checked: enabledInput.checked });
      toggleCheckbox.addEventListener('change', () => { enabledInput.checked = toggleCheckbox.checked; });
    }
    function finish(value) {
      if (settled) return;
      settled = true;
      resolve(value);
    }
    const cancelBtn = button('Отмена', { variant: 'ghost', onClick: () => modal.close() });
    const submitBtn = button(editing ? 'Сохранить изменения' : 'Добавить сайт', {
      variant: 'primary', type: 'submit', iconName: editing ? 'check' : 'plus',
    });
    async function submit(event) {
      event.preventDefault();
      if (busy) return;
      errorBox.hidden = true;
      const url = urlInput.value.trim();
      if (!url) {
        errorBox.textContent = 'Укажите адрес сайта.';
        errorBox.hidden = false;
        urlInput.focus();
        return;
      }
      const payload = { url, intervalSec: Number(intervalSelect.value) };
      const name = nameInput.value.trim();
      if (!editing) {
        if (name) payload.name = name;
      } else {
        if (name) payload.name = name;
        payload.enabled = enabledInput.checked;
      }
      busy = true;
      submitBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        const result = editing
          ? await api(`/api/sites/${site.id}`, { method: 'PATCH', body: payload })
          : await api('/api/sites', { method: 'POST', body: payload });
        toast(editing ? 'Сайт обновлён' : 'Сайт добавлен — выполняем первую проверку', 'success');
        finish(result.site || null);
        if (typeof onSaved === 'function') onSaved(result.site || null);
        modal.close();
      } catch (err) {
        errorBox.textContent = err?.message || 'Не удалось сохранить сайт.';
        errorBox.hidden = false;
      } finally {
        busy = false;
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    }

    const form = h('form', { class: 'form-stack', on: { submit }, novalidate: true },
      field('Название', nameInput, editing ? 'Оставьте пустым, чтобы сохранить текущее.' : 'Необязательно — по умолчанию возьмём домен.'),
      field('Адрес сайта', urlInput, editing
        ? 'При смене адреса история проверок этого сайта будет очищена.'
        : 'Можно без схемы: https:// подставится автоматически.'),
      field('Интервал проверки', intervalSelect, 'Каждая проверка включает HTTP, TCP-подключение, SSL и срок домена (RDAP).'),
      editing ? h('label', { class: 'toggle-row' },
        toggleCheckbox,
        h('span', { class: 'toggle-track', 'aria-hidden': 'true' }),
        h('span', { class: 'toggle-copy' }, h('strong', null, 'Мониторинг включён'), h('span', null, 'Выключите, чтобы временно прекратить проверки.')),
      ) : null,
      errorBox,
      h('div', { class: 'modal-footer' }, cancelBtn, submitBtn),
    );
    const modal = openModal({
      title: editing ? 'Настроить сайт' : 'Новый сайт',
      subtitle: editing ? 'Изменения вступают в силу сразу.' : 'Добавим сайт в наблюдение и проверим его в ближайшие секунды.',
      content: form,
      size: 'md',
      onClose: () => finish(null),
    });
  });
}

function summaryCard({ label, value, sub = '', tone = 'neutral', iconName }) {
  return h('div', { class: `site-summary-card site-summary-${tone}` },
    h('span', { class: 'site-summary-icon' }, icon(iconName, 18)),
    h('div', { class: 'site-summary-copy' },
      h('span', null, label),
      h('strong', null, String(value)),
      sub ? h('small', null, sub) : null,
    ),
  );
}

export async function renderSites(ctx) {
  const root = ctx.root;
  let sites = [];
  let destroyed = false;
  let loadTimer = null;
  let reloading = false;
  let reloadAgain = false;
  let search = '';
  let filter = 'all';

  root.append(loader('Загружаем сайты…'));
  const initial = await api('/api/sites');
  sites = initial.sites;

  const summaryStrip = h('div', { class: 'sites-summary' });
  const searchInput = h('input', {
    class: 'input input-search', type: 'search', placeholder: 'Найти сайт…', autocomplete: 'off', 'aria-label': 'Поиск по сайтам',
  });
  const filterSelect = h('select', { class: 'select select-filter', 'aria-label': 'Фильтр по состоянию' },
    h('option', { value: 'all' }, 'Все состояния'),
    h('option', { value: 'ok' }, 'Работают'),
    h('option', { value: 'problem' }, 'С проблемами'),
    h('option', { value: 'pending' }, 'Ожидают проверки'),
    h('option', { value: 'disabled' }, 'Отключены'),
  );
  searchInput.addEventListener('input', () => { search = searchInput.value.trim().toLowerCase(); renderTable(); });
  filterSelect.addEventListener('change', () => { filter = filterSelect.value; renderTable(); });
  const countLabel = h('span', { class: 'sites-count' });
  const tableHost = h('div', { class: 'sites-table-host' });
  const tablePanel = panel('Список сайтов', {
    subtitle: countLabel,
    className: 'sites-panel-table',
    actions: h('div', { class: 'sites-toolbar' },
      h('label', { class: 'search-box' }, icon('search', 15), searchInput),
      filterSelect,
    ),
    flush: true,
  }, tableHost);

  const page = h('div', { class: 'page sites-page' },
    pageHeader({
      eyebrow: 'Доступность',
      title: 'Сайты',
      subtitle: 'HTTP-ответ, скорость, SSL-сертификат и срок регистрации домена — в одном списке.',
      actions: h('div', { class: 'inline-actions' },
        iconButton('refresh', 'Обновить список', () => load(false)),
        button('Добавить сайт', { variant: 'primary', iconName: 'plus', onClick: addSite }),
      ),
    }),
    summaryStrip,
    tablePanel,
  );

  function filteredSites() {
    const list = sites.filter((site) => {
      if (filter === 'ok' && !(site.enabled && site.ok === true)) return false;
      if (filter === 'problem' && !(site.enabled && site.ok === false)) return false;
      if (filter === 'pending' && !(site.enabled && site.ok === null)) return false;
      if (filter === 'disabled' && site.enabled) return false;
      if (search) {
        const haystack = `${site.name} ${site.url} ${site.host}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });
    return list.sort((a, b) => {
      const rank = (s) => (s.enabled ? (s.ok === false ? 0 : s.ok === null ? 1 : 2) : 3);
      return rank(a) - rank(b) || a.name.localeCompare(b.name, 'ru');
    });
  }

  function renderSummary() {
    const active = sites.filter((s) => s.enabled);
    const up = active.filter((s) => s.ok === true).length;
    const down = active.filter((s) => s.ok === false).length;
    const pending = active.filter((s) => s.ok === null).length;
    const tlsSoon = active.filter((s) => typeof s.tls?.daysLeft === 'number' && s.tls.daysLeft <= 14).length;
    const domainsSoon = active.filter((s) => typeof s.domain?.daysLeft === 'number' && s.domain.daysLeft <= 14).length;
    summaryStrip.replaceChildren(
      summaryCard({ label: 'Работают', value: up, tone: 'ok', iconName: 'checkCircle', sub: up ? 'отвечают без ошибок' : 'пока нет данных' }),
      summaryCard({ label: 'Недоступны', value: down, tone: down ? 'danger' : 'neutral', iconName: 'alertCircle', sub: down ? 'требуют внимания' : 'всё в порядке' }),
      summaryCard({ label: 'Ожидают', value: pending, tone: 'neutral', iconName: 'clock', sub: 'первая проверка' }),
      summaryCard({ label: 'SSL ≤ 14 дн.', value: tlsSoon, tone: tlsSoon ? 'warning' : 'neutral', iconName: 'lock', sub: tlsSoon ? 'пора обновить' : 'сертификаты в порядке' }),
      summaryCard({ label: 'Домены ≤ 14 дн.', value: domainsSoon, tone: domainsSoon ? 'warning' : 'neutral', iconName: 'calendar', sub: domainsSoon ? 'проверьте продление' : 'сроки в порядке' }),
    );
  }

  async function addSite() {
    const created = await openSiteForm({});
    if (created) {
      await load(true);
      openSiteDrawer(created.id);
    }
  }

  async function editSite(site) {
    await openSiteForm({ site, onSaved: () => { load(true); } });
  }

  async function removeSite(site) {
    const ok = await openConfirm({
      title: 'Удалить сайт?',
      message: `Сайт «${site.name}» и история его проверок будут удалены.`,
      confirmLabel: 'Удалить сайт',
    });
    if (!ok) return;
    try {
      await api(`/api/sites/${site.id}`, { method: 'DELETE' });
      toast('Сайт удалён', 'success');
      await load(true);
    } catch (err) {
      toast(err.message || 'Не удалось удалить сайт', 'error');
    }
  }

  async function checkSite(site) {
    try {
      const res = await api(`/api/sites/${site.id}/check`, { method: 'POST' });
      if (res.site?.ok === true) toast('Сайт отвечает — проверка обновлена', 'success', 2600);
      else toast(res.site?.error || 'Сайт не ответил', 'error');
      await load(true);
    } catch (err) {
      toast(err.message || 'Не удалось проверить сайт', 'error');
    }
  }

  function buildRow(site) {
    const info = siteStatusInfo(site);
    const exp = siteExpiry(site);
    const msValues = (site.sparkline || []).map((p) => (p.ok ? p.ms : null));
    const stop = (fn) => (event) => { event.stopPropagation(); fn(); };
    const codeTone = site.ok ? 'ok' : site.ok === false ? 'danger' : 'muted';
    return h('tr', {
      class: 'site-row', tabindex: '0',
      on: {
        click: () => openSiteDrawer(site.id),
        keydown: (event) => { if (event.key === 'Enter' && event.target === event.currentTarget) { event.preventDefault(); openSiteDrawer(site.id); } },
      },
    },
    h('td', { class: 'cell-site' },
      h('div', { class: 'site-name-cell' },
        h('strong', null, site.name),
        h('span', null, site.host || site.url),
      ),
    ),
    h('td', null, badge(info.label, info.tone, true)),
    h('td', null,
      site.httpStatus
        ? h('div', { class: 'http-cell' }, h('span', { class: `http-code http-${codeTone}` }, String(site.httpStatus)), h('small', null, site.serverHeader || '—'))
        : h('span', { class: 'muted' }, '—'),
    ),
    h('td', null,
      h('div', { class: 'site-time-cell' },
        h('span', null, fmtMs(site.responseMs)),
        h('div', { class: 'site-spark' }, sparkline(msValues, { tone: site.ok === false ? 'rose' : site.ok === null ? 'slate' : 'teal', height: 25 })),
      ),
    ),
    h('td', { class: 'cell-tcp' }, fmtMs(site.tcpMs)),
    h('td', null, site.tls ? expiryBadge(site.tls, { tls: true }) : h('span', { class: 'muted', title: site.url.startsWith('https:') ? 'Нет данных о сертификате' : 'Сайт работает по HTTP' }, '—')),
    h('td', null, site.domain ? expiryBadge(site.domain) : h('span', { class: 'muted', title: 'IP-адрес или локальное имя — срок домена не проверяется' }, '—')),
    h('td', { class: 'cell-actions' },
      h('div', { class: 'row-actions' },
        iconButton('refresh', 'Проверить сейчас', stop(() => checkSite(site))),
        iconButton('edit', 'Настроить сайт', stop(() => editSite(site))),
        iconButton('trash', 'Удалить сайт', stop(() => removeSite(site)), { tone: 'danger' }),
      ),
    ),
    );
  }

  function renderTable() {
    renderSummary();
    const filtered = filteredSites();
    countLabel.textContent = sites.length
      ? `${filtered.length} из ${sites.length} ${sites.length === 1 ? 'сайта' : 'сайтов'}`
      : 'Пока пусто';
    if (sites.length === 0) {
      tableHost.replaceChildren(emptyState({
        iconName: 'globe', title: 'Добавьте первый сайт',
        text: 'Укажите адрес — Маяк начнёт проверять доступность, SSL-сертификат и срок домена.',
        action: button('Добавить сайт', { variant: 'primary', iconName: 'plus', onClick: addSite }),
      }));
      return;
    }
    const thead = h('thead', {},
      h('tr', {},
        h('th', null, 'Сайт'), h('th', null, 'Состояние'), h('th', null, 'HTTP-ответ'),
        h('th', null, 'Время ответа'), h('th', null, 'TCP-пинг'), h('th', null, 'SSL'),
        h('th', null, 'Домен'), h('th', { class: 'th-actions' }, h('span', { class: 'sr-only' }, 'Действия')),
      ),
    );
    const tbody = h('tbody');
    if (filtered.length === 0) {
      tbody.appendChild(h('tr', {}, h('td', { colspan: '8' },
        emptyState({
          iconName: 'search', title: 'Ничего не нашлось', compact: true,
          text: 'Попробуйте изменить запрос или сбросить фильтр.',
          action: button('Сбросить фильтры', {
            variant: 'ghost', size: 'sm',
            onClick: () => { search = ''; filter = 'all'; searchInput.value = ''; filterSelect.value = 'all'; renderTable(); },
          }),
        }),
      )));
    } else {
      tbody.append(...filtered.map(buildRow));
    }
    tableHost.replaceChildren(h('div', { class: 'table-scroll' },
      h('table', { class: 'data-table sites-table' }, thead, tbody),
    ));
  }

  function openSiteDrawer(siteId) {
    const initial = sites.find((s) => s.id === siteId);
    if (!initial) return;
    const state = {
      site: initial, range: '24h', history: null, loading: true,
      error: '', closed: false, chart: null,
    };
    let offDrawerEvents = null;
    let drawerRefreshTimer = null;
    const body = h('div', { class: 'site-drawer-body' });
    const modal = openModal({
      title: initial.name, subtitle: initial.host || initial.url,
      content: body, drawer: true, size: 'md',
      onClose: () => {
        state.closed = true;
        clearTimeout(drawerRefreshTimer);
        offDrawerEvents?.();
        state.chart?.destroy();
        state.chart = null;
      },
    });
    offDrawerEvents = ctx.subscribe((message) => {
      if (state.closed || message?.type !== 'sites' || message.siteId !== siteId) return;
      clearTimeout(drawerRefreshTimer);
      drawerRefreshTimer = setTimeout(() => { if (!state.closed) loadHistory(); }, 350);
    });

    async function loadHistory() {
      state.loading = true;
      state.error = '';
      renderDrawer();
      try {
        const res = await api(`/api/sites/${siteId}/history?range=${state.range}`);
        if (state.closed) return;
        state.site = res.site;
        state.history = res.history;
      } catch (err) {
        if (!state.closed) state.error = err?.message || 'Не удалось загрузить историю проверок';
      } finally {
        if (!state.closed) {
          state.loading = false;
          renderDrawer();
        }
      }
    }

    async function checkNow(btn) {
      btn.disabled = true;
      const label = btn.querySelector('span');
      if (label) label.textContent = 'Проверяем…';
      try {
        const res = await api(`/api/sites/${siteId}/check`, { method: 'POST' });
        if (state.closed) return;
        state.site = res.site || state.site;
        toast(res.site?.ok ? 'Сайт отвечает' : (res.site?.error || 'Сайт не ответил'), res.site?.ok ? 'success' : 'error', 3200);
        await load(true);
        await loadHistory();
      } catch (err) {
        toast(err.message || 'Не удалось проверить сайт', 'error');
        if (!state.closed) {
          const l = btn.querySelector('span');
          if (l) l.textContent = 'Проверить сейчас';
          btn.disabled = false;
        }
      }
    }

    async function editFromDrawer() {
      const updated = await openSiteForm({ site: state.site });
      if (!updated || state.closed) return;
      await load(true);
      state.site = sites.find((s) => s.id === siteId) || updated;
      await loadHistory();
    }

    async function deleteFromDrawer() {
      const ok = await openConfirm({
        title: 'Удалить сайт?',
        message: `Сайт «${state.site.name}» и история его проверок будут удалены.`,
        confirmLabel: 'Удалить сайт',
      });
      if (!ok) return;
      try {
        await api(`/api/sites/${siteId}`, { method: 'DELETE' });
        toast('Сайт удалён', 'success');
        modal.close();
        await load(true);
      } catch (err) {
        toast(err.message || 'Не удалось удалить сайт', 'error');
      }
    }

    function kvRow(label, value, tone = '') {
      return h('div', { class: 'kv-row' },
        h('span', null, label),
        h('strong', { class: tone ? `text-${tone}` : undefined }, value),
      );
    }

    function renderInfoCards(site) {
      const isHttps = site.url.startsWith('https://');
      const tls = site.tls;
      const domain = site.domain;
      const tlsRows = [];
      if (!isHttps) {
        tlsRows.push(h('p', { class: 'muted detail-note' }, 'Сайт работает по HTTP — SSL-сертификат не используется.'));
      } else if (tls && tls.expiresAt) {
        tlsRows.push(
          kvRow('Действует до', fmtDateTimeFull(tls.expiresAt)),
          kvRow('Выдан', tls.issuer || '—'),
          kvRow('Субъект', tls.subject || '—'),
          kvRow('Проверка цепочки', tls.authorized === false ? (tls.authorizationError || 'ошибка сертификата') : 'успешна', tls.authorized === false ? 'danger' : 'ok'),
        );
        if (tls.error) tlsRows.push(h('div', { class: 'drawer-inline-warning' }, icon('alertTriangle', 14), tls.error));
      } else if (tls?.error) {
        tlsRows.push(h('div', { class: 'drawer-inline-warning' }, icon('alertTriangle', 14), tls.error));
        tlsRows.push(h('p', { class: 'muted detail-note' }, 'Не удалось получить данные сертификата. Проверка повторится при следующем опросе.'));
      } else {
        tlsRows.push(h('p', { class: 'muted detail-note' }, 'Данных о сертификате пока нет.'));
      }
      const domainRows = [];
      if (domain) {
        domainRows.push(
          kvRow('Домен', domain.domain || site.host || '—'),
          domain.expiresAt ? kvRow('Оплачен до', fmtDateFull(domain.expiresAt)) : null,
          domain.checkedAt ? kvRow('Проверено', fmtRelative(domain.checkedAt)) : null,
        );
        if (domain.error) {
          domainRows.push(h('div', { class: 'drawer-inline-warning' }, icon('alertTriangle', 14),
            `${domain.error}${domain.expiresAt ? ' — показана последняя известная дата' : ''}`));
        }
      } else {
        domainRows.push(h('p', { class: 'muted detail-note' }, 'Для IP-адреса или локального имени срок регистрации домена не проверяется.'));
      }
      return h('div', { class: 'drawer-info-grid' },
        h('section', { class: 'drawer-info-card' },
          h('div', { class: 'drawer-info-head' }, h('h3', null, icon('lock', 16), 'SSL-сертификат'), tls ? expiryBadge(tls, { tls: true }) : null),
          h('div', { class: 'drawer-info-rows' }, ...tlsRows.filter(Boolean)),
        ),
        h('section', { class: 'drawer-info-card' },
          h('div', { class: 'drawer-info-head' }, h('h3', null, icon('calendar', 16), 'Домен'), domain ? expiryBadge(domain) : null),
          h('div', { class: 'drawer-info-rows' }, ...domainRows.filter(Boolean)),
        ),
      );
    }

    function renderDrawer() {
      if (state.closed) return;
      state.chart?.destroy();
      state.chart = null;
      modal.setTitle(state.site.name);
      const site = state.site;
      const info = siteStatusInfo(site);
      const history = state.history;
      const rangeTabs = h('div', { class: 'segmented range-tabs range-tabs-sm', role: 'tablist', 'aria-label': 'Период истории' },
        HISTORY_RANGES.map(([key, label]) => h('button', {
          type: 'button', class: `segment-btn range-tab ${key === state.range ? 'is-active' : ''}`,
          on: { click: () => { if (state.range === key) return; state.range = key; loadHistory(); } },
        }, label)),
      );
      const chartArea = h('div', { class: 'drawer-chart-area' });
      const availability = history?.availability;
      const availabilityText = state.loading ? '…' : availability === null || availability === undefined ? '—' : `${fmtNumber(availability, 1)}%`;
      const checkedText = site.lastCheckAt ? `проверено ${fmtRelative(site.lastCheckAt)}` : 'ещё не проверялось';
      const content = h('div', { class: 'site-drawer' },
        h('div', { class: 'drawer-hero' },
          h('div', { class: 'drawer-status-line' },
            badge(info.label, info.tone, true),
            h('span', { class: 'drawer-checked' }, icon('clock', 14), checkedText),
          ),
          h('a', { class: 'drawer-url', href: site.url, target: '_blank', rel: 'noopener noreferrer' }, site.url, icon('external', 14)),
          site.error ? h('div', { class: 'drawer-error' }, icon('alertTriangle', 16), h('span', null, site.error)) : null,
          h('div', { class: 'drawer-actions' },
            button('Проверить сейчас', { variant: 'primary', iconName: 'refresh', onClick: (event) => checkNow(event.currentTarget) }),
            button('Изменить', { variant: 'secondary', iconName: 'edit', onClick: editFromDrawer }),
            iconButton('trash', 'Удалить сайт', deleteFromDrawer, { tone: 'danger' }),
          ),
        ),
        h('div', { class: 'drawer-metrics' },
          h('div', { class: 'drawer-metric' }, h('span', null, 'HTTP-ответ'), h('strong', null, site.httpStatus ? String(site.httpStatus) : '—'), h('small', null, site.serverHeader || 'без заголовка Server')),
          h('div', { class: 'drawer-metric' }, h('span', null, 'Время ответа'), h('strong', null, fmtMs(site.responseMs)), h('small', null, 'до получения заголовков')),
          h('div', { class: 'drawer-metric' }, h('span', null, 'TCP-пинг'), h('strong', null, fmtMs(site.tcpMs)), h('small', null, 'установка соединения')),
          h('div', { class: 'drawer-metric' }, h('span', null, 'Доступность'), h('strong', null, availabilityText), h('small', null, history ? `${history.checks} ${plural(history.checks, 'проверка', 'проверки', 'проверок')} за период` : 'за выбранный период')),
        ),
        h('section', { class: 'drawer-chart-card' },
          h('div', { class: 'drawer-section-head' },
            h('div', {}, h('h3', null, 'Время ответа'), h('p', null, 'Среднее по интервалам, мс · интервалы без успешных проверок пропущены')),
            rangeTabs,
          ),
          state.loading
            ? loader('Загружаем историю проверок…')
            : state.error
              ? h('div', { class: 'drawer-inline-warning' }, icon('alertTriangle', 15), state.error)
              : chartArea,
          history && !state.loading
            ? h('div', { class: 'drawer-chart-foot' },
              h('span', null, `Неуспешных проверок: ${history.failed} из ${history.checks}`),
              history.failed > 0 ? h('span', { class: 'text-danger' }, `Доступность ${fmtNumber(availability, 1)}%`) : h('span', { class: 'text-ok' }, 'Все проверки успешны'),
            )
            : null,
        ),
        renderInfoCards(site),
        h('p', { class: 'drawer-footnote' }, icon('info', 14), 'Интервал проверки:', ` ${intervalLabel(site.intervalSec)}. Срок домена уточняется через RDAP/WHOIS и кэшируется.`),
      );
      body.replaceChildren(content);
      if (!state.loading && !state.error && history) {
        const series = history.series.map((p) => ({ ts: p.ts, avgMs: p.avgMs, maxMs: p.maxMs, okRate: p.okRate }));
        state.chart = mountTimeChart(chartArea, {
          data: series, xKey: 'ts',
          series: [{ key: 'avgMs', label: 'Среднее время ответа', color: chartColors.ink, fillColor: chartColors.accent, fillOpacity: 0.5 }],
          height: 220, yMin: 0,
          yFormat: (v) => fmtNumber(v, v >= 100 ? 0 : 1),
          tooltipFormat: (v) => fmtMs(v),
          emptyText: 'Проверок за этот период ещё нет',
        });
      }
    }

    renderDrawer();
    loadHistory();
  }

  async function load(quiet = true) {
    if (reloading) { reloadAgain = true; return; }
    reloading = true;
    try {
      const result = await api('/api/sites');
      if (destroyed) return;
      sites = result.sites;
      renderTable();
    } catch (err) {
      if (!quiet && !destroyed) toast(err.message || 'Не удалось загрузить сайты', 'error');
    } finally {
      reloading = false;
      if (reloadAgain && !destroyed) { reloadAgain = false; load(true); }
    }
  }

  function scheduleLoad() {
    if (destroyed || loadTimer) return;
    loadTimer = setTimeout(() => { loadTimer = null; load(true); }, 300);
  }

  renderTable();
  root.replaceChildren(page);
  ctx.subscribe((message) => {
    if (!message) return;
    if (message.type === 'sites' || message.type === 'events') scheduleLoad();
  });
  ctx.onCleanup(() => { destroyed = true; clearTimeout(loadTimer); });
  return null;
}
