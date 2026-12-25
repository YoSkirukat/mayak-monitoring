import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  applySecurityHeaders, createRouter, getClientIp, HttpError, isHttpsRequest,
  parseCookies, readJson, sendJson, sendText, serializeCookie,
} from './http.js';
import { hashToken, makePasswordVerifier, randomToken, encryptSecret, decryptSecret } from './crypto.js';
import {
  AgentCallError, callAgent, decorateServer, getServerDetail, listServers, probeAgent,
} from './monitoring.js';
import {
  getDecoratedSite, getSiteHistory, listSites, normalizeSiteUrl, siteNameFromUrl,
} from './site-monitor.js';
import { listEvents } from './events.js';
import { RANGES } from './ranges.js';
import { isInside } from './logs.js';
import { listAnomalies, listTopIps } from './log-anomalies.js';

const COOKIE_NAME = 'mayak_session';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

function intId(raw, message = 'Некорректный идентификатор') {
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, message);
  return n;
}

function boolField(value, fieldName) {
  if (typeof value !== 'boolean') throw new HttpError(400, `Поле «${fieldName}» должно быть true или false`);
  return value ? 1 : 0;
}

function textField(value, { name, max = 100, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `Укажите поле «${name}»`);
    return null;
  }
  if (typeof value !== 'string') throw new HttpError(400, `Поле «${name}» должно быть строкой`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `Укажите поле «${name}»`);
  if (trimmed.length > max) throw new HttpError(400, `Поле «${name}» длиннее ${max} символов`);
  return trimmed;
}

function logSourceRow(row) {
  return {
    id: row.id,
    name: row.name,
    serverId: row.server_id,
    serverName: row.server_name || null,
    serverOnline: row.server_online === undefined ? null : row.server_online === 1,
    path: row.path,
    kind: row.kind,
    createdAt: row.created_at,
    monitorEnabled: row.monitor_enabled === 1,
  };
}

