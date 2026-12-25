import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
import { createRuntime } from '../server/start.js';
import {
  apiCall, freePort, login, makeTempDir, quietLogger, waitFor,
} from './helpers.js';

const PASSWORD = 'test-password-123';
const TOKEN = 'test-agent-token-123456';

test('Маяк: вход, метрики, сайты, логи и удалённый агент', { timeout: 90_000 }, async () => {
  const baseDir = makeTempDir('mayak-integration-');
  const dataDir = path.join(baseDir, 'data');
  const logDir = path.join(baseDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(path.join(logDir, 'nested'), { recursive: true });
  const logFile = path.join(logDir, 'app.log');
  fs.writeFileSync(logFile, 'INFO start\nWARN slow request\nERROR boom\n', 'utf8');
  const archivedLog = path.join(logDir, 'app.log.1.gz');
  fs.writeFileSync(archivedLog, 'not a real archive', 'utf8');
  const innerFile = path.join(logDir, 'nested', 'inner.log');
  fs.writeFileSync(innerFile, 'INFO inner line\n', 'utf8');
  const outsideFile = path.join(baseDir, 'secret.txt');
  fs.writeFileSync(outsideFile, 'DO NOT READ\n', 'utf8');

  const panelPort = await freePort();
  const agentPort = await freePort();
  const config = loadConfig({
    mode: 'all',
    env: {
      NODE_ENV: 'test', PANEL_HOST: '127.0.0.1', AGENT_HOST: '127.0.0.1',
      PANEL_PORT: String(panelPort), AGENT_PORT: String(agentPort),
      DATA_DIR: dataDir, LOG_ROOTS: logDir,
      ADMIN_USER: 'admin', ADMIN_PASSWORD: PASSWORD,
      APP_SECRET: 'integration-test-app-secret-0123456789', AGENT_TOKEN: TOKEN,
      METRICS_INTERVAL_MS: '2000', SITE_TIMEOUT_MS: '3000', SITE_TICK_MS: '1000', DOMAIN_TIMEOUT_MS: '1000',
      LOG_ANOMALY_INTERVAL_MS: '60000',
      MAYAK_GITHUB_REPO: 'acme/mayak-test', MAYAK_GITHUB_BRANCH: 'main',
    },
  });
  const runtime = await createRuntime({ mode: 'all', config, logger: quietLogger() });
  const base = runtime.panelUrl;

  let targetCode = 200;
  const target = http.createServer((req, res) => {
    res.writeHead(targetCode, { 'content-type': 'text/plain', server: 'MayakTest/1.0' });
    res.end('ok');
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetUrl = `http://127.0.0.1:${target.address().port}/`;

  try {
    // --- публичные и защищённые маршруты ---
    const anonymous = await apiCall(base, null, '/api/servers');
    assert.equal(anonymous.status, 401);
    const health = await apiCall(base, null, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const agentNoAuth = await fetch(`${runtime.agentUrl}/v1/info`);
    assert.equal(agentNoAuth.status, 401);
    const agentInfo = await fetch(`${runtime.agentUrl}/v1/info`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(agentInfo.status, 200);
    assert.equal((await agentInfo.json()).ok, true);

    const wrongLogin = await login(base, 'admin', 'wrong-password');
    assert.equal(wrongLogin.ok, false);
    assert.equal(wrongLogin.status, 401);
    const goodLogin = await login(base, 'admin', PASSWORD);
    assert.equal(goodLogin.ok, true);
    const cookie = goodLogin.cookie;
    assert.ok(cookie.includes('mayak_session='));

    const me = await apiCall(base, cookie, '/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.data.user.username, 'admin');

    const systemInfo = await apiCall(base, cookie, '/api/system/info');
    assert.equal(systemInfo.status, 200);
    assert.equal(systemInfo.data.githubRepo, 'acme/mayak-test');
    assert.equal(systemInfo.data.githubBranch, 'main');

    // --- локальный агент и графики ---
    const localServer = await waitFor(async () => {
      const res = await apiCall(base, cookie, '/api/servers');
      const local = res.data?.servers?.find((s) => s.isLocal);
      return local && local.online && local.latest ? local : null;
    }, { timeout: 15_000, message: 'Локальный сервер не начал отдавать метрики' });
    const localId = localServer.id;
    assert.equal(localServer.name, 'Этот сервер');
    assert.ok(localServer.latest.memory.total > 0);
    assert.ok(localServer.latest.memory.usagePct >= 0 && localServer.latest.memory.usagePct <= 100);
    assert.ok(Number.isFinite(localServer.latest.cpu.usage));
    assert.ok(Array.isArray(localServer.latest.disks));
    assert.ok(localServer.latest.network && Number.isFinite(localServer.latest.network.rxBps));
    assert.ok(localServer.latest.system.hostname);

    const detail = await apiCall(base, cookie, `/api/servers/${localId}?range=1h`);
    assert.equal(detail.status, 200);
    assert.ok(detail.data.series.length > 0);
    assert.ok(detail.data.summary.cpuAvg !== null);
    assert.equal(detail.data.server.id, localId);

    // --- добавление сайта и полный цикл проверки ---
    const createdSite = await apiCall(base, cookie, '/api/sites', {
      method: 'POST', body: { name: 'Локальный тест', url: targetUrl, intervalSec: 60 },
    });
    assert.equal(createdSite.status, 200);
    const siteId = createdSite.data.site.id;

    const healthySite = await waitFor(async () => {
      const res = await apiCall(base, cookie, '/api/sites');
      const site = res.data?.sites?.find((s) => s.id === siteId);
      return site && site.ok === true ? site : null;
    }, { timeout: 10_000, message: 'Проверка сайта не завершилась' });
    assert.equal(healthySite.httpStatus, 200);
    assert.equal(healthySite.serverHeader, 'MayakTest/1.0');
    assert.ok(healthySite.responseMs > 0);
    assert.ok(healthySite.tcpMs > 0);
    assert.equal(healthySite.error, null);
    assert.equal(healthySite.domain, null);
    assert.equal(healthySite.tls, null);

    const history = await apiCall(base, cookie, `/api/sites/${siteId}/history?range=24h`);
    assert.equal(history.status, 200);
    assert.equal(history.data.history.availability, 100);
    assert.ok(history.data.history.checks >= 1);

    targetCode = 500;
    const failed = await apiCall(base, cookie, `/api/sites/${siteId}/check`, { method: 'POST' });
    assert.equal(failed.status, 200);
    assert.equal(failed.data.site.ok, false);
    assert.equal(failed.data.site.httpStatus, 500);
    assert.equal(failed.data.site.error, 'HTTP 500');

    let events = await apiCall(base, cookie, '/api/events?limit=20');
    assert.ok(events.data.events.some((e) => e.kind === 'site_down' && e.siteId === siteId));

    targetCode = 200;
    const recovered = await apiCall(base, cookie, `/api/sites/${siteId}/check`, { method: 'POST' });
    assert.equal(recovered.data.site.ok, true);
    events = await apiCall(base, cookie, '/api/events?limit=20');
    assert.ok(events.data.events.some((e) => e.kind === 'site_up' && e.siteId === siteId));

    const badSite = await apiCall(base, cookie, '/api/sites', { method: 'POST', body: { url: 'ftp://example.com' } });
    assert.equal(badSite.status, 400);
    const renamedSite = await apiCall(base, cookie, `/api/sites/${siteId}`, { method: 'PATCH', body: { name: 'Новое имя' } });
    assert.equal(renamedSite.status, 200);
    assert.equal(renamedSite.data.site.name, 'Новое имя');

    const csrf = await apiCall(base, cookie, '/api/sites', {
      method: 'POST', body: { url: targetUrl }, headers: { origin: 'http://evil.example' },
    });
    assert.equal(csrf.status, 403);

    // --- источники логов через агент ---
    const browseRoot = await apiCall(base, cookie, `/api/servers/${localId}/logs/browse`);
    assert.equal(browseRoot.status, 200);
    assert.equal(path.resolve(browseRoot.data.path), fs.realpathSync.native(logDir));
    assert.ok(browseRoot.data.entries.some((e) => e.name === 'app.log'));
    assert.ok(browseRoot.data.entries.some((e) => e.kind === 'dir' && e.name === 'nested'));
    assert.equal(browseRoot.data.entries.some((e) => e.name === 'app.log.1.gz'), false);
    const archiveBrowse = await apiCall(base, cookie, `/api/servers/${localId}/logs/browse?path=${encodeURIComponent(archivedLog)}`);
    assert.equal(archiveBrowse.status, 400);

    const fileSourceRes = await apiCall(base, cookie, '/api/log-sources', {
      method: 'POST', body: { serverId: localId, path: logFile },
    });
    assert.equal(fileSourceRes.status, 200);
    const fileSource = fileSourceRes.data.source;
    assert.equal(fileSource.kind, 'file');
    assert.equal(fileSource.monitorEnabled, false);
    assert.equal(path.resolve(fileSource.path), fs.realpathSync.native(logFile));

    const fileContent = await apiCall(base, cookie, `/api/log-sources/${fileSource.id}/content?lines=50`);
    assert.equal(fileContent.status, 200);
    assert.deepEqual(fileContent.data.lines, ['INFO start', 'WARN slow request', 'ERROR boom']);
    assert.equal(fileContent.data.truncated, false);
    const archiveSource = await apiCall(base, cookie, '/api/log-sources', {
      method: 'POST', body: { serverId: localId, path: archivedLog },
    });
    assert.equal(archiveSource.status, 400);

    // --- мониторинг аномалий по переключателю источника ---
    const accessLog = path.join(logDir, 'access.log');
    const accessDate = new Date(Date.now() - 60_000);
    const accessMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const accessStamp = `${String(accessDate.getUTCDate()).padStart(2, '0')}/${accessMonths[accessDate.getUTCMonth()]}/${accessDate.getUTCFullYear()}`
      + `:${String(accessDate.getUTCHours()).padStart(2, '0')}:${String(accessDate.getUTCMinutes()).padStart(2, '0')}:${String(accessDate.getUTCSeconds()).padStart(2, '0')} +0000`;
    fs.writeFileSync(accessLog, Array.from({ length: 15 }, (_, i) =>
      `203.0.113.77 - - [${accessStamp}] "GET /missing/page-${String.fromCharCode(97 + i)} HTTP/1.1" 404 153 "-" "Mozilla/5.0"`).join('\n') + '\n', 'utf8');
    const accessSourceRes = await apiCall(base, cookie, '/api/log-sources', {
      method: 'POST', body: { serverId: localId, path: accessLog, name: 'Access test' },
    });
    assert.equal(accessSourceRes.status, 200);
    const accessSource = accessSourceRes.data.source;
    assert.equal(accessSource.monitorEnabled, false);

    const accessEnabled = await apiCall(base, cookie, `/api/log-sources/${accessSource.id}/monitor`, {
      method: 'PATCH', body: { enabled: true },
    });
    assert.equal(accessEnabled.status, 200);
    assert.equal(accessEnabled.data.source.monitorEnabled, true);
    await runtime.logScanner.scanNow();
    const anomaliesRes = await apiCall(base, cookie, `/api/anomalies?range=24h&sourceId=${accessSource.id}&kind=not_found_scan`);
    assert.equal(anomaliesRes.status, 200);
    const notFoundAnomaly = anomaliesRes.data.anomalies.find((a) => a.kind === 'not_found_scan');
    assert.ok(notFoundAnomaly);
    assert.equal(notFoundAnomaly.ip, '203.0.113.77');
    assert.equal(notFoundAnomaly.count, 15);
    assert.equal(notFoundAnomaly.sourceName, 'Access test');
    assert.equal(notFoundAnomaly.details.notFound, 15);
    assert.ok(anomaliesRes.data.summary.monitoredSources >= 1);
    assert.equal(anomaliesRes.data.topIps[0].ip, '203.0.113.77');
    assert.equal(anomaliesRes.data.topIps[0].requests, 15);
    const repeatedScan = await apiCall(base, cookie, `/api/anomalies?range=24h&sourceId=${accessSource.id}&kind=not_found_scan`);
    await runtime.logScanner.scanNow();
    const repeatedAfterScan = await apiCall(base, cookie, `/api/anomalies?range=24h&sourceId=${accessSource.id}&kind=not_found_scan`);
    assert.equal(repeatedAfterScan.data.anomalies.length, repeatedScan.data.anomalies.length);
    assert.equal(repeatedAfterScan.data.topIps[0].requests, 15);

    const onlyCritical = await apiCall(base, cookie, '/api/anomalies?range=24h&severity=critical');
    assert.equal(onlyCritical.status, 200);
    assert.ok(onlyCritical.data.anomalies.every((a) => a.severity === 'critical'));
    const badSeverity = await apiCall(base, cookie, '/api/anomalies?severity=unknown');
    assert.equal(badSeverity.status, 400);

    const accessDisabled = await apiCall(base, cookie, `/api/log-sources/${accessSource.id}/monitor`, {
      method: 'PATCH', body: { enabled: false },
    });
    assert.equal(accessDisabled.status, 200);
    assert.equal(accessDisabled.data.source.monitorEnabled, false);
    const skippedScan = await runtime.logScanner.scanSourceById(accessSource.id);
    assert.equal(skippedScan.findings, 0);

    const dirSourceRes = await apiCall(base, cookie, '/api/log-sources', {
      method: 'POST', body: { serverId: localId, path: logDir, name: 'Папка логов' },
    });
    assert.equal(dirSourceRes.status, 200);
    const dirSource = dirSourceRes.data.source;
    assert.equal(dirSource.kind, 'dir');
    const dirMonitor = await apiCall(base, cookie, `/api/log-sources/${dirSource.id}/monitor`, {
      method: 'PATCH', body: { enabled: true },
    });
    assert.equal(dirMonitor.status, 400);

    const entries = await apiCall(base, cookie, `/api/log-sources/${dirSource.id}/entries`);
    assert.equal(entries.status, 200);
    assert.ok(entries.data.entries.some((e) => e.name === 'app.log'));
    const nestedEntry = entries.data.entries.find((e) => e.name === 'nested');
    const nestedEntries = await apiCall(base, cookie, `/api/log-sources/${dirSource.id}/entries?dir=${encodeURIComponent(nestedEntry.path)}`);
    const innerEntry = nestedEntries.data.entries.find((e) => e.name === 'inner.log');
    assert.ok(innerEntry);
    const innerContent = await apiCall(base, cookie, `/api/log-sources/${dirSource.id}/content?file=${encodeURIComponent(innerEntry.path)}&lines=50`);
    assert.equal(innerContent.status, 200);
    assert.deepEqual(innerContent.data.lines, ['INFO inner line']);

    const duplicate = await apiCall(base, cookie, '/api/log-sources', { method: 'POST', body: { serverId: localId, path: logFile } });
    assert.equal(duplicate.status, 409);
    const outsideSource = await apiCall(base, cookie, '/api/log-sources', { method: 'POST', body: { serverId: localId, path: outsideFile } });
    assert.equal(outsideSource.status, 403);
    const outsideBrowse = await apiCall(base, cookie, `/api/servers/${localId}/logs/browse?path=${encodeURIComponent(outsideFile)}`);
    assert.equal(outsideBrowse.status, 403);
    const outsideContent = await apiCall(base, cookie, `/api/log-sources/${dirSource.id}/content?file=${encodeURIComponent(outsideFile)}`);
    assert.equal(outsideContent.status, 403);

    const deleteSource = await apiCall(base, cookie, `/api/log-sources/${dirSource.id}`, { method: 'DELETE' });
    assert.equal(deleteSource.status, 200);
    const sourcesAfterDelete = await apiCall(base, cookie, '/api/log-sources');
    assert.equal(sourcesAfterDelete.data.sources.some((s) => s.id === dirSource.id), false);

    // --- добавление второго (удалённого) агента ---
    const addedServer = await apiCall(base, cookie, '/api/servers', {
      method: 'POST', body: { name: 'Второй сервер', url: runtime.agentUrl, token: TOKEN },
    });
    assert.equal(addedServer.status, 200);
    const secondId = addedServer.data.server.id;
    await waitFor(async () => {
      const list = await apiCall(base, cookie, '/api/servers');
      return list.data.servers.find((s) => s.id === secondId && s.online && s.latest);
    }, { timeout: 10_000, message: 'Второй агент не опрошен' });

    const badToken = await apiCall(base, cookie, '/api/servers', { method: 'POST', body: { name: 'Плохой', url: runtime.agentUrl, token: 'nope' } });
    assert.equal(badToken.status, 400);
    const patchedServer = await apiCall(base, cookie, `/api/servers/${secondId}`, { method: 'PATCH', body: { name: 'Второй (новое имя)', enabled: false } });
    assert.equal(patchedServer.status, 200);
    assert.equal(patchedServer.data.server.name, 'Второй (новое имя)');
    assert.equal(patchedServer.data.server.enabled, false);
    const localDelete = await apiCall(base, cookie, `/api/servers/${localId}`, { method: 'DELETE' });
    assert.equal(localDelete.status, 400);
    const deleteServer = await apiCall(base, cookie, `/api/servers/${secondId}`, { method: 'DELETE' });
    assert.equal(deleteServer.status, 200);

    const info = await apiCall(base, cookie, '/api/system/info');
    assert.equal(info.status, 200);
    assert.equal(info.data.agentToken, TOKEN);
    assert.ok(info.data.logRoots.length >= 1);
    assert.equal(info.data.metricsIntervalMs, 2000);

    const html = await fetch(`${base}/logs`);
    assert.equal(html.status, 200);
    const htmlText = await html.text();
    assert.ok(htmlText.includes('Маяк'));
    assert.ok(htmlText.includes('/js/app.js'));

    // --- выход из сессии ---
    const logout = await apiCall(base, cookie, '/api/auth/logout', { method: 'POST' });
    assert.equal(logout.status, 200);
    const afterLogout = await apiCall(base, cookie, '/api/servers');
    assert.equal(afterLogout.status, 401);
  } finally {
    await runtime.stop();
    await new Promise((resolve) => target.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Отдельный агент запускается без пароля администратора и отдаёт метрики', { timeout: 30_000 }, async () => {
  const baseDir = makeTempDir('mayak-agent-');
  const logDir = path.join(baseDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'agent.log'), 'INFO agent ready\n', 'utf8');
  const port = await freePort();
  const config = loadConfig({
    mode: 'agent',
    env: {
      NODE_ENV: 'test', AGENT_HOST: '127.0.0.1', AGENT_PORT: String(port),
      DATA_DIR: path.join(baseDir, 'data'), LOG_ROOTS: logDir, AGENT_TOKEN: TOKEN,
    },
  });
  assert.equal(config.adminPassword, '');
  const runtime = await createRuntime({ mode: 'agent', config, logger: quietLogger() });
  try {
    assert.equal(runtime.mode, 'agent');
    const unauthorized = await fetch(`${runtime.agentUrl}/v1/metrics`);
    assert.equal(unauthorized.status, 401);
    const infoRes = await fetch(`${runtime.agentUrl}/v1/info`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.ok, true);
    assert.equal(info.logRoots.length, 1);
    const metricsRes = await fetch(`${runtime.agentUrl}/v1/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(metricsRes.status, 200);
    const metrics = await metricsRes.json();
    assert.ok(Number.isFinite(metrics.cpu.usage));
    assert.ok(metrics.memory.total > 0);
    assert.ok(Array.isArray(metrics.disks));
    const logRes = await fetch(`${runtime.agentUrl}/v1/logs/read?path=${encodeURIComponent(path.join(logDir, 'agent.log'))}&limit=10`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(logRes.status, 200);
    assert.deepEqual((await logRes.json()).lines, ['INFO agent ready']);
  } finally {
    await runtime.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
