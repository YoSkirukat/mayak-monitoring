import { api, setUnauthorizedHandler } from './api.js';
import { h, icon, iconButton, brandMark, toast, button } from './ui.js';
import { renderLogin } from './pages/login.js';
import { renderOverview } from './pages/overview.js';
import { renderServers } from './pages/servers.js';
import { renderServerDetail } from './pages/server-detail.js';
import { renderSites } from './pages/sites.js';
import { renderLogs } from './pages/logs.js';
import { renderSettings } from './pages/settings.js';

const app = document.getElementById('app');
const state = {
  user: null,
  eventSource: null,
  sseStatus: 'connecting',
  listeners: new Set(),
  shellMounted: false,
  liveBadge: null,
  liveBadgeText: null,
};
let navigationSeq = 0;
let currentCleanup = null;
let outlet = null;
let booted = false;

const NAV_ITEMS = [
  { href: '/', label: 'Обзор', icon: 'overview', mobileLabel: 'Обзор' },
  { href: '/servers', label: 'Серверы', icon: 'server', mobileLabel: 'Серверы' },
  { href: '/sites', label: 'Сайты', icon: 'globe', mobileLabel: 'Сайты' },
  { href: '/logs', label: 'Анализ логов', icon: 'fileText', mobileLabel: 'Логи' },
  { href: '/settings', label: 'Настройки', icon: 'settings', mobileLabel: 'Настройки' },
];

const ROUTES = [
  { regex: /^\/$/, render: (ctx) => renderOverview(ctx) },
  { regex: /^\/servers$/, render: (ctx) => renderServers(ctx) },
  { regex: /^\/servers\/(\d+)$/, render: (ctx, match) => renderServerDetail(ctx, { id: Number(match[1]) }) },
  { regex: /^\/sites$/, render: (ctx) => renderSites(ctx) },
  { regex: /^\/logs$/, render: (ctx) => renderLogs(ctx) },
  { regex: /^\/settings$/, render: (ctx) => renderSettings(ctx) },
];

function navigate(to, { replace = false } = {}) {
  const url = new URL(to, location.origin);
  if (url.origin !== location.origin) { location.href = to; return; }
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (replace) history.replaceState({}, '', next);
  else if (next !== `${location.pathname}${location.search}${location.hash}`) history.pushState({}, '', next);
  handleRoute();
}

function setSseStatus(status) {
  state.sseStatus = status;
  if (!state.liveBadge) return;
  state.liveBadge.classList.remove('is-live', 'is-reconnecting');
  if (status === 'open') {
    state.liveBadge.classList.add('is-live');
    state.liveBadgeText.textContent = 'В эфире';
  } else if (status === 'reconnecting') {
    state.liveBadge.classList.add('is-reconnecting');
    state.liveBadgeText.textContent = 'Переподключение';
  } else {
    state.liveBadgeText.textContent = 'Подключение…';
  }
}

function closeEventSource() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function openEventSource() {
  closeEventSource();
  setSseStatus('connecting');
  const source = new EventSource('/api/events/stream');
  state.eventSource = source;
  source.onopen = () => setSseStatus('open');
  source.onmessage = (event) => {
    let message = null;
    try { message = JSON.parse(event.data); } catch { return; }
    for (const listener of [...state.listeners]) {
      try { listener(message); } catch (err) { console.error('SSE listener', err); }
    }
  };
  source.onerror = () => {
    if (state.eventSource === source) setSseStatus('reconnecting');
  };
}

