import { api } from '../api.js';
import {
  button, emptyState, field, h, icon, iconButton, loader, openConfirm, openModal, pageHeader, toast,
} from '../ui.js';
import {
  fmtBytes, fmtDateTime, plural,
} from '../format.js';

function basename(p) {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || String(p || '');
}

function joinPath(base, child) {
  const sep = base.includes('\\') ? '\\' : '/';
  return `${base.replace(/[\\/]+$/, '')}${sep}${child}`;
}

function pathCrumbs(base, target) {
  const sep = base.includes('\\') ? '\\' : '/';
  const baseNorm = base.replace(/[\\/]+$/, '');
  const targetNorm = target.replace(/[\\/]+$/, '');
  let rest = '';
  if (targetNorm.toLowerCase().startsWith(baseNorm.toLowerCase())) rest = targetNorm.slice(baseNorm.length);
  rest = rest.replace(/^[\\/]+/, '');
  const parts = rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
  const rootLabel = basename(base) || base;
  const list = [{ label: rootLabel || base, path: base, current: parts.length === 0 }];
  let acc = baseNorm;
  parts.forEach((part, index) => {
    acc = `${acc}${sep}${part}`;
    list.push({ label: part, path: acc, current: index === parts.length - 1 });
  });
  return list;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightedText(text, query) {
  if (!query) return document.createTextNode(text);
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  const fragment = document.createDocumentFragment();
  let from = 0;
  while (from <= text.length) {
    const index = lower.indexOf(needle, from);
    if (index < 0) break;
    if (index > from) fragment.appendChild(document.createTextNode(text.slice(from, index)));
    fragment.appendChild(h('mark', { class: 'log-mark' }, text.slice(index, index + needle.length)));
    from = index + needle.length;
  }
  if (from < text.length) fragment.appendChild(document.createTextNode(text.slice(from)));
  return fragment;
}

function logLineLevel(text) {
  if (/\b(FATAL|PANIC|CRITICAL|ERROR|ERR)\b|ошибк|исключени|exception|traceback/i.test(text)) return 'error';
  if (/\b(WARN|WARNING)\b|предупрежд/i.test(text)) return 'warn';
  if (/\b(INFO|NOTICE)\b/i.test(text)) return 'info';
  return '';
}

function serverBadge(serverName, online) {
  return h('span', { class: 'log-server-badge' },
    h('span', { class: `status-dot status-dot-${online === false ? 'danger' : online === true ? 'ok' : 'muted'}` }),
    h('span', null, serverName || 'сервер'),
  );
}

function openAddSourceModal(onCreated) {
  return new Promise((resolve) => {
    let settled = false;
    let busy = false;
    const state = {
      servers: [], serverId: null, data: null, selectedFile: null,
      loading: true, error: '', loadingServers: true,
    };

    const nameInput = h('input', {
      class: 'input', type: 'text', maxlength: '80', autocomplete: 'off', placeholder: 'Необязательно — возьмём имя файла или папки',
    });
    const serverSelect = h('select', { class: 'select', 'aria-label': 'Сервер' });
    const pathInput = h('input', {
      class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'Путь к файлу или папке на сервере',
    });
    const pathForm = h('form', { class: 'browser-path-form', on: { submit: (event) => { event.preventDefault(); browse(pathInput.value.trim()); } } },
      pathInput,
      button('Перейти', { variant: 'secondary', size: 'sm', type: 'submit' }),
    );
    const browserArea = h('div', { class: 'browser-area' });
    const errorBox = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const cancelBtn = button('Отмена', { variant: 'ghost', onClick: () => modal.close() });
    const addDirBtn = button('Добавить папку', { variant: 'secondary', iconName: 'folder', onClick: () => createSource('dir') });
    const addFileBtn = button('Добавить файл', { variant: 'primary', iconName: 'file', onClick: () => createSource('file') });
    const footerHint = h('div', { class: 'browser-footer-hint' });

    function finish(value) {
      if (settled) return;
      settled = true;
      resolve(value);
    }
    function showError(message) {
      errorBox.textContent = message || '';
      errorBox.hidden = !message;
    }

    function updateButtons() {
      addDirBtn.disabled = busy || state.loading || !state.serverId || !state.data;
      addFileBtn.disabled = busy || state.loading || !state.serverId || !state.selectedFile;
      cancelBtn.disabled = busy;
      footerHint.textContent = state.loading
        ? 'Читаем содержимое каталога…'
        : state.selectedFile
          ? `Выбран файл: ${basename(state.selectedFile)}`
          : state.data ? 'Можно добавить текущую папку целиком или выбрать файл в списке.' : '';
    }

    function renderServerSelect() {
      serverSelect.replaceChildren(...state.servers.map((server) => h('option', { value: String(server.id) },
        `${server.name}${server.online ? '' : ' · не в сети'}`,
      )));
      serverSelect.disabled = state.servers.length === 0 || busy;
      if (state.serverId) serverSelect.value = String(state.serverId);
    }

    function renderBrowser() {
      updateButtons();
      if (state.loadingServers) {
        browserArea.replaceChildren(loader('Подключаемся к серверам…'));
        return;
      }
      if (state.servers.length === 0) {
        browserArea.replaceChildren(emptyState({
          iconName: 'server', title: 'Сначала добавьте сервер', compact: true,
          text: 'Источники логов привязаны к серверам. Добавьте агент в разделе «Серверы», затем вернитесь сюда.',
        }));
        return;
      }
      if (state.loading) {
        browserArea.replaceChildren(loader('Читаем каталог…'));
        return;
      }
      if (state.error) {
        browserArea.replaceChildren(h('div', { class: 'browser-error' },
          h('div', { class: 'empty-icon' }, icon('folder', 24)),
          h('strong', null, 'Не удалось открыть путь'),
          h('p', null, state.error),
          h('div', { class: 'browser-error-actions' },
            button('Начать с корня', { variant: 'secondary', size: 'sm', iconName: 'refresh', onClick: () => browse('') }),
            h('span', { class: 'muted' }, 'Доступны только каталоги из LOG_ROOTS агента.'),
          ),
        ));
        return;
      }
      if (!state.data) {
        browserArea.replaceChildren(emptyState({ iconName: 'folder', title: 'Нет данных о каталоге', compact: true }));
        return;
      }
      const data = state.data;
      const crumbs = pathCrumbs(data.root || data.path, data.path);
      const crumbRow = h('div', { class: 'browser-breadcrumbs' },
        button('Вверх', {
          variant: 'ghost', size: 'sm', iconName: 'chevronLeft', disabled: !data.parent,
          onClick: () => { if (data.parent) browse(data.parent); },
        }),
        h('div', { class: 'breadcrumb-trail' },
          ...crumbs.map((crumb, index) => [
            index > 0 ? h('span', { class: 'breadcrumb-sep' }, '/') : null,
            h('button', {
              type: 'button', class: `breadcrumb-btn ${crumb.current ? 'is-current' : ''}`,
              title: crumb.path,
              on: { click: () => { if (!crumb.current) browse(crumb.path); } },
            }, crumb.label),
          ]),
        ),
      );
      const list = h('div', { class: 'browser-list', role: 'list' });
      if (data.entries.length === 0) {
        list.appendChild(h('div', { class: 'browser-empty' }, 'В этой папке нет доступных файлов и подпапок.'));
      } else {
        for (const entry of data.entries) {
          const selected = entry.kind === 'file' && entry.path === state.selectedFile;
          list.appendChild(h('button', {
            type: 'button', role: 'listitem',
            class: `browser-entry ${entry.kind === 'dir' ? 'is-dir' : 'is-file'} ${selected ? 'is-selected' : ''}`,
            title: entry.path,
            on: { click: () => { if (entry.kind === 'dir') browse(entry.path); else { state.selectedFile = entry.path; renderBrowser(); } } },
          },
          icon(entry.kind === 'dir' ? 'folder' : 'fileText', 17),
          h('span', { class: 'browser-entry-name' }, entry.name),
          h('span', { class: 'browser-entry-meta' },
            entry.kind === 'dir' ? 'папка' : fmtBytes(entry.size),
            entry.mtimeMs ? ` · ${fmtDateTime(entry.mtimeMs)}` : '',
          ),
          entry.kind === 'dir' ? icon('chevronRight', 15) : selected ? icon('check', 15) : null,
          ));
        }
      }
      browserArea.replaceChildren(crumbRow, list);
    }

    async function browse(pathValue = '') {
      if (!state.serverId) return;
      state.loading = true;
      state.error = '';
      state.selectedFile = null;
      renderBrowser();
      try {
        const query = pathValue ? `?path=${encodeURIComponent(pathValue)}` : '';
        const data = await api(`/api/servers/${state.serverId}/logs/browse${query}`);
        state.data = data;
        state.selectedFile = data.selected || null;
        pathInput.value = data.path || '';
      } catch (err) {
        state.error = err?.message || 'Не удалось прочитать каталог агента';
        state.data = null;
      } finally {
        state.loading = false;
        renderBrowser();
      }
    }

    async function loadServers() {
      state.loadingServers = true;
      renderBrowser();
      try {
        const res = await api('/api/servers');
        state.servers = (res.servers || []).filter((s) => s.enabled !== false);
        const preferred = state.servers.find((s) => s.online) || state.servers[0];
        state.serverId = preferred?.id ?? null;
        renderServerSelect();
      } catch (err) {
        state.servers = [];
        state.error = err?.message || 'Не удалось получить список серверов';
      } finally {
        state.loadingServers = false;
      }
      if (state.serverId) await browse('');
      else renderBrowser();
    }

    async function createSource(kind) {
      if (busy) return;
      showError('');
      const targetPath = kind === 'dir' ? state.data?.path : state.selectedFile;
      if (!targetPath) {
        showError(kind === 'dir' ? 'Не удалось определить путь к папке.' : 'Выберите файл в списке.');
        return;
      }
      busy = true;
      updateButtons();
      try {
        const body = { serverId: Number(state.serverId), path: targetPath };
        const displayName = nameInput.value.trim();
        if (displayName) body.name = displayName;
        const res = await api('/api/log-sources', { method: 'POST', body });
        toast('Источник добавлен', 'success');
        finish(res.source);
        if (typeof onCreated === 'function') onCreated(res.source);
        modal.close();
      } catch (err) {
        showError(err?.message || 'Не удалось добавить источник');
      } finally {
        busy = false;
        updateButtons();
      }
    }

    serverSelect.addEventListener('change', () => {
      state.serverId = Number(serverSelect.value) || null;
      state.data = null;
      state.selectedFile = null;
      browse('');
    });
    pathInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); pathForm.requestSubmit(); } });

    const content = h('div', { class: 'add-source-modal' },
      h('div', { class: 'add-source-top' },
        field('Сервер', serverSelect, 'Логи читает агент этого сервера.'),
        field('Название источника', nameInput, 'Необязательное имя для списка слева.'),
      ),
      h('div', { class: 'browser-toolbar' },
        h('span', { class: 'browser-toolbar-label' }, icon('folderOpen', 15), 'Путь на сервере'),
        pathForm,
      ),
      browserArea,
      errorBox,
      h('div', { class: 'modal-footer browser-footer' },
        h('div', { class: 'browser-footer-copy' },
          h('div', { class: 'browser-footer-hint' }, footerHint.textContent),
          h('div', { class: 'browser-footer-rule' }, 'Доступ ограничен каталогами LOG_ROOTS на агенте.'),
        ),
        h('div', { class: 'browser-footer-actions' }, cancelBtn, addDirBtn, addFileBtn),
      ),
    );
    // footerHint внутри content должен обновляться тем же узлом.
    h;

    const modal = openModal({
      title: 'Новый источник логов',
      subtitle: 'Выберите сервер, затем папку или конкретный файл.',
      content, size: 'lg',
      onClose: () => finish(null),
    });
    // Заменяем копию footerHint на живой узел.
    const oldHint = content.querySelector('.browser-footer-hint');
    if (oldHint) oldHint.replaceWith(footerHint);

    renderBrowser();
    loadServers();
  });
}

