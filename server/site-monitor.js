import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import { HttpError } from './errors.js';
import { resolveDomainExpiry } from './domain.js';
import { recordEvent } from './events.js';
import { rangeToMs, round } from './ranges.js';

const USER_AGENT = 'MayakMonitor/0.1 (+personal uptime monitor)';
const MAX_REDIRECTS = 5;

export function normalizeSiteUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'Укажите адрес сайта');
  let value = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'Некорректный адрес сайта');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'Поддерживаются только адреса http:// и https://');
  }
  if (!url.hostname) throw new HttpError(400, 'В адресе не указан домен');
  if (url.username || url.password) throw new HttpError(400, 'Адрес не должен содержать логин и пароль');
  if (value.length > 2048) throw new HttpError(400, 'Слишком длинный адрес сайта');
  url.hash = '';
  return url.toString();
}

export function siteNameFromUrl(normalizedUrl) {
  try { return new URL(normalizedUrl).hostname.replace(/^www\./i, '').slice(0, 80); }
  catch { return 'Сайт'; }
}

function bareHost(url) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

export function describeNetworkError(err) {
  const code = err?.code || '';
  const map = {
    ENOTFOUND: 'DNS: домен не найден',
    EAI_AGAIN: 'DNS временно недоступен',
    ENODATA: 'DNS: запись не найдена',
    ECONNREFUSED: 'Соединение отклонено',
    ECONNRESET: 'Соединение сброшено',
    ETIMEDOUT: 'Тайм-аут подключения',
    EHOSTUNREACH: 'Хост недоступен',
    ENETUNREACH: 'Сеть недоступна',
    ECONNABORTED: 'Соединение прервано',
    CERT_HAS_EXPIRED: 'Срок сертификата истёк',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Самоподписанный сертификат',
    SELF_SIGNED_CERT_IN_CHAIN: 'Самоподписанный сертификат в цепочке',
    ERR_TLS_CERT_ALTNAME_INVALID: 'Сертификат не соответствует домену',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Не удалось проверить сертификат',
    ERR_SSL_WRONG_VERSION_NUMBER: 'Ошибка TLS-соединения',
    ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR: 'Ошибка TLS-соединения',
    HPE_INVALID_CONSTANT: 'Некорректный HTTP-ответ',
    ETOOLARGE: 'Слишком большой ответ',
    EREDIRECT: 'Слишком много перенаправлений или некорректный адрес перенаправления',
  };
  return map[code] || code || err?.message || 'Ошибка сети';
}

function probeTcp(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = performance.now();
    let socket;
    let done = false;
    let timer;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch { /* noop */ }
      resolve(result);
    };
    try {
      socket = net.connect({ host, port });
      socket.setNoDelay(true);
    } catch (err) {
      return finish({ ok: false, ms: null, error: describeNetworkError(err), errorCode: err?.code || null });
    }
    timer = setTimeout(() => {
      finish({ ok: false, ms: null, error: 'Тайм-аут TCP-подключения', errorCode: 'ETIMEDOUT' });
      try { socket.destroy(); } catch { /* noop */ }
    }, Math.max(500, timeoutMs));
    timer.unref?.();
    socket.once('connect', () => finish({ ok: true, ms: round(performance.now() - started, 1), error: null, errorCode: null }));
    socket.once('error', (err) => finish({ ok: false, ms: null, error: describeNetworkError(err), errorCode: err?.code || null }));
  });
}

function certificateName(part) {
  if (!part) return null;
  const value = part.CN || part.O || part.OU || Object.values(part)[0];
  return Array.isArray(value) ? value[0] || null : value ? String(value) : null;
}

