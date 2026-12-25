import { api } from '../api.js';
import {
  button, copyText, h, icon, iconButton, loader, pageHeader, toast,
} from '../ui.js';
import { fmtDuration, fmtNumber } from '../format.js';

function settingsCard({ iconName, title, subtitle = '', className = '' }, ...children) {
  return h('section', { class: `settings-card ${className}`.trim() },
    h('div', { class: 'settings-card-head' },
      h('span', { class: 'settings-card-icon' }, icon(iconName, 19)),
      h('div', {}, h('h2', null, title), subtitle ? h('p', null, subtitle) : null),
    ),
    h('div', { class: 'settings-card-body' }, ...children),
  );
}

function factRow(label, value, hint = '') {
  return h('div', { class: 'settings-fact' },
    h('span', { class: 'settings-fact-label' }, label),
    h('div', { class: 'settings-fact-value' }, value, hint ? h('small', null, hint) : null),
  );
}

export async function renderSettings(ctx) {
  const root = ctx.root;
  root.append(loader('Загружаем настройки…'));
  const [info, serversRes] = await Promise.all([api('/api/system/info'), api('/api/servers')]);
  const servers = serversRes.servers || [];
  let tokenVisible = false;

  const tokenCode = h('code', { class: 'secret-value', title: 'Токен агента' });
  const toggleTokenBtn = iconButton('eye', 'Показать токен', () => {
    tokenVisible = !tokenVisible;
    renderToken();
    toggleTokenBtn.replaceChildren(icon(tokenVisible ? 'eyeOff' : 'eye', 17));
    toggleTokenBtn.title = tokenVisible ? 'Скрыть токен' : 'Показать токен';
    toggleTokenBtn.setAttribute('aria-label', toggleTokenBtn.title);
  });
  function renderToken() {
    const token = info.agentToken || '';
    tokenCode.textContent = tokenVisible ? token : `${token.slice(0, 5)}${'•'.repeat(Math.min(20, Math.max(10, token.length - 9)))}${token.slice(-4)}`;
  }
  renderToken();

  const repo = info.githubRepo || '';
  const branch = info.githubBranch || 'main';
  const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
  const installCommand = repo
    ? `curl -fsSL https://raw.githubusercontent.com/${repo}/${branch}/deploy/install-agent.sh | sudo bash -s -- --repo ${repo} --branch ${branch} --token ${shellQuote(info.agentToken)}`
    : '';
  const displayedCommand = installCommand.replace(shellQuote(info.agentToken), "'ТОКЕН_ИЗ_ПОЛЯ_НИЖЕ'");
  const installBlock = repo
    ? h('div', {},
      h('p', null, 'Выполните команду в терминале Ubuntu-сервера. Кнопка копирования подставит токен из поля ниже. Установщик сам скачает только агентскую часть, при необходимости поставит Node.js, создаст службу systemd и запустит её.'),
      h('div', { class: 'code-block' },
        h('pre', { class: 'install-command' }, displayedCommand),
        h('div', { class: 'code-block-actions' },
          button('Копировать команду', { variant: 'secondary', size: 'sm', iconName: 'copy', onClick: () => copyText(installCommand, 'Команда установки агента скопирована') }),
        ),
      ),
      h('p', { class: 'command-hint' }, 'По умолчанию агенту разрешено читать ', h('code', null, '/var/log'), '. Другие каталоги добавляются флагом ', h('code', null, "--logs '/var/log:/opt/apps/logs'"), ' или правкой ', h('code', null, '/opt/mayak-agent/.env'), '.'),
    )
    : h('div', {},
      h('div', { class: 'info-strip' }, icon('info', 17),
        h('span', null, 'Готовая команда появится после публикации проекта на GitHub. Укажите репозиторий в ', h('code', null, '.env'), ': ', h('code', null, 'MAYAK_GITHUB_REPO=владелец/репозиторий'), ', и перезапустите панель.'),
      ),
      h('p', null, 'После публикации здесь появится однострочная команда для Ubuntu: она скачает только агент, установит Node.js при необходимости и зарегистрирует службу systemd.'),
    );

  const agentCard = settingsCard({
    iconName: 'terminal', title: 'Установка агента на Ubuntu',
    subtitle: 'Одна команда на сервере — без копирования проекта, ручного .env и настройки systemd.',
    className: 'settings-agent-card',
  },
  h('div', { class: 'setup-steps' },
    h('div', { class: 'setup-step' },
      h('span', { class: 'step-number' }, '1'),
      h('div', {}, h('strong', null, 'Скопируйте команду и выполните её на Ubuntu-сервере'),
        installBlock,
      ),
    ),
    h('div', { class: 'setup-step' },
      h('span', { class: 'step-number' }, '2'),
      h('div', {}, h('strong', null, 'Добавьте сервер в панели'),
        h('p', null, 'В разделе ', h('a', { href: '/servers', class: 'inline-link' }, 'Серверы'), ' нажмите «Добавить сервер», укажите адрес ', h('code', null, `http://IP-сервера:${info.agentPort}`), ' и токен из поля ниже.'),
      ),
    ),
    h('div', { class: 'setup-step' },
      h('span', { class: 'step-number' }, '3'),
      h('div', {}, h('strong', null, 'Откройте порт только для панели'),
        h('p', null, `Агент слушает порт ${info.agentPort}. Разрешите его для IP панели в firewall или используйте VPN/SSH-туннель. Не публикуйте порт всему интернету.`),
      ),
    ),
  ),
  h('div', { class: 'secret-panel' },
    h('div', { class: 'secret-panel-head' },
      h('div', { class: 'secret-title' }, icon('lock', 16), h('strong', null, 'Токен агента')),
      h('span', { class: 'secret-caption' }, 'Один общий секрет для всех агентов этой панели'),
    ),
    h('div', { class: 'secret-field' }, tokenCode, h('div', { class: 'secret-field-actions' },
      toggleTokenBtn,
      iconButton('copy', 'Скопировать токен', () => copyText(info.agentToken, 'Токен агента скопирован')),
    )),
    h('div', { class: 'secret-warning' }, icon('shield', 15),
      h('span', null, 'Никому не пересылайте токен. В базе панели токены удалённых агентов хранятся в зашифрованном виде. Для подключения по интернету используйте HTTPS или приватную сеть.'),
    ),
  ),
  );

  const paramsCard = settingsCard({
    iconName: 'settings', title: 'Параметры наблюдения',
    subtitle: 'Значения задаются в .env и применяются после перезапуска.',
  },
  h('div', { class: 'settings-facts' },
    factRow('Опрос железа', `каждые ${fmtNumber(info.metricsIntervalMs / 1000, 1)} с`, 'CPU, RAM, диски и сеть через локального или удалённого агента'),
    factRow('История метрик', `${info.retentionDays} дн.`, 'более старые точки автоматически удаляются'),
    factRow('Проверка сайтов', `планировщик каждые ${fmtNumber(info.siteTickMs / 1000, 1)} с`, 'каждый сайт проверяется по своему интервалу'),
    factRow('Тайм-аут проверки сайта', `${fmtNumber(info.siteTimeoutMs / 1000, 1)} с`, 'HTTP-запрос и TCP-подключение идут параллельно, SSL и домен проверяются отдельно'),
    factRow('SSL и домен', 'SSL — при каждой проверке; домен — RDAP/WHOIS с кэшем', `срок домена запрашивается не чаще, чем раз в ${info.domainCacheHours} ч`),
  ),
  );

  const securityCard = settingsCard({
    iconName: 'shield', title: 'Доступ и хранение',
    subtitle: 'Коротко о том, где лежат данные и как устроена защита.',
  },
  h('ul', { class: 'security-list' },
    h('li', {}, icon('checkCircle', 16), h('span', null, 'Вход — по логину и паролю из .env; сессия живёт в HttpOnly cookie и не доступна JavaScript.')),
    h('li', {}, icon('checkCircle', 16), h('span', null, 'SQLite-база и секреты лежат в каталоге ', h('code', null, 'data/'), '. Он не должен попадать в резервные копии общего доступа.')),
    h('li', {}, icon('checkCircle', 16), h('span', null, 'Токены удалённых агентов шифруются ключом APP_SECRET. Если изменить APP_SECRET, токены придётся ввести заново.')),
    h('li', {}, icon('checkCircle', 16), h('span', null, 'Агент читает только каталоги из LOG_ROOTS. Пути с выходом за их пределы отклоняются, включая символические ссылки.')),
    h('li', {}, icon('checkCircle', 16), h('span', null, 'При размещении в интернете поставьте панель за reverse proxy с HTTPS и не открывайте порт агента всем желающим.')),
  ),
  );

  const systemCard = settingsCard({
    iconName: 'server', title: 'Эта установка',
    subtitle: 'Полезно при переносе панели на сервер.',
  },
  h('div', { class: 'settings-facts' },
    factRow('Версия Маяка', `v${info.version}`),
    factRow('Режим запуска', info.mode === 'all' ? 'all — панель и локальный агент' : info.mode),
    factRow('Хост панели', info.hostname),
    factRow('Node.js', info.node),
    factRow('GitHub-репозиторий', info.githubRepo || 'не настроен'),
    factRow('Порт локального агента', String(info.agentPort)),
    factRow('Подключено серверов', String(servers.length)),
  ),
  );

  const rootsCard = settingsCard({
    iconName: 'folderOpen', title: 'Разрешённые каталоги логов',
    subtitle: 'Именно эти пути локальный агент готов показывать в «Анализе логов».',
  },
  info.logRoots?.length
    ? h('div', { class: 'root-list' }, ...info.logRoots.map((root) => h('code', { class: 'root-chip' }, icon('folder', 14), root)))
    : h('p', { class: 'muted' }, 'В этом режиме локальный агент не запущен, поэтому список пуст. Он определяется переменной LOG_ROOTS на каждом агенте.'),
  h('p', { class: 'settings-note' }, icon('info', 15),
    'В режиме all без LOG_ROOTS локальному агенту разрешён весь диск, на котором лежит проект. Для боевого сервера задайте конкретные каталоги в .env.'),
  );

  const page = h('div', { class: 'page settings-page' },
    pageHeader({
      eyebrow: 'Панель',
      title: 'Настройки',
      subtitle: 'Подключение агентов, параметры хранения и всё, что пригодится при переносе на сервер.',
    }),
    h('div', { class: 'settings-grid' },
      h('div', { class: 'settings-main' }, agentCard, rootsCard),
      h('div', { class: 'settings-side' }, paramsCard, securityCard, systemCard),
    ),
  );
  root.replaceChildren(page);
  return null;
}
