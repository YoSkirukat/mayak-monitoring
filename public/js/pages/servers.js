import { api } from '../api.js';
import {
  button, emptyState, h, icon, iconButton, loader, openConfirm, pageHeader, statusDot, toast,
} from '../ui.js';
import { sparkline } from '../charts.js';
import { serverOnlineInfo, serverVersionLabel } from '../components.js';
import { fmtBitrate, fmtDuration, fmtPct, fmtRelative } from '../format.js';
import { openServerForm } from './server-form.js';

function metricTile({ label, value, values, tone }) {
  return h('div', { class: 'server-tile-metric' },
    h('div', { class: 'tile-metric-head' }, h('span', null, label), h('strong', null, value)),
    sparkline(values, { tone, height: 30 }),
  );
}

export async function renderServers(ctx) {
  const root = ctx.root;
  let servers = [];
  let destroyed = false;
  let loadTimer = null;
  let loading = false;
  let loadAgain = false;
  let loadToken = 0;

  root.append(loader('Загружаем серверы…'));
  const initial = await api('/api/servers');
  servers = initial.servers;

  const grid = h('div', { class: 'servers-grid' });
  const page = h('div', { class: 'page servers-page' },
    pageHeader({
      eyebrow: 'Инфраструктура',
      title: 'Серверы',
      subtitle: 'Каждый сервер опрашивается через лёгкий агент. Здесь — его самочувствие прямо сейчас.',
      actions: button('Добавить сервер', { variant: 'primary', iconName: 'plus', onClick: addServer }),
    }),
    grid,
  );

  async function addServer() {
    await openServerForm({ onSaved: () => load(true) });
  }

  async function editServer(server) {
    await openServerForm({ server, onSaved: () => load(true) });
  }

  async function removeServer(server) {
    const ok = await openConfirm({
      title: 'Удалить сервер?',
      message: `Сервер «${server.name}» и вся его история метрик будут удалены. Связанные источники логов тоже исчезнут из панели.`,
      confirmLabel: 'Удалить сервер',
    });
    if (!ok) return;
    try {
      await api(`/api/servers/${server.id}`, { method: 'DELETE' });
      toast('Сервер удалён', 'success');
      await load(true);
    } catch (err) {
      toast(err.message || 'Не удалось удалить сервер', 'error');
    }
  }

  function renderGrid() {
    if (servers.length === 0) {
      grid.replaceChildren(emptyState({
        iconName: 'server', title: 'Добавьте первый сервер',
        text: 'Для этого запустите Маяк на сервере в режиме агента и укажите его адрес и токен.',
        action: button('Добавить сервер', { variant: 'primary', iconName: 'plus', onClick: addServer }),
      }));
      return;
    }
    grid.replaceChildren(...servers.map((server) => {
      const state = serverOnlineInfo(server);
      const latest = server.latest;
      const pointList = server.sparkline || [];
      const diskPct = latest ? Math.max(0, ...(latest.disks || []).map((d) => Number(d.usagePct) || 0)) : 0;
      const netBps = latest ? (latest.network?.rxBps || 0) + (latest.network?.txBps || 0) : 0;
      const actions = h('div', { class: 'server-tile-actions' },
        iconButton('edit', 'Настроить сервер', (event) => { event.preventDefault(); event.stopPropagation(); editServer(server); }),
        !server.isLocal ? iconButton('trash', 'Удалить сервер', (event) => { event.preventDefault(); event.stopPropagation(); removeServer(server); }, { tone: 'danger' }) : null,
      );
      return h('article', { class: `server-tile ${!server.enabled ? 'is-disabled' : ''} ${latest && !server.online ? 'is-stale' : ''}` },
        actions,
        h('a', { class: 'server-tile-main', href: `/servers/${server.id}`, 'aria-label': `Открыть сервер ${server.name}` },
          h('div', { class: 'server-tile-head' },
            h('div', { class: 'server-tile-title' },
              h('span', { class: 'server-avatar' }, icon('server', 21)),
              h('div', null,
                h('div', { class: 'server-name-line' }, h('h2', null, server.name), server.isLocal ? h('span', { class: 'tiny-tag' }, 'локальный') : null),
                h('span', { class: 'server-host' }, serverVersionLabel(server.info || latest?.system)),
              ),
            ),
          ),
          h('div', { class: 'server-tile-status' },
            h('span', { class: 'server-status-inline' }, statusDot(state.tone, state.tone === 'ok'), h('span', { class: `text-${state.tone}` }, state.label)),
            latest ? h('span', { class: 'server-updated' }, `данные ${fmtRelative(latest.receivedAt || server.lastOkAt)}`) : null,
          ),
          latest ? h('div', { class: 'server-tile-metrics' },
            metricTile({ label: 'CPU', value: fmtPct(latest.cpu?.usage, 0), values: pointList.map((p) => p.cpu), tone: 'teal' }),
            metricTile({ label: 'RAM', value: fmtPct(latest.memory?.usagePct, 0), values: pointList.map((p) => p.ramPct), tone: 'blue' }),
            metricTile({ label: 'Диск', value: fmtPct(diskPct, 0), values: pointList.map((p) => p.diskPct), tone: 'amber' }),
            metricTile({ label: 'Сеть', value: fmtBitrate(netBps), values: pointList.map((p) => (p.rxBps || 0) + (p.txBps || 0)), tone: 'violet' }),
          ) : h('div', { class: 'server-tile-empty' }, icon('clock', 19), h('span', null, server.enabled ? 'Ожидаем первый ответ агента…' : 'Мониторинг отключён')),
          h('div', { class: 'server-tile-foot' },
            latest ? h('span', { class: 'server-foot-fact' }, icon('clock', 14), `uptime ${fmtDuration(latest.system?.uptimeSec)}`) : h('span', null, ''),
            latest ? h('span', { class: 'server-foot-fact' }, icon('activity', 14), `${latest.cpu?.cores || '—'} ядер · ${server.lastLatencyMs ? `${Math.round(server.lastLatencyMs)} мс отклик` : '—'}`) : h('span', null, ''),
            h('span', { class: 'link-more' }, 'Подробнее', icon('arrowRight', 14)),
          ),
        ),
        !server.enabled ? h('div', { class: 'server-tile-note' }, icon('info', 15), h('span', null, 'Сервер отключён — опросы не выполняются.')) : null,
        server.enabled && !server.online && server.lastAttemptAt && server.lastError
          ? h('div', { class: 'server-tile-note server-tile-note-danger' }, icon('alertCircle', 15), h('span', null, server.lastError))
          : null,
      );
    }));
  }

  async function load(quiet = false) {
    if (loading) { loadAgain = true; return; }
    loading = true;
    const token = ++loadToken;
    try {
      const result = await api('/api/servers');
      if (destroyed || token !== loadToken) return;
      servers = result.servers;
      renderGrid();
    } catch (err) {
      if (!quiet && !destroyed) toast(err.message || 'Не удалось загрузить серверы', 'error');
    } finally {
      loading = false;
      if (loadAgain && !destroyed) { loadAgain = false; load(true); }
    }
  }

  function scheduleLoad() {
    if (destroyed || loadTimer) return;
    loadTimer = setTimeout(() => { loadTimer = null; load(true); }, 300);
  }

  renderGrid();
  root.replaceChildren(page);
  ctx.subscribe((message) => {
    if (message?.type === 'servers' || message?.type === 'metrics') scheduleLoad();
  });
  ctx.onCleanup(() => { destroyed = true; clearTimeout(loadTimer); });
  return null;
}