function probeTls(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let socket;
    let done = false;
    let timer;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch { /* noop */ }
      resolve(result);
    };
    const options = {
      host,
      port,
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    };
    if (!net.isIP(host)) options.servername = host;
    try {
      socket = tls.connect(options);
    } catch (err) {
      return finish({ ok: false, error: describeNetworkError(err), errorCode: err?.code || null, expiresAt: null });
    }
    timer = setTimeout(() => {
      finish({ ok: false, error: 'Тайм-аут TLS-подключения', errorCode: 'ETIMEDOUT', expiresAt: null });
      try { socket.destroy(); } catch { /* noop */ }
    }, Math.max(1000, timeoutMs));
    timer.unref?.();
    socket.once('secureConnect', () => {
      try {
        const cert = socket.getPeerCertificate(false);
        const expiresAt = Date.parse(cert?.valid_to || '');
        const validFrom = Date.parse(cert?.valid_from || '');
        const authCode = socket.authorizationError ? String(socket.authorizationError) : null;
        finish({
          ok: Number.isFinite(expiresAt),
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
          validFrom: Number.isFinite(validFrom) ? validFrom : null,
          issuer: certificateName(cert?.issuer),
          subject: certificateName(cert?.subject),
          authorized: authCode ? false : true,
          authorizationError: authCode ? describeNetworkError({ code: authCode }) : null,
          error: null,
          errorCode: null,
        });
      } catch (err) {
        finish({ ok: false, error: describeNetworkError(err), errorCode: err?.code || null, expiresAt: null });
      }
    });
    socket.once('error', (err) => finish({
      ok: false,
      error: describeNetworkError(err),
      errorCode: err?.code || null,
      expiresAt: null,
      validFrom: null,
      issuer: null,
      subject: null,
      authorized: null,
      authorizationError: null,
    }));
  });
}

function singleGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const started = performance.now();
    let done = false;
    let req;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { req?.destroy(); } catch { /* noop */ }
      reject(Object.assign(new Error('Тайм-аут HTTP-запроса'), { code: 'ETIMEDOUT' }));
    }, Math.max(200, timeoutMs));
    timer.unref?.();
    try {
      req = transport.request(url, {
        method: 'GET',
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,application/json;q=0.8,*/*;q=0.5',
          'accept-encoding': 'identity',
          connection: 'close',
        },
      }, (res) => {
        if (done) { res.destroy(); return; }
        done = true;
        clearTimeout(timer);
        const result = {
          status: res.statusCode || 0,
          statusText: res.statusMessage || '',
          headers: res.headers,
          headersMs: performance.now() - started,
        };
        // Тело не нужно: закрываем ответ сразу после заголовков.
        res.destroy();
        resolve(result);
      });
      req.on('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
      req.end();
    } catch (err) {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

async function probeHttp(siteUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const started = performance.now();
  let current = new URL(siteUrl);
  let redirects = 0;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false, status: null, statusText: '', responseMs: null,
        error: 'Тайм-аут HTTP-запроса', errorCode: 'ETIMEDOUT',
        finalUrl: current.toString(), redirects, serverHeader: null, contentType: null,
      };
    }
    try {
      const res = await singleGet(current, remaining);
      const location = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        if (redirects >= MAX_REDIRECTS) throw Object.assign(new Error('Слишком много перенаправлений'), { code: 'EREDIRECT' });
        let next;
        try { next = new URL(location, current); } catch { throw Object.assign(new Error('Некорректный адрес перенаправления'), { code: 'EREDIRECT' }); }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') throw Object.assign(new Error('Некорректное перенаправление'), { code: 'EREDIRECT' });
        current = next;
        redirects += 1;
        continue;
      }
      const ok = res.status >= 200 && res.status < 400;
      const server = res.headers.server;
      return {
        ok,
        status: res.status,
        statusText: res.statusText,
        responseMs: round(performance.now() - started, 1),
        error: ok ? null : `HTTP ${res.status}`,
        errorCode: null,
        finalUrl: current.toString(),
        redirects,
        serverHeader: server ? (Array.isArray(server) ? server[0] : String(server)).slice(0, 120) : null,
        contentType: res.headers['content-type'] || null,
      };
    } catch (err) {
      return {
        ok: false, status: null, statusText: '', responseMs: null,
        error: describeNetworkError(err), errorCode: err?.code || null,
        finalUrl: current.toString(), redirects, serverHeader: null, contentType: null,
      };
    }
  }
}

export async function probeSite(siteUrl, { timeoutMs = 12_000 } = {}) {
  const url = new URL(siteUrl);
  const host = bareHost(url);
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const isHttps = url.protocol === 'https:';
  const [tcp, httpRes, tlsRes] = await Promise.all([
    probeTcp(host, port, Math.min(5000, timeoutMs)),
    probeHttp(siteUrl, timeoutMs),
    isHttps ? probeTls(host, port, Math.min(8000, timeoutMs)) : Promise.resolve(null),
  ]);
  return { tcp, http: httpRes, tls: tlsRes };
}

function parseJsonSafe(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function withDaysLeft(info, now) {
  if (!info) return null;
  return {
    ...info,
    daysLeft: Number.isFinite(info.expiresAt) ? Math.floor((info.expiresAt - now) / 86_400_000) : null,
  };
}

export function decorateSite(row, db, now = Date.now()) {
  const checks = db.prepare(`
    SELECT ts, ok, response_ms FROM site_checks WHERE site_id = ? ORDER BY ts DESC LIMIT 24
  `).all(row.id).reverse();
  let host = '';
  try { host = new URL(row.url).hostname; } catch { /* noop */ }
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    host,
    intervalSec: row.interval_sec,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    lastCheckAt: row.last_check_at || null,
    ok: row.ok === null || row.ok === undefined ? null : row.ok === 1,
    httpStatus: row.http_status ?? null,
    responseMs: row.response_ms ?? null,
    tcpMs: row.tcp_ms ?? null,
    error: row.error || null,
    finalUrl: row.final_url || null,
    serverHeader: row.server_header || null,
    tls: withDaysLeft(parseJsonSafe(row.tls_json), now),
    domain: withDaysLeft(parseJsonSafe(row.domain_json), now),
    sparkline: checks.map((c) => ({ ts: c.ts, ok: c.ok === 1, ms: c.response_ms })),
  };
}