export async function renderLogs(ctx) {
  const root = ctx.root;
  let sources = [];
  let selectedId = null;
  let selectedSource = null;
  let currentDir = null;
  let currentFile = null;
  let entries = null;
  let entriesLoading = false;
  let entriesError = '';
  let content = null;
  let contentLoading = false;
  let contentError = '';
  let contentSeq = 0;
  let entriesSeq = 0;
  let autoRefresh = true;
  let followTail = true;
  let search = '';
  let refreshTimer = null;
  let destroyed = false;
  let sourcesTimer = null;
  let historyDelay = null;
  let programmaticScroll = false;
  const monitorBusy = new Set();
  let refs = {};

  root.append(loader('Открываем источники логов…'));
  const initial = await api('/api/log-sources');
  sources = initial.sources;

  const sourcesHost = h('div', { class: 'logs-sources-host' });
  const viewerHost = h('div', { class: 'logs-viewer-host' });
  const page = h('div', { class: 'page logs-page' },
    pageHeader({
      eyebrow: 'Диагностика',
      title: 'Анализ логов',
      subtitle: 'Добавляйте файлы и папки на серверах и смотрите их прямо из панели — без SSH.',
      actions: [
        button('Журнал аномалий', { variant: 'secondary', iconName: 'activity', onClick: () => ctx.navigate('/anomalies') }),
        button('Добавить источник', { variant: 'primary', iconName: 'plus', onClick: addSource }),
      ],
    }),
    h('div', { class: 'logs-layout' }, sourcesHost, viewerHost),
  );

  function selectedSourceById(id) {
    return sources.find((s) => s.id === id) || null;
  }

  async function addSource() {
    const created = await openAddSourceModal();
    if (!created || destroyed) return;
    await reloadSources(true);
    if (!selectedId && !destroyed) renderViewer();
  }

  async function removeSource(source) {
    const ok = await openConfirm({
      title: 'Удалить источник логов?',
      message: `«${source.name}» будет удалён из списка. Сами файлы на сервере не изменятся.`,
      confirmLabel: 'Удалить источник',
    });
    if (!ok) return;
    try {
      await api(`/api/log-sources/${source.id}`, { method: 'DELETE' });
      toast('Источник удалён', 'success');
      const deletingSelected = source.id === selectedId;
      await reloadSources(true);
      if (deletingSelected) {
        selectSource(null, { force: true });
      }
    } catch (err) {
      toast(err.message || 'Не удалось удалить источник', 'error');
    }
  }

  async function toggleMonitor(source) {
    if (monitorBusy.has(source.id)) return;
    monitorBusy.add(source.id);
    const next = !source.monitorEnabled;
    renderSources();
    try {
      const res = await api(`/api/log-sources/${source.id}/monitor`, { method: 'PATCH', body: { enabled: next } });
      const index = sources.findIndex((item) => item.id === source.id);
      if (index >= 0 && res.source) sources[index] = res.source;
      if (selectedSource && selectedSource.id === source.id && res.source) selectedSource = res.source;
      toast(next ? 'Мониторинг аномалий включён' : 'Мониторинг аномалий выключен', 'success');
    } catch (err) {
      toast(err?.message || 'Не удалось изменить мониторинг', 'error');
    } finally {
      monitorBusy.delete(source.id);
      if (!destroyed) renderSources();
    }
  }

  function renderSources() {
    const head = h('div', { class: 'logs-sources-head' },
      h('div', {}, h('h2', null, 'Источники'), h('span', { class: 'logs-sources-count' }, sources.length ? `${sources.length} ${plural(sources.length, 'источник', 'источника', 'источников')}` : 'пока пусто')),
      iconButton('plus', 'Добавить источник', addSource),
    );
    let body;
    if (sources.length === 0) {
      body = h('div', { class: 'logs-sources-empty' },
        icon('fileText', 26),
        h('strong', null, 'Здесь появятся логи'),
        h('p', null, 'Добавьте путь к файлу или папке на сервере.'),
      );
    } else {
      body = h('div', { class: 'logs-sources-list' }, ...sources.map((source) => {
        const monitorOn = !!source.monitorEnabled;
        const busy = monitorBusy.has(source.id);
        return h('div', {
          class: `log-source ${source.id === selectedId ? 'is-selected' : ''}`,
        },
        h('div', { class: 'log-source-top' },
          h('button', { type: 'button', class: 'log-source-main', title: source.path, on: { click: () => selectSource(source.id) } },
            h('span', { class: 'log-source-icon' }, icon(source.kind === 'dir' ? 'folder' : 'fileText', 18)),
            h('span', { class: 'log-source-copy' },
              h('strong', null, source.name),
              h('span', { class: 'log-source-meta' },
                h('span', { class: `status-dot status-dot-${source.serverOnline === false ? 'danger' : 'ok'}` }),
                `${source.serverName || 'сервер'} · ${source.kind === 'dir' ? 'папка' : 'файл'}`,
              ),
              h('span', { class: 'log-source-path' }, source.path),
            ),
          ),
          iconButton('trash', 'Удалить источник', (event) => { event.stopPropagation(); removeSource(source); }, { tone: 'danger', className: 'log-source-delete' }),
        ),
        source.kind === 'file'
          ? h('div', { class: 'log-source-monitor' },
            h('button', {
              type: 'button', role: 'switch',
              class: `monitor-switch ${monitorOn ? 'is-on' : ''}`,
              'aria-checked': monitorOn ? 'true' : 'false',
              title: monitorOn ? 'Выключить мониторинг аномалий' : 'Включить мониторинг аномалий',
              disabled: busy,
              on: { click: () => toggleMonitor(source) },
            },
            h('span', { class: 'monitor-track', 'aria-hidden': 'true' }, h('span', { class: 'monitor-knob' })),
            h('span', { class: 'monitor-label' }, busy ? 'Аномалии…' : 'Аномалии'),
            ),
            h('span', { class: `monitor-state ${monitorOn ? 'is-on' : ''}` }, monitorOn ? 'вкл' : 'выкл'),
          )
          : h('div', { class: 'log-source-monitor is-disabled' }, 'Мониторинг — только для файлов'),
        );
      }));
    }
    sourcesHost.replaceChildren(h('aside', { class: 'logs-sources-card' }, head, body));
  }

  function stopRefreshTimer() {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  function scheduleRefresh(forFile = currentFile) {
    stopRefreshTimer();
    if (!autoRefresh || !forFile || destroyed) return;
    refreshTimer = setTimeout(async () => {
      if (destroyed || !autoRefresh || currentFile !== forFile) return;
      await loadContent({ silent: true, fromTimer: true, forFile });
      if (!destroyed && autoRefresh && currentFile === forFile) scheduleRefresh(forFile);
    }, 3000);
  }

  function selectSource(id, { force = false } = {}) {
    if (!force && id === selectedId) return;
    selectedId = id;
    selectedSource = selectedSourceById(id);
    currentDir = null;
    currentFile = null;
    entries = null;
    entriesError = '';
    content = null;
    contentError = '';
    contentLoading = false;
    entriesLoading = false;
    autoRefresh = true;
    followTail = true;
    search = '';
    entriesSeq += 1;
    contentSeq += 1;
    stopRefreshTimer();
    renderSources();
    if (!selectedSource) { renderViewer(); return; }
    if (selectedSource.kind === 'dir') {
      currentDir = selectedSource.path;
      renderViewer();
      loadEntries(currentDir);
    } else {
      currentFile = selectedSource.path;
      renderViewer();
      loadContent();
    }
  }

  async function loadEntries(dir) {
    if (!selectedSource || selectedSource.kind !== 'dir') return;
    const seq = ++entriesSeq;
    entriesLoading = true;
    entriesError = '';
    entries = null;
    renderViewer();
    try {
      const data = await api(`/api/log-sources/${selectedSource.id}/entries?dir=${encodeURIComponent(dir)}`);
      if (seq !== entriesSeq || destroyed) return;
      currentDir = data.path;
      entries = data;
    } catch (err) {
      if (seq !== entriesSeq || destroyed) return;
      entriesError = err?.message || 'Не удалось прочитать каталог';
    } finally {
      if (seq === entriesSeq && !destroyed) {
        entriesLoading = false;
        renderViewer();
      }
    }
  }

  async function loadContent({ silent = false, fromTimer = false, forFile = currentFile } = {}) {
    if (!selectedSource || !forFile) return;
    if (contentLoading) return;
    contentLoading = true;
    if (!silent) { content = null; contentError = ''; }
    const seq = ++contentSeq;
    if (!silent) renderViewer();
    else if (refs.meta) refs.meta.classList.add('is-loading');
    try {
      let url = `/api/log-sources/${selectedSource.id}/content?lines=500`;
      if (selectedSource.kind === 'dir') url += `&file=${encodeURIComponent(forFile)}`;
      const data = await api(url);
      if (seq !== contentSeq || destroyed || currentFile !== forFile) return;
      content = data;
      contentError = '';
      contentLoading = false;
      updateFileViewerDynamic({ initial: !silent, fromRefresh: silent });
    } catch (err) {
      if (seq !== contentSeq || destroyed || currentFile !== forFile) return;
      contentLoading = false;
      contentError = err?.message || 'Не удалось прочитать файл';
      if (!silent && !content) renderViewer();
      else if (refs.meta) refs.meta.classList.remove('is-loading');
      if (silent) console.warn(err);
    } finally {
      if (seq === contentSeq && !fromTimer) scheduleRefresh();
    }
  }

  function renderViewer() {
    stopRefreshTimer();
    refs = {};
    if (!selectedSource) {
      const hasSources = sources.length > 0;
      viewerHost.replaceChildren(h('section', { class: 'logs-viewer-card logs-viewer-empty' },
        emptyState({
          iconName: hasSources ? 'fileText' : 'terminal',
          title: hasSources ? 'Выберите лог в списке слева' : 'Начните с источника логов',
          text: hasSources
            ? 'Логи не открываются автоматически — нажмите на нужный файл или папку, чтобы посмотреть содержимое.'
            : 'Укажите путь к лог-файлу или папке на своём сервере. Панель попросит агент прочитать файл и покажет последние строки.',
          action: button('Добавить источник', { variant: 'primary', iconName: 'plus', onClick: addSource }),
        }),
      ));
      return;
    }
    if (selectedSource.kind === 'dir' && !currentFile) {
      renderDirBrowser();
      return;
    }
    renderFileViewer();
  }

  function renderDirBrowser() {
    const source = selectedSource;
    const head = h('div', { class: 'logs-viewer-head' },
      h('div', { class: 'logs-viewer-title' },
        h('span', { class: 'log-file-icon' }, icon('folderOpen', 21)),
        h('div', null,
          h('h2', null, source.name),
          h('div', { class: 'log-subline' }, serverBadge(source.serverName, source.serverOnline), h('span', { class: 'log-path-text', title: source.path }, source.path)),
        ),
      ),
      h('div', { class: 'logs-viewer-actions' }, iconButton('refresh', 'Обновить папку', () => loadEntries(currentDir))),
    );
    const crumbs = pathCrumbs(source.path, currentDir || source.path);
    const crumbBar = h('div', { class: 'logs-crumb-bar' },
      button('Вверх', {
        variant: 'ghost', size: 'sm', iconName: 'chevronLeft', disabled: !entries?.parent,
        onClick: () => { if (entries?.parent) loadEntries(entries.parent); },
      }),
      h('div', { class: 'breadcrumb-trail' }, ...crumbs.map((crumb, index) => [
        index > 0 ? h('span', { class: 'breadcrumb-sep' }, '/') : null,
        h('button', {
          type: 'button', class: `breadcrumb-btn ${crumb.current ? 'is-current' : ''}`,
          on: { click: () => { if (!crumb.current) loadEntries(crumb.path); } },
        }, crumb.label),
      ])),
      h('span', { class: 'logs-crumb-hint' }, 'Нажмите на файл, чтобы открыть его содержимое.'),
    );
    let body;
    if (entriesLoading) {
      body = loader('Читаем содержимое папки…');
    } else if (entriesError) {
      body = h('div', { class: 'page-error page-error-inline' },
        h('div', { class: 'empty-icon' }, icon('folder', 26)),
        h('h2', null, 'Не удалось открыть папку'),
        h('p', null, entriesError),
        button('Повторить', { variant: 'primary', iconName: 'refresh', onClick: () => loadEntries(currentDir) }),
      );
    } else if (!entries) {
      body = loader('Читаем содержимое папки…');
    } else if (entries.entries.length === 0) {
      body = emptyState({ iconName: 'folderOpen', title: 'Папка пуста', compact: true, text: 'В этом каталоге нет доступных файлов или подпапок.' });
    } else {
      body = h('div', { class: 'log-entries' }, ...entries.entries.map((entry) => h('button', {
        type: 'button', class: `log-entry ${entry.kind === 'dir' ? 'is-dir' : 'is-file'}`,
        title: entry.path,
        on: { click: () => { if (entry.kind === 'dir') loadEntries(entry.path); else openFile(entry.path); } },
      },
      h('span', { class: 'log-entry-icon' }, icon(entry.kind === 'dir' ? 'folder' : 'fileText', 19)),
      h('span', { class: 'log-entry-copy' }, h('strong', null, entry.name), h('span', null, entry.kind === 'dir' ? 'папка' : fmtBytes(entry.size))),
      h('span', { class: 'log-entry-meta' }, entry.mtimeMs ? fmtDateTime(entry.mtimeMs) : ''),
      icon(entry.kind === 'dir' ? 'chevronRight' : 'arrowUpRight', 16),
      )));
    }
    viewerHost.replaceChildren(h('section', { class: 'logs-viewer-card' }, head, crumbBar, h('div', { class: 'logs-viewer-body logs-dir-body' }, body)));
  }

  function openFile(path) {
    currentFile = path;
    content = null;
    contentError = '';
    search = '';
    followTail = true;
    contentSeq += 1;
    stopRefreshTimer();
    renderViewer();
    loadContent();
  }

  function backToDirectory() {
    currentFile = null;
    content = null;
    contentError = '';
    search = '';
    contentSeq += 1;
    stopRefreshTimer();
    renderViewer();
    if (currentDir) loadEntries(currentDir);
  }

  function renderFileViewer() {
    const source = selectedSource;
    const file = currentFile;
    const fileName = basename(file) || source.name;
    const inDirectorySource = source.kind === 'dir';
    const searchInput = h('input', {
      class: 'input input-search log-search-input', type: 'search', placeholder: 'Поиск в загруженных строках…',
      autocomplete: 'off', 'aria-label': 'Поиск по логу', value: search,
    });
    searchInput.addEventListener('input', () => {
      search = searchInput.value;
      renderLogLines();
      if (refs.scroll) refs.scroll.scrollTop = 0;
    });
    const autoBtn = h('button', { type: 'button', class: 'chip-toggle', title: 'Автоматически обновлять содержимое' }, icon('refresh', 14), h('span', null, 'Авто'));
    const followBtn = h('button', { type: 'button', class: 'chip-toggle', title: 'Прокручивать к последним строкам' }, icon('arrowDown', 14), h('span', null, 'В конец'));
    autoBtn.addEventListener('click', () => {
      autoRefresh = !autoRefresh;
      autoBtn.classList.toggle('is-on', autoRefresh);
      autoBtn.setAttribute('aria-pressed', autoRefresh ? 'true' : 'false');
      if (refs.autoBtn) refs.autoBtn = autoBtn;
      if (autoRefresh) scheduleRefresh(); else stopRefreshTimer();
    });
    followBtn.addEventListener('click', () => {
      followTail = !followTail;
      followBtn.classList.toggle('is-on', followTail);
      followBtn.setAttribute('aria-pressed', followTail ? 'true' : 'false');
      if (followTail && refs.scroll) scrollToBottom();
    });

    const head = h('div', { class: 'logs-viewer-head' },
      h('div', { class: 'logs-viewer-title' },
        h('span', { class: 'log-file-icon' }, icon('fileText', 21)),
        h('div', { class: 'logs-viewer-title-copy' },
          h('h2', null, fileName),
          h('div', { class: 'log-subline' },
            serverBadge(source.serverName, source.serverOnline),
            h('span', { class: 'log-path-text', title: file }, file),
          ),
        ),
      ),
      h('div', { class: 'logs-viewer-actions' },
        iconButton('refresh', 'Обновить содержимое', () => { loadContent(); }),
      ),
    );
    const crumbBar = inDirectorySource
      ? h('div', { class: 'logs-crumb-bar' },
        button('К файлам', { variant: 'ghost', size: 'sm', iconName: 'chevronLeft', onClick: backToDirectory }),
        h('div', { class: 'breadcrumb-trail' },
          ...pathCrumbs(source.path, currentDir || source.path).map((crumb, index) => [
            index > 0 ? h('span', { class: 'breadcrumb-sep' }, '/') : null,
            h('button', {
              type: 'button', class: 'breadcrumb-btn', on: { click: () => { currentFile = null; currentDir = crumb.path; search = ''; renderViewer(); loadEntries(crumb.path); } },
            }, crumb.label),
          ]),
          h('span', { class: 'breadcrumb-sep' }, '/'),
          h('span', { class: 'breadcrumb-current-file' }, fileName),
        ),
      )
      : null;
    const metaLine = h('div', { class: 'log-meta-line' },
      h('span', { class: 'log-live-meta' }, h('span', { class: 'status-dot status-dot-ok status-dot-pulse' }), 'Автообновление'),
      h('span', { class: 'log-meta', title: 'Сведения о файле' }),
    );
    const scroll = h('div', { class: 'log-scroll', tabindex: '0', role: 'region', 'aria-label': `Содержимое файла ${fileName}` });
    const lines = h('div', { class: 'log-lines' });
    scroll.appendChild(lines);
    scroll.addEventListener('scroll', () => {
      if (programmaticScroll || !refs.scroll) return;
      const atBottom = refs.scroll.scrollHeight - refs.scroll.scrollTop - refs.scroll.clientHeight < 48;
      if (followTail && !atBottom) {
        followTail = false;
        refs.followBtn?.classList.remove('is-on');
        refs.followBtn?.setAttribute('aria-pressed', 'false');
      }
    }, { passive: true });

    const toolbar = h('div', { class: 'log-toolbar' },
      h('label', { class: 'search-box log-search-box' }, icon('search', 15), searchInput),
      h('div', { class: 'log-toolbar-actions' },
        autoBtn, followBtn,
      ),
    );

    refs = { searchInput, autoBtn, followBtn, meta: metaLine.querySelector('.log-meta'), scroll, lines, status: null };
    autoBtn.classList.toggle('is-on', autoRefresh);
    autoBtn.setAttribute('aria-pressed', autoRefresh ? 'true' : 'false');
    followBtn.classList.toggle('is-on', followTail);
    followBtn.setAttribute('aria-pressed', followTail ? 'true' : 'false');

    viewerHost.replaceChildren(h('section', { class: 'logs-viewer-card logs-file-viewer' },
      head, crumbBar, toolbar, metaLine, scroll,
      contentError && content ? h('div', { class: 'log-refresh-error', hidden: true }) : null,
    ));
    updateFileViewerDynamic({ initial: true });
  }

  function scrollToBottom() {
    const el = refs.scroll;
    if (!el) return;
    programmaticScroll = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => { programmaticScroll = false; });
  }

  function renderLogLines() {
    const el = refs.lines;
    if (!el) return;
    const query = search.trim();
    if (!content) {
      el.replaceChildren(loader(contentError ? 'Ошибка чтения файла' : 'Читаем файл…'));
      if (refs.meta) refs.meta.textContent = '';
      return;
    }
    const allLines = content.lines || [];
    const shown = query ? allLines.filter((line) => line.toLowerCase().includes(query.toLowerCase())) : allLines;
    if (shown.length === 0) {
      if (refs.meta) {
        refs.meta.textContent = query
          ? `По запросу «${query}» ничего не найдено среди ${allLines.length} загруженных строк`
          : `Файл пуст · ${fmtBytes(content.size)}`;
      }
      el.replaceChildren(h('div', { class: 'log-empty' }, icon(query ? 'search' : 'fileText', 24),
        h('span', null, query ? 'Попробуйте изменить поисковый запрос' : 'В файле пока нет строк'),
      ));
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const line of shown) {
      const level = logLineLevel(line);
      const row = h('div', { class: `log-line ${level ? `log-line-${level}` : ''}` });
      row.appendChild(highlightedText(line, query));
      fragment.appendChild(row);
    }
    el.replaceChildren(fragment);
    if (refs.meta) {
      const parts = [];
      if (query) parts.push(`Найдено ${shown.length} из ${allLines.length} строк`);
      parts.push(`размер ${fmtBytes(content.size)}`);
      parts.push(`изменён ${fmtDateTime(content.mtimeMs)}`);
      if (content.truncated) parts.push('показаны последние строки файла');
      refs.meta.textContent = parts.join(' · ');
      refs.meta.title = parts.join(' · ');
    }
  }

  function updateFileViewerDynamic({ initial = false, fromRefresh = false } = {}) {
    if (!refs.lines) return;
    const el = refs.scroll;
    const previousTop = el?.scrollTop ?? 0;
    const wasNearBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight < 64 : true;
    if (contentError && !content) {
      refs.lines.replaceChildren(h('div', { class: 'log-empty log-error-empty' },
        icon('alertTriangle', 25), h('strong', null, 'Не удалось прочитать файл'), h('span', null, contentError),
        button('Повторить', { variant: 'secondary', size: 'sm', iconName: 'refresh', onClick: () => loadContent() }),
      ));
      return;
    }
    renderLogLines();
    if (!content) {
      // Показываем загрузчик внутри области прокрутки, если контента ещё нет.
      return;
    }
    if (initial) {
      if (followTail) { requestAnimationFrame(() => scrollToBottom()); }
      else if (el) el.scrollTop = 0;
    } else if (fromRefresh) {
      if (followTail && wasNearBottom) { requestAnimationFrame(() => scrollToBottom()); }
      else if (el) el.scrollTop = previousTop;
    }
    // Сообщаем об ошибке тихого обновления, не стирая уже показанные строки.
    if (contentError && refs.meta) refs.meta.textContent += ' · обновление не удалось';
    refs.meta?.classList.remove('is-loading');
  }

  async function reloadSources(quiet = true) {
    try {
      const res = await api('/api/log-sources');
      if (destroyed) return;
      sources = res.sources;
      if (selectedId) selectedSource = selectedSourceById(selectedId);
      renderSources();
    } catch (err) {
      if (!quiet && !destroyed) toast(err.message || 'Не удалось обновить источники', 'error');
    }
  }

  function scheduleSourcesReload() {
    if (destroyed || sourcesTimer) return;
    sourcesTimer = setTimeout(async () => {
      sourcesTimer = null;
      await reloadSources(true);
      if (selectedId && !selectedSource) {
        selectSource(null, { force: true });
      }
    }, 350);
  }

  renderSources();
  root.replaceChildren(page);
  renderViewer();

  ctx.subscribe((message) => {
    if (!message) return;
    if (message.type === 'logs' || message.type === 'servers') scheduleSourcesReload();
  });
  ctx.onCleanup(() => {
    destroyed = true;
    clearTimeout(refreshTimer);
    clearTimeout(sourcesTimer);
    clearTimeout(historyDelay);
  });
  return null;
}
