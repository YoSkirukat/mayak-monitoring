const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, attrs, ...children) {
  if (attrs === null || attrs === undefined || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) {
    children.unshift(attrs);
    attrs = {};
  }
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class' || key === 'className') {
      el.className = Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value);
    } else if (key === 'style' && typeof value === 'object') {
      Object.assign(el.style, value);
    } else if (key === 'dataset' && typeof value === 'object') {
      Object.assign(el.dataset, value);
    } else if (key === 'on' && typeof value === 'object') {
      for (const [event, fn] of Object.entries(value)) if (typeof fn === 'function') el.addEventListener(event, fn);
    } else if (key === 'html') {
      el.innerHTML = value;
    } else if (key === 'ref' && typeof value === 'function') {
      value(el);
    } else if (['value', 'checked', 'disabled', 'selected', 'hidden', 'open', 'readOnly', 'multiple', 'indeterminate', 'autofocus'].includes(key)) {
      el[key] = value;
    } else if (value === true) {
      el.setAttribute(key, '');
    } else {
      el.setAttribute(key, String(value));
    }
  }
  appendChildren(el, children);
  return el;
}

function appendChildren(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) appendChildren(el, child);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

export function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.setAttribute('class', value);
    else if (key === 'on') { for (const [event, fn] of Object.entries(value)) el.addEventListener(event, fn); }
    else if (key === 'text') el.textContent = value;
    else if (key === 'html') el.innerHTML = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  appendChildren(el, children);
  return el;
}

const ICONS = {
  overview: '<rect x="3" y="3" width="7" height="7" rx="1.7"/><rect x="14" y="3" width="7" height="7" rx="1.7"/><rect x="3" y="14" width="7" height="7" rx="1.7"/><rect x="14" y="14" width="7" height="7" rx="1.7"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.7 2.8 4 6 4 9s-1.3 6.2-4 9c-2.7-2.8-4-6-4-9s1.3-6.2 4-9z"/>',
  fileText: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>',
  settings: '<path d="M4 6h9M18 6h2M4 12h2M10 12h10M4 18h8M17 18h3"/><circle cx="15.5" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="14.5" cy="18" r="2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12.5l4.2 4.2L19 7"/>',
  checkCircle: '<circle cx="12" cy="12" r="9"/><path d="M8 12.2l2.7 2.7L16 9.5"/>',
  trash: '<path d="M4 7h16M9 7V4.5h6V7M6 7l1 13h10l1-13M10 11v5.5M14 11v5.5"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  arrowLeft: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  arrowUpRight: '<path d="M7 17L17 7M8 7h9v9"/>',
  chevronRight: '<path d="M9 5l7 7-7 7"/>',
  chevronLeft: '<path d="M15 5l-7 7 7 7"/>',
  chevronDown: '<path d="M5 9l7 7 7-7"/>',
  chevronUp: '<path d="M5 15l7-7 7 7"/>',
  logout: '<path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M14 8l4 4-4 4M18 12H9"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  alertTriangle: '<path d="M12 3.5L22 20H2z"/><path d="M12 9v5M12 17h.01"/>',
  alertCircle: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V13M12 16.5h.01"/>',
  xCircle: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  wifiOff: '<path d="M3 3l18 18M8.5 14.5a5 5 0 0 1 5.5-1M5 11a10 10 0 0 1 4-2.3M2 8a15 15 0 0 1 4.5-2.7M12 5c4.5 0 8.5 2 10 4M15.5 10.3A10 10 0 0 1 19 11M12 19h.01"/>',
  wifi: '<path d="M2 8.5a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0M8.5 15.5a5.5 5.5 0 0 1 7 0M12 19h.01"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  memory: '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="M7 10v4M11 10v4M15 10v4M19 10v4M5 17v3M9 17v3M13 17v3M17 17v3"/>',
  hardDrive: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 13h18M7 16.5h.01M11 16.5h.01"/>',
  network: '<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M6 16v-2h12v2"/>',
  shield: '<path d="M12 3l8 3v5c0 5-3.4 8.2-8 10-4.6-1.8-8-5-8-10V6z"/><path d="M9 12l2 2 4-4"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18M8 14h.01M12 14h.01M16 14h.01"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3M12 15v2"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  folderOpen: '<path d="M3 8V6a2 2 0 0 1 2-2h5l2 2h6a2 2 0 0 1 2 2v1H6a2 2 0 0 0-1.9 1.4L3 16z"/><path d="M4.5 19h14a2 2 0 0 0 1.9-1.4L22 11H6.5a2 2 0 0 0-1.9 1.4z"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M3 3l18 18M10.6 5.2A11 11 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.4 6.8A17 17 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 4.1-.9M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5h.01"/>',
  play: '<path d="M8 5l11 7-11 7z"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  arrowDown: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  circle: '<circle cx="12" cy="12" r="8"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  activity: '<path d="M3 12h4l2.3-7 4.4 14 2.3-7h5"/>',
};