export function getDecoratedSite(db, id, now = Date.now()) {
  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  return row ? decorateSite(row, db, now) : null;
}

export function listSites(db, now = Date.now()) {
  return db.prepare('SELECT * FROM sites ORDER BY id ASC').all().map((row) => decorateSite(row, db, now));
}

export function getSiteHistory(db, id, rangeKey = '24h') {
  const rangeMs = rangeToMs(rangeKey);
  const since = Date.now() - rangeMs;
  const rows = db.prepare(`
    SELECT ts, ok, response_ms FROM site_checks WHERE site_id = ? AND ts >= ? ORDER BY ts ASC
  `).all(id, since);
  const bucketMs = Math.max(10_000, Math.ceil(rangeMs / 120 / 1000) * 1000);
  const buckets = new Map();
  let okCount = 0;
  for (const row of rows) {
    if (row.ok === 1) okCount += 1;
    const key = Math.floor(row.ts / bucketMs);
    let b = buckets.get(key);
    if (!b) {
      b = { key, count: 0, okCount: 0, sumTs: 0, sumMs: 0, maxMs: 0, msCount: 0 };
      buckets.set(key, b);
    }
    b.count += 1;
    if (row.ok === 1) b.okCount += 1;
    b.sumTs += row.ts;
    if (Number.isFinite(row.response_ms)) {
      b.sumMs += row.response_ms;
      b.maxMs = Math.max(b.maxMs, row.response_ms);
      b.msCount += 1;
    }
  }
  const series = [...buckets.values()].sort((a, b) => a.key - b.key).map((b) => ({
    ts: Math.round(b.sumTs / b.count),
    avgMs: b.msCount ? round(b.sumMs / b.msCount, 1) : null,
    maxMs: b.msCount ? round(b.maxMs, 1) : null,
    okRate: round((b.okCount / b.count) * 100, 1),
    ok: b.okCount === b.count,
    total: b.count,
    okCount: b.okCount,
  }));
  return {
    range: rangeKey,
    bucketMs,
    series,
    checks: rows.length,
    failed: rows.length - okCount,
    availability: rows.length ? round((okCount / rows.length) * 100, 1) : null,
  };
}

