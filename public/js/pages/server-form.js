import { api } from '../api.js';
import { button, field, h, icon, iconButton, openModal, toast } from '../ui.js';

/**
 * Модальная форма добавления/редактирования агента.
 * Возвращает Promise с сохранённым сервером или null, если окно закрыли.
 */
export function openServerForm({ server = null, onSaved = null } = {}) {
  return new Promise((resolve) => {
    const editing = Boolean(server);
    const isLocal = editing && server.isLocal;
    const remote = editing && !server.isLocal;
    let settled = false;
    let busy = false;

    const nameInput = h('input', {
      class: 'input', type: 'text', name: 'name', maxlength: '80', autocomplete: 'off',
      placeholder: 'Например, «Боевой сервер»', value: editing ? server.name : '',
    });
    const urlInput = !isLocal ? h('input', {
      class: 'input', type: 'url', name: 'url', autocomplete: 'off', spellcheck: 'false',
      placeholder: 'http://203.0.113.10:8788', value: remote ? (server.agentUrl || '') : '',
    }) : null;
    const tokenInput = !isLocal ? h('input', {
      class: 'input', type: 'password', name: 'token', autocomplete: 'new-password', spellcheck: 'false',
      placeholder: remote ? 'Оставьте пустым, чтобы не менять' : 'Токен из раздела «Настройки»',
    }) : null;
    let tokenVisible = false;
    const tokenToggle = tokenInput ? iconButton('eye', 'Показать токен', () => {
      tokenVisible = !tokenVisible;
      tokenInput.type = tokenVisible ? 'text' : 'password';
      tokenToggle.replaceChildren(icon(tokenVisible ? 'eyeOff' : 'eye', 17));
      tokenToggle.setAttribute('aria-label', tokenVisible ? 'Скрыть токен' : 'Показать токен');
    }, { className: 'input-trailing' }) : null;
    const enabledInput = editing ? h('input', { type: 'checkbox', checked: server.enabled !== false }) : null;
    const errorBox = h('div', { class: 'form-error', role: 'alert', hidden: true });

    function finish(value) {
      if (settled) return;
      settled = true;
      resolve(value);
    }

    const cancelBtn = button('Отмена', { variant: 'ghost', onClick: () => modal.close() });
    const submitBtn = button(editing ? 'Сохранить изменения' : 'Добавить сервер', {
      variant: 'primary', type: 'submit', iconName: editing ? 'check' : 'plus',
    });

    async function submit(event) {
      event.preventDefault();
      if (busy) return;
      errorBox.hidden = true;
      const name = nameInput.value.trim();
      if (!name) {
        errorBox.textContent = 'Укажите название сервера.';
        errorBox.hidden = false;
        nameInput.focus();
        return;
      }
      let payload;
      if (!isLocal) {
        const url = urlInput.value.trim();
        const token = tokenInput.value.trim();
        if (!url) {
          errorBox.textContent = 'Укажите адрес агента, например http://192.168.1.20:8788';
          errorBox.hidden = false;
          urlInput.focus();
          return;
        }
        if (!editing && !token) {
          errorBox.textContent = 'Укажите токен агента. Его можно посмотреть в разделе «Настройки».';
          errorBox.hidden = false;
          tokenInput.focus();
          return;
        }
        payload = { name, url, ...(token ? { token } : {}) };
        if (editing) payload.enabled = enabledInput.checked;
      } else {
        payload = { name, enabled: enabledInput.checked };
      }

      busy = true;
      submitBtn.disabled = true;
      cancelBtn.disabled = true;
      submitBtn.classList.add('is-loading');
      try {
        const result = editing
          ? await api(`/api/servers/${server.id}`, { method: 'PATCH', body: payload })
          : await api('/api/servers', { method: 'POST', body: payload });
        toast(editing ? 'Сервер обновлён' : 'Сервер добавлен — ждём первые метрики', 'success');
        finish(result.server || null);
        if (typeof onSaved === 'function') onSaved(result.server || null);
        modal.close();
      } catch (err) {
        errorBox.textContent = err?.message || 'Не удалось сохранить сервер.';
        errorBox.hidden = false;
      } finally {
        busy = false;
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
        submitBtn.classList.remove('is-loading');
      }
    }

    const commonFields = [
      field('Название', nameInput, 'Так сервер будет отображаться в панели.'),
    ];
    const connectionFields = !isLocal ? [
      field('Адрес агента', urlInput, 'Полный URL, по которому панель видит агент. Для TLS используйте https://.'),
      h('label', { class: 'field' },
        h('span', { class: 'field-label' }, editing ? 'Новый токен' : 'Токен агента'),
        h('div', { class: 'input-with-action' }, tokenInput, tokenToggle),
        h('span', { class: 'field-hint' }, editing ? 'Оставьте поле пустым, если токен не менялся.' : 'Один токен для всех агентов. Хранится в зашифрованном виде.'),
      ),
    ] : [];
    const enabledField = editing ? h('label', { class: 'toggle-row' },
      h('input', { class: 'sr-only', type: 'checkbox', checked: enabledInput.checked, on: { change: (e) => { enabledInput.checked = e.target.checked; } } }),
      h('span', { class: 'toggle-track', 'aria-hidden': 'true' }),
      h('span', { class: 'toggle-copy' }, h('strong', null, 'Мониторинг включён'), h('span', null, 'Выключите, чтобы временно не опрашивать сервер.')),
    ) : null;
    if (enabledField) {
      const checkbox = enabledField.querySelector('input[type="checkbox"]');
      checkbox.checked = enabledInput.checked;
      checkbox.addEventListener('change', () => { enabledInput.checked = checkbox.checked; });
    }

    const form = h('form', { class: 'form-stack', on: { submit }, novalidate: true },
      ...commonFields,
      isLocal ? h('div', { class: 'info-strip' }, icon('info', 17),
        h('span', null, 'Локальный агент запускается вместе с панелью. Адрес и токен управляются автоматически.'),
      ) : null,
      ...connectionFields,
      enabledField,
      errorBox,
      h('div', { class: 'modal-footer' }, cancelBtn, submitBtn),
    );

    const modal = openModal({
      title: editing ? 'Настроить сервер' : 'Новый сервер',
      subtitle: editing ? 'Изменения применяются без перезапуска панели.' : 'Панель проверит соединение с агентом перед добавлением.',
      content: form,
      size: 'md',
      onClose: () => finish(null),
    });
  });
}