function buildSidebar() {
  return h('aside', { class: 'sidebar' },
    h('a', { href: '/', class: 'brand', 'aria-label': 'Маяк — на обзор' },
      brandMark(42),
      h('div', { class: 'brand-text' }, h('strong', 'Маяк'), h('span', 'monitoring')),
    ),
    h('div', { class: 'sidebar-label' }, 'Наблюдение'),
    h('nav', { class: 'side-nav', 'aria-label': 'Основная навигация' },
      NAV_ITEMS.map((item) => h('a', { href: item.href, class: 'nav-item', 'data-nav': item.href },
        icon(item.icon, 19), h('span', item.label),
      )),
    ),
    h('div', { class: 'sidebar-spacer' }),
    h('div', { class: 'sidebar-note' },
      h('div', { class: 'sidebar-note-icon' }, icon('lock', 16)),
      h('div', {}, h('strong', 'Только для вас'), h('span', 'Данные панели защищены входом.')),
    ),
    h('div', { class: 'account-card' },
      h('div', { class: 'avatar' }, (state.user?.username || 'A').slice(0, 1).toUpperCase()),
      h('div', { class: 'account-text' }, h('strong', state.user?.username || 'Администратор'), h('span', 'Администратор')),
      iconButton('logout', 'Выйти из панели', async () => {
        try {
          await api('/api/auth/logout', { method: 'POST' });
        } catch { /* даже если сессия уже истекла — выходим локально */ }
        handleLoggedOut();
      }),
    ),
  );
}

function buildBottomNav() {
  return h('nav', { class: 'bottom-nav', 'aria-label': 'Мобильная навигация' },
    NAV_ITEMS.map((item) => h('a', { href: item.href, class: 'bottom-nav-item', 'data-nav': item.href },
      icon(item.icon, 20), h('span', item.mobileLabel),
    )),
  );
}

function mountShell() {
  state.shellMounted = true;
  state.liveBadge = h('div', { class: 'live-badge' }, h('span', { class: 'live-dot' }), h('span', null, 'Подключение…'));
  state.liveBadgeText = state.liveBadge.lastChild;
  outlet = h('div', { id: 'page-outlet', class: 'page-outlet' });
  const topbar = h('header', { class: 'topbar' },
    h('div', { class: 'topbar-mobile-brand' },
      h('a', { href: '/', class: 'brand brand-compact' }, brandMark(34), h('strong', 'Маяк')),
    ),
    h('div', { class: 'topbar-caption' }, h('span', { class: 'topbar-caption-dot' }), 'Личный центр наблюдения'),
    h('div', { class: 'topbar-actions' }, state.liveBadge,
      h('a', { href: '/settings', class: 'topbar-settings', title: 'Настройки', 'aria-label': 'Настройки' }, icon('settings', 19)),
    ),
  );
  const main = h('div', { class: 'app-main' }, topbar, outlet);
  app.replaceChildren(h('div', { class: 'app-shell' }, buildSidebar(), main, buildBottomNav()));
  setSseStatus(state.sseStatus);
  updateActiveNav();
}