export function icon(name, size = 18, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'more' ? '2.4' : '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `icon ${className}`.trim());
  svg.innerHTML = ICONS[name] || ICONS.circle;
  return svg;
}

export function iconButton(name, label, onClick, { tone = '', disabled = false, className = '' } = {}) {
  return h('button', {
    type: 'button',
    class: ['icon-btn', tone ? `icon-btn-${tone}` : '', className].filter(Boolean).join(' '),
    title: label,
    'aria-label': label,
    disabled,
    on: { click: onClick },
  }, icon(name, 17));
}

export function button(label, { variant = 'secondary', size = 'md', iconName = null, iconAfter = null, onClick, type = 'button', disabled = false, className = '', title = null } = {}) {
  const content = [];
  if (iconName) content.push(icon(iconName, size === 'sm' ? 15 : 17));
  content.push(h('span', label));
  if (iconAfter) content.push(icon(iconAfter, 15));
  return h('button', {
    type,
    class: ['btn', `btn-${variant}`, size === 'sm' ? 'btn-sm' : '', size === 'lg' ? 'btn-lg' : '', className].filter(Boolean).join(' '),
    disabled,
    title: title || undefined,
    on: onClick ? { click: onClick } : undefined,
  }, ...content);
}

export function emptyState({ iconName = 'info', title, text = '', action = null, compact = false }) {
  return h('div', { class: `empty-state ${compact ? 'empty-state-compact' : ''}` },
    h('div', { class: 'empty-icon' }, icon(iconName, compact ? 22 : 30)),
    h('h3', title),
    text ? h('p', text) : null,
    action || null,
  );
}

export function loader(text = 'Загружаем данные…') {
  return h('div', { class: 'loading-view', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', text));
}

export function toast(message, type = 'info', timeout = 4800) {
  const root = document.getElementById('toasts');
  if (!root) return;
  const node = h('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' },
    icon(type === 'error' ? 'alertCircle' : type === 'success' ? 'checkCircle' : 'info', 18),
    h('span', message),
    h('button', { type: 'button', class: 'toast-close', 'aria-label': 'Закрыть', on: { click: () => remove() } }, icon('close', 14)),
  );
  let timer = null;
  const remove = () => {
    clearTimeout(timer);
    node.classList.add('toast-out');
    setTimeout(() => node.remove(), 180);
  };
  root.appendChild(node);
  requestAnimationFrame(() => node.classList.add('toast-in'));
  timer = setTimeout(remove, timeout);
}

let modalCount = 0;
export function openModal({ title, subtitle = '', content = null, size = 'md', drawer = false, onClose = null, className = '' }) {
  const previousFocus = document.activeElement;
  const backdrop = h('div', { class: `modal-backdrop ${drawer ? 'modal-drawer-backdrop' : ''}` });
  const closeBtn = iconButton('close', 'Закрыть', () => close());
  const body = h('div', { class: 'modal-body' });
  if (content) {
    if (content instanceof Node) body.appendChild(content);
    else if (typeof content === 'string') body.appendChild(h('p', content));
  }
  const dialog = h('section', {
    class: `modal modal-${size} ${drawer ? 'modal-drawer' : ''} ${className}`.trim(),
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title || 'Диалог',
    tabindex: '-1',
  },
  h('header', { class: 'modal-head' },
    h('div', { class: 'modal-heading' }, h('h2', title || ''), subtitle ? h('p', subtitle) : null),
    closeBtn,
  ),
  body,
  );
  backdrop.appendChild(dialog);
  let closed = false;
  function close(reason = 'close') {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeydown, true);
    backdrop.classList.remove('is-open');
    modalCount = Math.max(0, modalCount - 1);
    if (modalCount === 0) document.body.classList.remove('modal-open');
    setTimeout(() => backdrop.remove(), 160);
    if (typeof onClose === 'function') onClose(reason);
    if (previousFocus && typeof previousFocus.focus === 'function') {
      try { previousFocus.focus({ preventScroll: true }); } catch { /* noop */ }
    }
  }
  function onKeydown(event) {
    if (event.key === 'Escape') { event.preventDefault(); close('escape'); return; }
    if (event.key === 'Tab') {
      const focusable = [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled && el.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }
  backdrop.addEventListener('mousedown', (event) => { if (event.target === backdrop) close('backdrop'); });
  document.addEventListener('keydown', onKeydown, true);
  document.getElementById('portal').appendChild(backdrop);
  modalCount += 1;
  document.body.classList.add('modal-open');
  requestAnimationFrame(() => {
    backdrop.classList.add('is-open');
    const auto = dialog.querySelector('[autofocus]') || dialog.querySelector('input:not([type="hidden"]), select, textarea') || closeBtn;
    try { auto?.focus({ preventScroll: true }); } catch { /* noop */ }
  });
  return { close, body, modal: dialog, backdrop, setTitle(newTitle) { const el = dialog.querySelector('.modal-heading h2'); if (el) el.textContent = newTitle; } };
}

export function openConfirm({ title, message, confirmLabel = 'Удалить', cancelLabel = 'Отмена', tone = 'danger' }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const cancelBtn = button(cancelLabel, { variant: 'ghost', onClick: () => modal.close() });
    const okBtn = button(confirmLabel, {
      variant: tone === 'danger' ? 'danger' : 'primary',
      onClick: () => { finish(true); modal.close(); },
    });
    const content = h('div', {},
      message ? h('p', { class: 'confirm-text' }, message) : null,
      h('div', { class: 'modal-footer' }, cancelBtn, okBtn),
    );
    const modal = openModal({ title, content, size: 'sm', onClose: () => finish(false) });
  });
}