export function createSiteMonitor({ db, config, hub, logger = console }) {
  const inFlight = new Map();
  let timer = null;
  let tickRunning = false;

  async function runCheck(id, { forceDomain = false } = {}) {
    const site = db.prepare('SELECT id, name, url, interval_sec, enabled, ok FROM sites WHERE id = ?').get(id);
    if (!site) return null;
    const checkedAt = Date.now();
    let url;
    try { url = new URL(site.url); } catch { return null; }

    const probesPromise = probeSite(site.url, { timeoutMs: config.siteTimeoutMs }).catch((err) => ({
      tcp: { ok: false, ms: null, error: describeNetworkError(err), errorCode: err?.code || null },
      http: { ok: false, status: null, statusText: '', responseMs: null, error: describeNetworkError(err), errorCode: err?.code || null, finalUrl: site.url, serverHeader: null, redirects: 0 },
      tls: url.protocol === 'https:' ? { ok: false, error: describeNetworkError(err), errorCode: err?.code || null, expiresAt: null } : null,
    }));
    const domainHost = url.hostname.replace(/^\[|\]$/g, '');
    const domainPromise = resolveDomainExpiry(db, domainHost, { config, force: forceDomain })
      .catch(() => ({ domain: null, expiresAt: null, checkedAt, error: 'Не удалось проверить домен' }));

    const [probes, domain] = await Promise.all([probesPromise, domainPromise]);
    const { http: httpRes, tcp, tls: tlsRes } = probes;
    const ok = httpRes.ok ? 1 : 0;
    const error = ok ? null : (httpRes.error || tcp.error || 'Сайт не ответил');
    const tlsValue = tlsRes && (tlsRes.expiresAt || tlsRes.error) ? tlsRes : null;
    const nextCheckAt = checkedAt + Math.max(15, Number(site.interval_sec) || 60) * 1000;

    db.exec('BEGIN IMMEDIATE');
    let exists = false;
    try {
      exists = Boolean(db.prepare('SELECT id FROM sites WHERE id = ?').get(id));
      if (exists) {
        db.prepare(`
          UPDATE sites SET ok = ?, http_status = ?, response_ms = ?, tcp_ms = ?, error = ?,
            final_url = ?, server_header = ?, tls_json = ?, domain_json = ?,
            last_check_at = ?, next_check_at = ? WHERE id = ?
        `).run(
          ok,
          httpRes.status ?? null,
          httpRes.responseMs ?? null,
          tcp.ok ? tcp.ms : null,
          error,
          httpRes.finalUrl || site.url,
          httpRes.serverHeader || null,
          tlsValue ? JSON.stringify(tlsValue) : null,
          domain ? JSON.stringify(domain) : null,
          checkedAt,
          nextCheckAt,
          id,
        );
        db.prepare(`
          INSERT INTO site_checks (site_id, ts, ok, http_status, response_ms, tcp_ms, error)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, checkedAt, ok, httpRes.status ?? null, httpRes.responseMs ?? null, tcp.ok ? tcp.ms : null, error);
        if (site.ok === 1 && ok === 0) {
          recordEvent(db, {
            level: 'critical', kind: 'site_down', siteId: id,
            title: 'Сайт недоступен', detail: `${site.name} · ${error}`,
          });
        } else if (site.ok === 0 && ok === 1) {
          recordEvent(db, {
            level: 'info', kind: 'site_up', siteId: id,
            title: 'Сайт снова доступен', detail: site.name,
          });
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* noop */ }
      throw err;
    }
    if (!exists) return null;
    hub.broadcast({ type: 'sites', siteId: id });
    hub.broadcast({ type: 'events' });
    return getDecoratedSite(db, id);
  }

  function checkOne(id, options = {}) {
    const numericId = Number(id);
    if (!Number.isFinite(numericId)) return Promise.resolve(null);
    const existing = inFlight.get(numericId);
    if (existing) return existing;
    const promise = runCheck(numericId, options)
      .catch((err) => {
        logger.error(`[Маяк] Ошибка проверки сайта #${numericId}:`, err);
        return null;
      })
      .finally(() => inFlight.delete(numericId));
    inFlight.set(numericId, promise);
    return promise;
  }

  async function tick() {
    if (tickRunning) return;
    tickRunning = true;
    try {
      const due = db.prepare(`
        SELECT id FROM sites WHERE enabled = 1 AND next_check_at <= ? ORDER BY next_check_at ASC LIMIT 12
      `).all(Date.now());
      for (let i = 0; i < due.length; i += 3) {
        await Promise.allSettled(due.slice(i, i + 3).map((site) => checkOne(site.id)));
      }
    } finally {
      tickRunning = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch((err) => logger.error('[Маяк] Планировщик сайтов:', err)); }, config.siteTickMs);
    timer.unref?.();
    tick().catch((err) => logger.error('[Маяк] Планировщик сайтов:', err));
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { checkOne, tick, start, stop };
}