export function createPanel({ config, db, hub, metricsPoller, siteMonitor, logScanner = null }) {
  const router = createRouter();
  const verifyPassword = makePasswordVerifier(config.adminUser, config.adminPassword);
  const loginFailures = new Map();
  const SESSION_MS = config.sessionDays * 86_400_000;
  const LOGIN_WINDOW_MS = 10 * 60_000;
  const LOGIN_MAX_FAILURES = 8;

  function secureCookie(req) {
    if (config.cookieSecure === 'false') return false;
    if (config.cookieSecure === 'true') return true;
    return isHttpsRequest(req, config.trustProxy);
  }

  function getSession(req) {
    const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
    if (!token) return null;
    const tokenHash = hashToken(token);
    const row = db.prepare('SELECT token_hash, expires_at FROM sessions WHERE token_hash = ?').get(tokenHash);
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    return { tokenHash };
  }

  function requireSession(ctx) {
    const session = getSession(ctx.req);
    if (!session) throw new HttpError(401, 'Требуется вход в панель');
    ctx.session = session;
    return session;
  }

  function serverRow(ctx, rawId) {
    const id = intId(rawId, 'Некорректный идентификатор сервера');
    const row = db.prepare('SELECT * FROM servers WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Сервер не найден');
    return row;
  }

  function siteRow(ctx, rawId) {
    const id = intId(rawId, 'Некорректный идентификатор сайта');
    const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Сайт не найден');
    return row;
  }

  function logSourceRowOrThrow(ctx, rawId) {
    const id = intId(rawId, 'Некорректный идентификатор источника');
    const row = db.prepare('SELECT * FROM log_sources WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Источник логов не найден');
    return row;
  }

  function listLogSources() {
    return db.prepare(`
      SELECT l.*, s.name AS server_name, s.online AS server_online
      FROM log_sources l JOIN servers s ON s.id = l.server_id
      ORDER BY l.id DESC
    `).all().map(logSourceRow);
  }

  async function proxyAgent(serverRowValue, endpoint, options) {
    try {
      return await callAgent(serverRowValue, endpoint, options);
    } catch (err) {
      if (err instanceof AgentCallError) {
        const passStatus = [400, 403, 404].includes(err.status) ? err.status : 502;
        throw new HttpError(passStatus, err.message);
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------ auth
  router.post('/api/auth/login', async (ctx) => {
    const ip = getClientIp(ctx.req, config.trustProxy);
    const now = Date.now();
    const failure = loginFailures.get(ip);
    if (failure && failure.blockedUntil > now) {
      throw new HttpError(429, 'Слишком много попыток входа. Попробуйте снова через несколько минут.');
    }
    const { username, password } = ctx.body || {};
    if (!verifyPassword(username, password)) {
      const entry = failure && now - failure.firstAt < LOGIN_WINDOW_MS ? failure : { count: 0, firstAt: now, blockedUntil: 0 };
      entry.count += 1;
      if (entry.count >= LOGIN_MAX_FAILURES) entry.blockedUntil = now + LOGIN_WINDOW_MS;
      loginFailures.set(ip, entry);
      throw new HttpError(401, 'Неверный логин или пароль');
    }
    loginFailures.delete(ip);
    const token = randomToken(32);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(token), now, now + SESSION_MS);
    ctx.res.setHeader('set-cookie', serializeCookie(COOKIE_NAME, token, {
      maxAgeSec: Math.floor(SESSION_MS / 1000),
      secure: secureCookie(ctx.req),
    }));
    return { ok: true, user: { username: config.adminUser } };
  }, { public: true });

  router.get('/api/health', async () => ({
    ok: true,
    version: config.version,
    time: Date.now(),
  }), { public: true });

  router.get('/api/auth/me', async () => ({ user: { username: config.adminUser } }));

  router.post('/api/auth/logout', async (ctx) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(ctx.session.tokenHash);
    ctx.res.setHeader('set-cookie', serializeCookie(COOKIE_NAME, '', {
      maxAgeSec: 0,
      secure: secureCookie(ctx.req),
    }));
    return { ok: true };
  });

  // ---------------------------------------------------------------- servers
  router.get('/api/servers', async () => ({ servers: listServers(db) }));

  router.get('/api/servers/:id', async (ctx) => {
    const id = intId(ctx.params.id, 'Некорректный идентификатор сервера');
    const range = ctx.url.searchParams.get('range') || '1h';
    if (!RANGES[range]) throw new HttpError(400, 'Неизвестный диапазон графика');
    return getServerDetail(db, id, range, config);
  });

  router.post('/api/servers/test', async (ctx) => {
    const { url, token } = ctx.body || {};
    const checked = await probeAgent(url, token, config);
    return { ok: true, url: checked.url, info: checked.info };
  });

  router.post('/api/servers', async (ctx) => {
    const name = textField(ctx.body?.name, { name: 'Название', max: 80, required: true });
    const { url, token } = ctx.body || {};
    const checked = await probeAgent(url, token, config);
    const encrypted = encryptSecret(String(token).trim(), config.appSecret);
    const result = db.prepare(`
      INSERT INTO servers (name, agent_url, agent_token_enc, is_local, enabled, created_at)
      VALUES (?, ?, ?, 0, 1, ?)
    `).run(name, checked.url, encrypted, Date.now());
    const id = Number(result.lastInsertRowid);
    const row = db.prepare('SELECT * FROM servers WHERE id = ?').get(id);
    hub.broadcast({ type: 'servers', serverId: id });
    setImmediate(() => { metricsPoller.pollOne(row).catch(() => {}); });
    return { server: decorateServer(db, row, { withSparkline: false }) };
  });

  router.patch('/api/servers/:id', async (ctx) => {
    const row = serverRow(ctx, ctx.params.id);
    const body = ctx.body || {};
    let name = row.name;
    let enabled = row.enabled;
    if (body.name !== undefined) name = textField(body.name, { name: 'Название', max: 80, required: true });
    if (body.enabled !== undefined) enabled = boolField(body.enabled, 'enabled');

    if (row.is_local === 1) {
      if (body.url !== undefined || body.token !== undefined) {
        throw new HttpError(400, 'Адрес и токен локального агента управляются автоматически');
      }
      db.prepare('UPDATE servers SET name = ?, enabled = ? WHERE id = ?').run(name, enabled, row.id);
    } else {
      let agentUrl = row.agent_url;
      let encrypted = row.agent_token_enc;
      let connectionChanged = false;
      if (body.url !== undefined) {
        const normalized = normalizeAgentUrl(body.url);
        if (normalized !== row.agent_url) { agentUrl = normalized; connectionChanged = true; }
      }
      if (body.token !== undefined) {
        if (typeof body.token !== 'string') throw new HttpError(400, 'Токен агента должен быть строкой');
        const trimmed = body.token.trim();
        if (trimmed) {
          encrypted = encryptSecret(trimmed, config.appSecret);
          connectionChanged = true;
          var newToken = trimmed;
        }
      }
      if (connectionChanged) {
        let tokenForTest = newToken;
        if (!tokenForTest) {
          try { tokenForTest = decryptSecret(encrypted, config.appSecret); } catch { tokenForTest = ''; }
        }
        await probeAgent(agentUrl, tokenForTest, config);
      }
      db.prepare(`
        UPDATE servers SET name = ?, enabled = ?, agent_url = ?, agent_token_enc = ?,
          ${connectionChanged ? 'last_attempt_at = 0, last_error = NULL,' : ''}
          ${enabled === 1 && row.enabled === 0 ? 'last_attempt_at = 0,' : ''}
          id = id WHERE id = ?
      `).run(name, enabled, agentUrl, encrypted, row.id);
    }
    hub.broadcast({ type: 'servers', serverId: row.id });
    const updated = db.prepare('SELECT * FROM servers WHERE id = ?').get(row.id);
    return { server: decorateServer(db, updated, { withSparkline: false }) };
  });

  router.delete('/api/servers/:id', async (ctx) => {
    const row = serverRow(ctx, ctx.params.id);
    if (row.is_local === 1) throw new HttpError(400, 'Локальный сервер удалить нельзя — его можно отключить');
    db.prepare('DELETE FROM servers WHERE id = ?').run(row.id);
    hub.broadcast({ type: 'servers' });
    return { ok: true };
  });

  router.post('/api/servers/:id/poll', async (ctx) => {
    const row = serverRow(ctx, ctx.params.id);
    const result = await metricsPoller.pollNow(row.id);
    return result;
  });

  // ------------------------------------------------------------------ sites
  router.get('/api/sites', async () => ({ sites: listSites(db) }));

  router.post('/api/sites', async (ctx) => {
    const body = ctx.body || {};
    const url = normalizeSiteUrl(body.url);
    const name = textField(body.name, { name: 'Название', max: 80 }) || siteNameFromUrl(url);
    let intervalSec = 60;
    if (body.intervalSec !== undefined) {
      intervalSec = Number.parseInt(String(body.intervalSec), 10);
      if (!Number.isFinite(intervalSec) || intervalSec < 15 || intervalSec > 3600) {
        throw new HttpError(400, 'Интервал проверки должен быть от 15 до 3600 секунд');
      }
    }
    const result = db.prepare(`
      INSERT INTO sites (name, url, interval_sec, enabled, created_at, next_check_at)
      VALUES (?, ?, ?, 1, ?, 0)
    `).run(name, url, intervalSec, Date.now());
    const id = Number(result.lastInsertRowid);
    hub.broadcast({ type: 'sites', siteId: id });
    setImmediate(() => { siteMonitor.checkOne(id).catch(() => {}); });
    return { site: getDecoratedSite(db, id) };
  });

  router.patch('/api/sites/:id', async (ctx) => {
    const row = siteRow(ctx, ctx.params.id);
    const body = ctx.body || {};
    let name = row.name;
    let url = row.url;
    let intervalSec = row.interval_sec;
    let enabled = row.enabled;
    let urlChanged = false;
    let shouldCheck = false;
    if (body.name !== undefined) name = textField(body.name, { name: 'Название', max: 80, required: true });
    if (body.url !== undefined) {
      const normalized = normalizeSiteUrl(body.url);
      if (normalized !== row.url) { url = normalized; urlChanged = true; shouldCheck = true; }
    }
    if (body.intervalSec !== undefined) {
      intervalSec = Number.parseInt(String(body.intervalSec), 10);
      if (!Number.isFinite(intervalSec) || intervalSec < 15 || intervalSec > 3600) {
        throw new HttpError(400, 'Интервал проверки должен быть от 15 до 3600 секунд');
      }
      if (intervalSec !== row.interval_sec) shouldCheck = true;
    }
    if (body.enabled !== undefined) {
      const next = boolField(body.enabled, 'enabled');
      if (next === 1 && row.enabled === 0) shouldCheck = true;
      enabled = next;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      if (urlChanged) {
        db.prepare(`
          UPDATE sites SET name = ?, url = ?, interval_sec = ?, enabled = ?, next_check_at = 0,
            ok = NULL, last_check_at = NULL, http_status = NULL, response_ms = NULL, tcp_ms = NULL,
            error = NULL, final_url = NULL, server_header = NULL, tls_json = NULL, domain_json = NULL
          WHERE id = ?
        `).run(name, url, intervalSec, enabled, row.id);
        db.prepare('DELETE FROM site_checks WHERE site_id = ?').run(row.id);
      } else {
        db.prepare(`
          UPDATE sites SET name = ?, interval_sec = ?, enabled = ?,
            ${shouldCheck ? 'next_check_at = 0,' : ''} id = id WHERE id = ?
        `).run(name, intervalSec, enabled, row.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* noop */ }
      throw err;
    }
    hub.broadcast({ type: 'sites', siteId: row.id });
    if (shouldCheck && enabled === 1) setImmediate(() => { siteMonitor.checkOne(row.id).catch(() => {}); });
    return { site: getDecoratedSite(db, row.id) };
  });

  router.delete('/api/sites/:id', async (ctx) => {
    const row = siteRow(ctx, ctx.params.id);
    db.prepare('DELETE FROM sites WHERE id = ?').run(row.id);
    hub.broadcast({ type: 'sites', siteId: row.id });
    hub.broadcast({ type: 'events' });
    return { ok: true };
  });

  router.post('/api/sites/:id/check', async (ctx) => {
    const row = siteRow(ctx, ctx.params.id);
    const site = await siteMonitor.checkOne(row.id);
    if (!site) throw new HttpError(500, 'Не удалось выполнить проверку сайта');
    return { site };
  });

  router.get('/api/sites/:id/history', async (ctx) => {
    const row = siteRow(ctx, ctx.params.id);
    const range = ctx.url.searchParams.get('range') || '24h';
    if (!RANGES[range]) throw new HttpError(400, 'Неизвестный диапазон');
    return { site: getDecoratedSite(db, row.id), history: getSiteHistory(db, row.id, range) };
  });

  // ------------------------------------------------------------------ events
  router.get('/api/events', async (ctx) => {
    const limit = Math.min(100, Math.max(1, Number.parseInt(ctx.url.searchParams.get('limit') || '24', 10) || 24));
    return { events: listEvents(db, limit) };
  });

  router.get('/api/events/stream', async (ctx) => {
    ctx.res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    ctx.res.flushHeaders?.();
    hub.add(ctx.res);
    ctx.handled = true;
    return null;
  });

  // -------------------------------------------------------------------- logs
  router.get('/api/log-sources', async () => ({ sources: listLogSources() }));

  router.post('/api/log-sources', async (ctx) => {
    const body = ctx.body || {};
    const serverId = intId(body.serverId, 'Выберите сервер');
    const rawPath = textField(body.path, { name: 'Путь', max: 2000, required: true });
    const server = serverRow(ctx, serverId);
    const stat = await proxyAgent(server, '/v1/logs/stat', {
      config, query: { path: rawPath }, timeoutMs: Math.max(8000, config.agentTimeoutMs), maxBytes: 65_536,
    });
    if (!stat || (stat.kind !== 'file' && stat.kind !== 'dir') || typeof stat.path !== 'string') {
      throw new HttpError(502, 'Агент вернул некорректные сведения о пути');
    }
    const specifiedName = textField(body.name, { name: 'Название', max: 80 });
    const name = specifiedName || stat.name || rawPath.slice(0, 80);
    try {
      const result = db.prepare(`
        INSERT INTO log_sources (name, server_id, path, kind, created_at) VALUES (?, ?, ?, ?, ?)
      `).run(name, serverId, stat.path, stat.kind, Date.now());
      const id = Number(result.lastInsertRowid);
      hub.broadcast({ type: 'logs' });
      const source = listLogSources().find((s) => s.id === id) || null;
      return { source };
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) throw new HttpError(409, 'Этот путь уже добавлен для выбранного сервера');
      throw err;
    }
  });

  router.patch('/api/log-sources/:id/monitor', async (ctx) => {
    const source = logSourceRowOrThrow(ctx, ctx.params.id);
    if (source.kind !== 'file') {
      throw new HttpError(400, 'Мониторинг аномалий доступен только для файловых источников');
    }
    const enabled = boolField((ctx.body || {}).enabled, 'enabled');
    db.prepare('UPDATE log_sources SET monitor_enabled = ? WHERE id = ?').run(enabled, source.id);
    hub.broadcast({ type: 'logs', sourceId: source.id });
    const updated = listLogSources().find((item) => item.id === source.id) || null;
    if (enabled && logScanner) {
      setImmediate(() => {
        logScanner.scanSourceById(source.id).catch((err) => console.warn('[Маяк:аномалии]', err));
      });
    }
    return { source: updated };
  });

  router.delete('/api/log-sources/:id', async (ctx) => {
    const row = logSourceRowOrThrow(ctx, ctx.params.id);
    db.prepare('DELETE FROM log_sources WHERE id = ?').run(row.id);
    hub.broadcast({ type: 'logs' });
    return { ok: true };
  });

  router.get('/api/log-sources/:id/entries', async (ctx) => {
    const source = logSourceRowOrThrow(ctx, ctx.params.id);
    if (source.kind !== 'dir') throw new HttpError(400, 'Источник не является каталогом');
    const server = serverRow(ctx, source.server_id);
    const dirParam = ctx.url.searchParams.get('dir') || source.path;
    const dir = path.resolve(dirParam);
    if (!isInside(source.path, dir)) throw new HttpError(403, 'Каталог вне выбранного источника');
    return proxyAgent(server, '/v1/logs/browse', {
      config, query: { path: dir, within: source.path }, timeoutMs: 15_000, maxBytes: 2_000_000,
    });
  });

  router.get('/api/log-sources/:id/content', async (ctx) => {
    const source = logSourceRowOrThrow(ctx, ctx.params.id);
    const server = serverRow(ctx, source.server_id);
    let target = source.path;
    if (source.kind === 'dir') {
      const fileParam = ctx.url.searchParams.get('file') || '';
      if (!fileParam) throw new HttpError(400, 'Не выбран файл для просмотра');
      target = path.resolve(fileParam);
      if (!isInside(source.path, target)) throw new HttpError(403, 'Файл вне выбранного источника');
    }
    const lines = Math.min(2000, Math.max(50, Number.parseInt(ctx.url.searchParams.get('lines') || '500', 10) || 500));
    return proxyAgent(server, '/v1/logs/read', {
      config,
      query: { path: target, within: source.kind === 'dir' ? source.path : undefined, limit: lines },
      timeoutMs: 15_000,
      maxBytes: 6_000_000,
    });
  });

  router.get('/api/servers/:id/logs/browse', async (ctx) => {
    const server = serverRow(ctx, ctx.params.id);
    const target = ctx.url.searchParams.get('path') || '';
    const data = await proxyAgent(server, '/v1/logs/browse', {
      config, query: { path: target || undefined }, timeoutMs: 15_000, maxBytes: 2_000_000,
    });
    return { ...data, server: { id: server.id, name: server.name, online: server.online === 1 } };
  });

  // -------------------------------------------------------------- anomalies
  router.get('/api/anomalies', async (ctx) => {
    const params = ctx.url.searchParams;
    const sourceRaw = params.get('sourceId');
    const serverRaw = params.get('serverId');
    const range = params.get('range') || '24h';
    const kind = params.get('kind') || '';
    const severity = params.get('severity') || '';
    const sourceId = sourceRaw ? intId(sourceRaw, 'Некорректный источник аномалий') : null;
    const serverId = serverRaw ? intId(serverRaw, 'Некорректный сервер аномалий') : null;
    const result = listAnomalies(db, {
      range,
      kind,
      severity,
      sourceId,
      serverId,
      q: params.get('q') || '',
      limit: params.get('limit') || '50',
      offset: params.get('offset') || '0',
    });
    result.topIps = listTopIps(db, { range, sourceId, serverId, limit: 20 });
    return result;
  });

  // ------------------------------------------------------------------ system
  router.get('/api/system/info', async () => ({
    version: config.version,
    node: process.version,
    platform: process.platform,
    hostname: config.hostname,
    mode: config.mode,
    metricsIntervalMs: config.metricsIntervalMs,
    retentionDays: config.retentionDays,
    siteTickMs: config.siteTickMs,
    siteTimeoutMs: config.siteTimeoutMs,
    domainCacheHours: config.domainCacheHours,
    agentPort: config.agentPort,
    logRoots: config.logRoots,
    agentToken: config.agentToken,
    githubRepo: config.githubRepo,
    githubBranch: config.githubBranch,
    adminUser: config.adminUser,
  }));

  async function handleApi(req, res, url) {
    applySecurityHeaders(res);
    const mutating = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method);
    if (mutating) {
      const origin = req.headers.origin;
      const fetchSite = String(req.headers['sec-fetch-site'] || '');
      if (fetchSite === 'cross-site') throw new HttpError(403, 'Запрос с другого сайта отклонён');
      if (origin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* noop */ }
        if (!originHost || originHost !== req.headers.host) throw new HttpError(403, 'Запрос с другого источника отклонён');
      }
    }
    const matched = router.match(req.method, url.pathname);
    if (!matched) throw new HttpError(404, 'Метод API не найден');
    const ctx = {
      req, res, url, params: matched.params, body: {}, status: 200, handled: false, session: null,
    };
    if (!matched.options.public) requireSession(ctx);
    if (mutating && req.method !== 'DELETE') {
      ctx.body = await readJson(req, 512 * 1024);
    }
    const result = await matched.handler(ctx);
    if (ctx.handled || res.headersSent) return;
    sendJson(res, ctx.status || 200, result === undefined ? null : result);
  }

  async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      return sendText(res, 405, 'Метод не поддерживается');
    }
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return sendText(res, 400, 'Некорректный путь'); }
    if (decoded.includes('\0')) return sendText(res, 404, 'Не найдено');
    const rel = decoded === '/' ? '/index.html' : decoded;
    let full = path.resolve(config.publicDir, `.${rel}`);
    if (!isInside(config.publicDir, full)) return sendText(res, 404, 'Не найдено');
    let st = null;
    try { st = await fsp.stat(full); } catch { /* может быть SPA-маршрут */ }
    if (!st || !st.isFile()) {
      if (path.extname(decoded) === '' || String(req.headers.accept || '').includes('text/html')) {
        full = path.join(config.publicDir, 'index.html');
        try { st = await fsp.stat(full); } catch { return sendText(res, 404, 'Не найдено'); }
      } else {
        return sendText(res, 404, 'Не найдено');
      }
    }
    const ext = path.extname(full).toLowerCase();
    const isHtml = ext === '.html';
    applySecurityHeaders(res, { isHtml });
    res.setHeader('content-type', MIME[ext] || 'application/octet-stream');
    res.setHeader('content-length', st.size);
    res.setHeader('cache-control', ext === '.woff2' ? 'public, max-age=2592000, immutable' : 'no-cache');
    if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
    res.writeHead(200);
    await new Promise((resolve) => {
      const stream = fs.createReadStream(full);
      stream.on('error', () => { res.destroy(); resolve(); });
      stream.on('end', resolve);
      res.on('close', resolve);
      stream.pipe(res);
    });
  }

  async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://panel.local');
    } catch {
      return sendText(res, 400, 'Некорректный запрос');
    }
    try {
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        await serveStatic(req, res, url.pathname);
      }
    } catch (err) {
      if (res.headersSent) {
        try { res.end(); } catch { /* noop */ }
        return;
      }
      if (err instanceof HttpError) {
        applySecurityHeaders(res);
        if (err.status === 401) res.setHeader('www-authenticate', 'Cookie realm="mayak-panel"');
        return sendJson(res, err.status, { error: err.message, ...(err.details ? { details: err.details } : {}) });
      }
      console.error('[Маяк] Необработанная ошибка API:', err);
      applySecurityHeaders(res);
      return sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
    }
  }

  return { handler };
}