export async function copyText(text, message = 'Скопировано') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const area = h('textarea', { style: { position: 'fixed', opacity: '0' } });
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    toast(message, 'success', 2600);
    return true;
  } catch {
    toast('Не удалось скопировать — выделите текст вручную', 'error');
    return false;
  }
}

export function statusDot(tone = 'muted', pulse = false) {
  return h('span', { class: `status-dot status-dot-${tone} ${pulse ? 'status-dot-pulse' : ''}`.trim(), 'aria-hidden': 'true' });
}

export function brandMark(size = 38) {
  return s('svg', {
    viewBox: '0 0 40 40', width: size, height: size, 'aria-hidden': 'true', class: 'brand-logo-svg',
  },
  s('rect', { x: '1', y: '1', width: '38', height: '38', rx: '4', fill: '#f9ca24', stroke: '#1c1b17', 'stroke-width': '1.3' }),
  s('circle', { cx: '20', cy: '27', r: '2.7', fill: '#1c1b17' }),
  s('path', { d: 'M20 27V20', stroke: '#1c1b17', 'stroke-width': '2', 'stroke-linecap': 'round' }),
  s('path', { d: 'M12 18a11 11 0 0 1 16 0', fill: 'none', stroke: '#1c1b17', 'stroke-width': '2.1', 'stroke-linecap': 'round' }),
  s('path', { d: 'M8 13a17 17 0 0 1 24 0', fill: 'none', stroke: '#1c1b17', 'stroke-width': '2.1', 'stroke-linecap': 'round', opacity: '0.6' }),
  );
}

export function badge(label, tone = 'muted', dot = false) {
  return h('span', { class: `badge badge-${tone}` }, dot ? statusDot(tone) : null, label);
}

export function field(label, control, hint = '') {
  return h('label', { class: 'field' },
    h('span', { class: 'field-label' }, label),
    control,
    hint ? h('span', { class: 'field-hint' }, hint) : null,
  );
}

export function pageHeader({ eyebrow = 'Мониторинг', title, subtitle = '', actions = null }) {
  return h('header', { class: 'page-head' },
    h('div', { class: 'page-heading' },
      h('div', { class: 'eyebrow' }, eyebrow),
      h('h1', title),
      subtitle ? h('p', { class: 'page-subtitle' }, subtitle) : null,
    ),
    actions ? h('div', { class: 'page-actions' }, actions) : null,
  );
}

export function panel(title, { subtitle = '', actions = null, className = '', flush = false } = {}, ...children) {
  return h('section', { class: `panel ${className}`.trim() },
    (title || actions) ? h('div', { class: 'panel-head' },
      h('div', { class: 'panel-heading' }, title ? h('h2', title) : null, subtitle ? h('p', subtitle) : null),
      actions ? h('div', { class: 'panel-actions' }, actions) : null,
    ) : null,
    h('div', { class: `panel-body ${flush ? 'panel-body-flush' : ''}`.trim() }, ...children),
  );
}
