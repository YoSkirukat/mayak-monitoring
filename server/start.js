import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadEnv } from './config.js';
import { createAgent } from './agent.js';
import { createLogAccess } from './logs.js';
import { createMetricsCollector } from './metrics.js';
import { ensureLocalServer, openDatabase, pruneDatabase } from './db.js';
import { createHub } from './hub.js';
import { createMetricsPoller } from './monitoring.js';
import { createSiteMonitor } from './site-monitor.js';
import { createPanel } from './panel.js';
import { createLogAnomalyScanner } from './log-anomalies.js';

function parseArgs(argv) {
  let mode = 'all';
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--mode') { mode = argv[i + 1] || ''; i += 1; continue; }
    if (arg.startsWith('--mode=')) { mode = arg.slice('--mode='.length); continue; }
    throw new Error(`Неизвестный аргумент: ${arg}`);
  }
  if (!['all', 'panel', 'agent'].includes(mode)) {
    throw new Error('Режим должен быть одним из: all, panel, agent');
  }
  return { mode };
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function closeServer(server) {
  if (!server || !server.listening) return;
  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

/**
 * Запускает runtime в одном из режимов. Используется и CLI, и тестами.
 */
export async function createRuntime({ mode = 'all', config = null, logger = console } = {}) {
  if (!['all', 'panel', 'agent'].includes(mode)) throw new Error(`Неизвестный режим: ${mode}`);
  if (!config) {
    loadEnv();
    config = loadConfig({ mode });
  }
  let db = null;
  let hub = null;
  let metricsPoller = null;
  let siteMonitor = null;
  let pruneTimer = null;
  let agentServer = null;
  let panelServer = null;
  let logScanner = null;
  let panelUrl = null;
  let agentUrl = null;

  try {
    if (mode === 'agent') {
      const collector = createMetricsCollector({ config });
      const logAccess = createLogAccess(config);
      const agent = createAgent({ config, collector, logAccess });
      agentServer = http.createServer(agent.handler);
      agentServer.requestTimeout = 30_000;
      agentServer.headersTimeout = 15_000;
      const address = await listen(agentServer, config.agentHost, config.agentPort);
      agentUrl = `http://${config.agentHost}:${address.port}`;
      return {
        mode, config, agentServer, agentUrl, logAccess,
        stop: async () => { await closeServer(agentServer); },
      };
    }

    db = openDatabase(config);
    hub = createHub();
    let logAccess = null;
    if (mode === 'all') {
      const collector = createMetricsCollector({ config });
      logAccess = createLogAccess(config);
      const agent = createAgent({ config, collector, logAccess });
      agentServer = http.createServer(agent.handler);
      agentServer.requestTimeout = 30_000;
      agentServer.headersTimeout = 15_000;
      // В едином режиме панель ходит к локальному агенту по loopback.
      const address = await listen(agentServer, '127.0.0.1', config.agentPort);
      agentUrl = `http://127.0.0.1:${address.port}`;
      ensureLocalServer(db, { config, agentUrl });
    }

    metricsPoller = createMetricsPoller({ db, config, hub, logger });
    siteMonitor = createSiteMonitor({ db, config, hub, logger });
    logScanner = createLogAnomalyScanner({ config, db, hub, logger });
    const panel = createPanel({ config, db, hub, metricsPoller, siteMonitor, logScanner });
    panelServer = http.createServer(panel.handler);
    panelServer.requestTimeout = 60_000;
    panelServer.headersTimeout = 20_000;
    const panelAddress = await listen(panelServer, config.panelHost, config.panelPort);
    const displayHost = config.panelHost === '0.0.0.0' ? '127.0.0.1' : config.panelHost;
    panelUrl = `http://${displayHost}:${panelAddress.port}`;

    metricsPoller.start();
    siteMonitor.start();
    logScanner.start();
    pruneDatabase(db, config);
    pruneTimer = setInterval(() => {
      try { pruneDatabase(db, config); } catch (err) { logger.error('[Маяк] Очистка истории:', err); }
    }, 3600_000);
    pruneTimer.unref?.();

    const stop = async () => {
      clearInterval(pruneTimer);
      pruneTimer = null;
      try { metricsPoller?.stop(); } catch { /* noop */ }
      try { siteMonitor?.stop(); } catch { /* noop */ }
      try { logScanner?.stop(); } catch { /* noop */ }
      try { hub?.stop(); } catch { /* noop */ }
      await Promise.allSettled([closeServer(panelServer), closeServer(agentServer)]);
      try { db?.close(); } catch { /* noop */ }
    };
    return {
      mode, config, db, hub, metricsPoller, siteMonitor,
      panelServer, agentServer, panelUrl, agentUrl, logAccess, logScanner, stop,
    };
  } catch (err) {
    try { hub?.stop(); } catch { /* noop */ }
    try { logScanner?.stop(); } catch { /* noop */ }
    await Promise.allSettled([closeServer(panelServer), closeServer(agentServer)]);
    try { db?.close(); } catch { /* noop */ }
    throw err;
  }
}

function printHelp() {
  process.stdout.write([
    'Маяк — панель мониторинга серверов, сайтов и логов',
    '',
    'Использование: node server/start.js [--mode=all|panel|agent]',
    '  all    панель + локальный агент (по умолчанию, удобно для ПК)',
    '  panel  только панель',
    '  agent  только лёгкий агент для удалённого сервера',
    '',
    'Настройки берутся из .env и переменных окружения. Пример — в .env.example.',
    '',
  ].join('\n'));
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) { printHelp(); return; }
  loadEnv();
  const config = loadConfig({ mode: args.mode });
  const runtime = await createRuntime({ mode: args.mode, config });

  if (args.mode === 'agent') {
    console.log(`Маяк · агент v${config.version} слушает ${config.agentHost}:${config.agentPort}`);
    console.log(`Разрешённые каталоги логов: ${runtime.logAccess?.roots?.()?.join(', ') || config.logRoots.join(', ')}`);
  } else {
    console.log(`Маяк v${config.version} запущен в режиме «${args.mode}»`);
    console.log(`Панель: ${runtime.panelUrl}`);
    if (runtime.agentUrl) console.log(`Локальный агент: ${runtime.agentUrl} (только loopback)`);
    console.log(`Пользователь: ${config.adminUser}`);
    if (config.generatedAdminPassword) {
      console.log(`Пароль администратора создан и сохранён в: ${config.adminPasswordFile}`);
    } else {
      console.log('Пароль администратора взят из ADMIN_PASSWORD.');
    }
    console.log('Для остановки нажмите Ctrl+C.');
  }

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`\nПолучен ${signal}, останавливаю «Маяк»…`);
    try { await runtime.stop(); } catch (err) { console.error(err); }
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

const isMain = (() => {
  try {
    const a = path.resolve(process.argv[1] || '');
    const b = path.resolve(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch { return false; }
})();

if (isMain) {
  main().catch((err) => {
    console.error(`Не удалось запустить «Маяк»: ${err?.message || err}`);
    if (err?.code === 'EADDRINUSE') console.error('Порт уже занят другим процессом. Измените PANEL_PORT или AGENT_PORT в .env.');
    process.exitCode = 1;
  });
}