function updateActiveNav() {
  const path = location.pathname;
  for (const link of document.querySelectorAll('[data-nav]')) {
    const href = link.getAttribute('data-nav');
    const active = href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`);
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function createContext(params = {}, root = null) {
  let alive = true;
  const cleanups = [];
  const wrappedListeners = new Map();
  return {
    params,
    root,
    user: state.user,
    navigate,
    isAlive: () => alive,
    onCleanup(fn) { if (typeof fn === 'function') cleanups.push(fn); },
    subscribe(fn) {
      const wrapped = (message) => { if (alive) fn(message); };
      state.listeners.add(wrapped);
      wrappedListeners.set(fn, wrapped);
      return () => { state.listeners.delete(wrapped); wrappedListeners.delete(fn); };
    },
    async destroy() {
      if (!alive) return;
      alive = false;
      for (const fn of cleanups.splice(0).reverse()) {
        try { fn(); } catch (err) { console.error('cleanup', err); }
      }
      for (const wrapped of wrappedListeners.values()) state.listeners.delete(wrapped);
      wrappedListeners.clear();
    },
  };
}

async function handleRoute() {
  if (!booted) return;
  const path = location.pathname;
  if (!state.user) {
    if (path !== '/login') { history.replaceState({}, '', '/login'); }
    navigationSeq += 1;
    if (currentCleanup) { try { currentCleanup(); } catch { /* noop */ } currentCleanup = null; }
    app.replaceChildren();
    state.shellMounted = false;
    outlet = null;
    const ctx = createContext();
    try { await renderLogin(app, ctx); } catch (err) { console.error(err); }
    return;
  }
  if (path === '/login') { history.replaceState({}, '', '/'); }
  if (!state.shellMounted) mountShell();
  updateActiveNav();
  const seq = ++navigationSeq;
  if (currentCleanup) { try { currentCleanup(); } catch (err) { console.error(err); } currentCleanup = null; }
  const viewRoot = h('div', { class: 'page-view' });
  outlet.replaceChildren(viewRoot);
  window.scrollTo({ top: 0, behavior: 'instant' });

  const route = ROUTES.find((r) => r.regex.test(location.pathname));
  if (!route) {
    viewRoot.appendChild(h('div', { class: 'not-found' },
      h('div', { class: 'not-found-code' }, '404'),
      h('h1', 'Такой страницы нет'),
      h('p', 'Возможно, ссылка устарела. Вернитесь на обзор.'),
      button('На обзор', { variant: 'primary', iconName: 'overview', onClick: () => navigate('/') }),
    ));
    return;
  }
  const match = route.regex.exec(location.pathname);
  const ctx = createContext({}, viewRoot);
  let cleanup = null;
  try {
    cleanup = await route.render(ctx, match);
  } catch (err) {
    if (seq !== navigationSeq) { try { await ctx.destroy(); cleanup?.(); } catch { /* noop */ } return; }
    console.error(err);
    viewRoot.replaceChildren(h('div', { class: 'page-error' },
      h('div', { class: 'empty-icon' }, icon('alertTriangle', 28)),
      h('h2', 'Не удалось открыть раздел'),
      h('p', err?.message || 'Неизвестная ошибка'),
      button('Повторить', { variant: 'primary', iconName: 'refresh', onClick: () => handleRoute() }),
    ));
  }
  if (seq !== navigationSeq) {
    try { await ctx.destroy(); cleanup?.(); } catch { /* noop */ }
    return;
  }
  currentCleanup = async () => {
    await ctx.destroy();
    if (typeof cleanup === 'function') cleanup();
    else if (cleanup?.destroy) cleanup.destroy();
  };
}

function handleLoggedOut() {
  state.user = null;
  closeEventSource();
  navigationSeq += 1;
  if (currentCleanup) { try { currentCleanup(); } catch { /* noop */ } currentCleanup = null; }
  history.replaceState({}, '', '/login');
  handleRoute();
}

setUnauthorizedHandler(() => {
  if (!state.user) return;
  toast('Сессия истекла. Войдите снова.', 'error');
  handleLoggedOut();
});

document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target.closest?.('a[href]');
  if (!anchor) return;
  if (anchor.target && anchor.target !== '_self') return;
  if (anchor.hasAttribute('download')) return;
  const url = new URL(anchor.href, location.origin);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  event.preventDefault();
  navigate(`${url.pathname}${url.search}${url.hash}`);
});

window.addEventListener('popstate', () => handleRoute());

async function boot() {
  try {
    const me = await api('/api/auth/me');
    state.user = me.user;
  } catch (err) {
    if (err?.status !== 401) {
      app.replaceChildren(h('div', { class: 'boot-screen' },
        h('div', { class: 'boot-mark' }, brandMark(56)),
        h('h1', 'Маяк недоступен'),
        h('p', err?.message || 'Не удалось связаться с сервером панели.'),
        button('Повторить', { variant: 'primary', iconName: 'refresh', onClick: () => location.reload() }),
      ));
      return;
    }
  }
  booted = true;
  if (state.user) {
    if (location.pathname === '/login') history.replaceState({}, '', '/');
    mountShell();
    openEventSource();
  }
  await handleRoute();
}

window.addEventListener('mayak:logged-in', (event) => {
  state.user = event.detail.user;
  booted = true;
  mountShell();
  openEventSource();
  navigate('/', { replace: true });
});

boot();
