import { api } from '../api.js';
import { h, icon, brandMark, button, field } from '../ui.js';

export async function renderLogin(root, ctx) {
  const userInput = h('input', {
    class: 'input', type: 'text', name: 'username', autocomplete: 'username', placeholder: 'admin', value: 'admin', autofocus: true,
  });
  const passInput = h('input', {
    class: 'input', type: 'password', name: 'password', autocomplete: 'current-password', placeholder: 'Введите пароль', autofocus: true,
  });
  const errorBox = h('div', { class: 'form-error', hidden: true, role: 'alert' });
  let busy = false;
  const submitBtn = button('Войти в панель', { variant: 'primary', size: 'lg', iconAfter: 'arrowRight', type: 'submit', className: 'login-submit' });

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    errorBox.hidden = true;
    const username = userInput.value.trim();
    const password = passInput.value;
    if (!username || !password) {
      errorBox.textContent = 'Введите логин и пароль.';
      errorBox.hidden = false;
      return;
    }
    busy = true;
    submitBtn.disabled = true;
    submitBtn.classList.add('is-loading');
    try {
      const result = await api('/api/auth/login', { method: 'POST', body: { username, password } });
      window.dispatchEvent(new CustomEvent('mayak:logged-in', { detail: result }));
    } catch (err) {
      errorBox.textContent = err?.message || 'Не удалось войти.';
      errorBox.hidden = false;
      passInput.focus();
      passInput.select();
    } finally {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.classList.remove('is-loading');
    }
  }

  root.replaceChildren(h('div', { class: 'login-screen' },
    h('div', { class: 'login-glow login-glow-one' }),
    h('div', { class: 'login-glow login-glow-two' }),
    h('section', { class: 'login-card' },
      h('div', { class: 'login-brand' }, brandMark(54), h('div', {}, h('strong', 'Маяк'), h('span', 'monitoring'))),
      h('div', { class: 'login-heading' },
        h('div', { class: 'eyebrow' }, 'Личная панель'),
        h('h1', 'С возвращением'),
        h('p', 'Серверы, сайты и логи — под наблюдением в одном месте.'),
      ),
      h('form', { class: 'login-form', on: { submit }, novalidate: true },
        field('Логин', userInput),
        field('Пароль', passInput),
        errorBox,
        submitBtn,
      ),
      h('div', { class: 'login-foot' }, icon('shield', 15), 'Соединение защищено сессионной cookie с HttpOnly.'),
    ),
    h('p', { class: 'login-credit' }, 'Маяк · личный мониторинг без лишней сложности'),
  ));
}
