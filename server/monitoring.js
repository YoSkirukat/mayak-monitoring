import { performance } from 'node:perf_hooks';
import { decryptSecret } from './crypto.js';
import { HttpError } from './errors.js';
import { recordEvent } from './events.js';
import { requestJson } from './http-client.js';
import { RANGES, rangeToMs, round } from './ranges.js';

export class AgentCallError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = 'AgentCallError';
    this.status = status;
    this.code = code;
  }
}

export function normalizeAgentUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'Укажите адрес агента');
  let value = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  let url;
  try { url = new URL(value); } catch { throw new HttpError(400, 'Некорректный адрес агента'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'Адрес агента должен начинаться с http:// или https://');
  if (!url.hostname) throw new HttpError(400, 'В адресе агента не указан хост');
  if (url.username || url.password) throw new HttpError(400, 'Адрес агента не должен содержать логин и пароль');
  if (url.search || url.hash) throw new HttpError(400, 'Адрес агента не должен содержать query-параметры или якорь');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function describeAgentError(err) {
  if (err instanceof AgentCallError) return err.message;
  switch (err?.code) {
    case 'ETIMEDOUT': return 'Агент не ответил вовремя';
    case 'ECONNREFUSED': return 'Агент недоступен: соединение отклонено';
    case 'ENOTFOUND': return 'Агент недоступен: адрес не найден';
    case 'EHOSTUNREACH': return 'Агент недоступен: хост не отвечает';
    case 'ENETUNREACH': return 'Агент недоступен: сеть не найдена';
    case 'ECONNRESET': return 'Агент разорвал соединение';
    case 'ETOOLARGE': return 'Ответ агента слишком большой';
    case 'EBADURL': return 'Некорректный адрес агента';
    default: return String(err?.message || 'Ошибка связи с агентом').slice(0, 200);
  }
}

function agentUrl(base, endpoint, query) {
  const url = new URL(`${base.replace(/\/+$/, '')}${endpoint}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export async function requestAgent(baseUrl, token, endpoint, {
  query,
  timeoutMs = 4000,
  maxBytes = 1_500_000,
} = {}) {
  let res;
  try {
    res = await requestJson(agentUrl(baseUrl, endpoint, query), {
      timeoutMs,
      maxBytes,
      maxRedirects: 0,
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (err) {
    throw new AgentCallError(describeAgentError(err), { code: err?.code || null });
  }
  if (res.status === 401) throw new AgentCallError('Агент отклонил токен доступа', { status: 401 });
  if (res.status === 403) throw new AgentCallError(res.json?.error || 'Агент запретил доступ к запрошенному ресурсу', { status: 403 });
  if (res.status === 404) throw new AgentCallError(res.json?.error || 'Ресурс не найден на агенте', { status: 404 });
  if (res.status === 400) throw new AgentCallError(res.json?.error || 'Агент отклонил запрос', { status: 400 });
  if (res.status < 200 || res.status >= 300) {
    throw new AgentCallError(res.json?.error || `Агент ответил HTTP ${res.status}`, { status: res.status });
  }
  if (!res.json) throw new AgentCallError('Агент вернул некорректный ответ', { status: res.status });
  return res.json;
}

export async function callAgent(serverRow, endpoint, { config, query, timeoutMs = config.agentTimeoutMs, maxBytes = 1_500_000 } = {}) {
  let token;
  try {
    token = decryptSecret(serverRow.agent_token_enc, config.appSecret);
  } catch {
    throw new AgentCallError('Не удалось расшифровать токен агента', { code: 'EDECRYPT' });
  }
  return requestAgent(serverRow.agent_url, token, endpoint, { query, timeoutMs, maxBytes });
}

export async function probeAgent(rawUrl, token, config) {
  const url = normalizeAgentUrl(rawUrl);
  if (typeof token !== 'string' || !token.trim()) throw new HttpError(400, 'Укажите токен агента');
  try {
    const info = await requestAgent(url, token.trim(), '/v1/info', { timeoutMs: Math.min(5000, config.agentTimeoutMs) });
    if (!info?.ok) throw new AgentCallError('Агент не подтвердил соединение');
    return { url, info };
  } catch (err) {
    const message = err instanceof AgentCallError ? err.message : describeAgentError(err);
    throw new HttpError(400, message);
  }
}

function ensureValidMetrics(payload) {
  if (!payload || typeof payload !== 'object'
    || !payload.cpu || !Number.isFinite(Number(payload.cpu.usage))
    || !payload.memory || !Number.isFinite(Number(payload.memory.usagePct))
    || !Array.isArray(payload.disks)
    || !payload.network || typeof payload.network !== 'object'
    || !payload.system || typeof payload.system !== 'object') {
    throw new AgentCallError('Агент вернул неполные или некорректные метрики');
  }
}

function extractServerInfo(metrics) {
  const s = metrics.system || {};
  return {
    hostname: s.hostname || null,
    platform: s.platform || null,
    osName: s.osName || null,
    distro: s.distro || null,
    release: s.release || null,
    kernel: s.kernel || null,
    arch: s.arch || null,
    cpuModel: s.cpuModel || null,
    cpuCores: s.cpuCores || metrics.cpu?.cores || null,
    agentVersion: s.agentVersion || null,
  };
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

export function latestSample(db, serverId) {
  const row = db.prepare('SELECT ts, payload FROM samples WHERE server_id = ? ORDER BY ts DESC LIMIT 1').get(serverId);
  if (!row) return null;
  const parsed = safeParse(row.payload);
  if (!parsed) return null;
  parsed.receivedAt = row.ts;
  return parsed;
}

function metricPoint(ts, payload) {
  const p = safeParse(payload);
  if (!p) return null;
  const diskPct = Array.isArray(p.disks) && p.disks.length
    ? Math.max(...p.disks.map((d) => Number(d.usagePct) || 0))
    : 0;
  return {
    ts,
    cpu: Number(p.cpu?.usage) || 0,
    ramPct: Number(p.memory?.usagePct) || 0,
    diskPct,
    rxBps: Number(p.network?.rxBps) || 0,
    txBps: Number(p.network?.txBps) || 0,
  };
}

export function aggregateSampleRows(rows, bucketMs = 120_000) {
  const buckets = new Map();
  for (const row of rows) {
    const p = metricPoint(row.ts, row.payload);
    if (!p) continue;
    const key = Math.floor(row.ts / bucketMs);
    let b = buckets.get(key);
    if (!b) {
      b = { count: 0, ts: 0, cpu: 0, ramPct: 0, diskPct: 0, rxBps: 0, txBps: 0 };
      buckets.set(key, b);
    }
    b.count += 1;
    b.ts += p.ts;
    b.cpu += p.cpu;
    b.ramPct += p.ramPct;
    b.diskPct += p.diskPct;
    b.rxBps += p.rxBps;
    b.txBps += p.txBps;
  }
  // Сортировать нужно по ключу временного интервала, а не по сумме меток
  // времени: в раннем интервале может быть больше точек, и его сумма
  // ошибочно окажется больше, чем у позднего интервала с одной точкой.
  return [...buckets.entries()].sort(([a], [b]) => a - b).map(([, b]) => {
    const rxBps = b.rxBps / b.count;
    const txBps = b.txBps / b.count;
    return {
      ts: Math.round(b.ts / b.count),
      cpu: round(b.cpu / b.count, 2),
      ramPct: round(b.ramPct / b.count, 2),
      diskPct: round(b.diskPct / b.count, 2),
      rxBps: round(rxBps, 1),
      txBps: round(txBps, 1),
      rxMbps: round((rxBps * 8) / 1e6, 3),
      txMbps: round((txBps * 8) / 1e6, 3),
      samples: b.count,
    };
  });
}

function shortSparkline(db, serverId) {
  const since = Date.now() - 30 * 60_000;
  const rows = db.prepare('SELECT ts, payload FROM samples WHERE server_id = ? AND ts >= ? ORDER BY ts ASC').all(serverId, since);
  return aggregateSampleRows(rows, 120_000);
}

export function decorateServer(db, row, { withSparkline = true } = {}) {
  return {
    id: row.id,
    name: row.name,
    isLocal: row.is_local === 1,
    agentUrl: row.is_local === 1 ? null : row.agent_url,
    enabled: row.enabled === 1,
    online: row.online === 1,
    lastOkAt: row.last_ok_at || null,
    lastAttemptAt: row.last_attempt_at || null,
    lastError: row.last_error || null,
    lastLatencyMs: row.last_latency_ms ?? null,
    info: safeParse(row.info_json),
    latest: latestSample(db, row.id),
    sparkline: withSparkline ? shortSparkline(db, row.id) : undefined,
  };
}

export function listServers(db) {
  const rows = db.prepare('SELECT * FROM servers ORDER BY is_local DESC, id ASC').all();
  return rows.map((row) => decorateServer(db, row));
}

export function getServerDetail(db, id, rangeKey, config) {
  if (!RANGES[rangeKey]) throw new HttpError(400, 'Неизвестный диапазон графика');
  const row = db.prepare('SELECT * FROM servers WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Сервер не найден');
  const requestedMs = rangeToMs(rangeKey);
  const retentionMs = config.retentionDays * 86_400_000;
  const effectiveMs = Math.min(requestedMs, retentionMs);
  const now = Date.now();
  const rows = db.prepare('SELECT ts, payload FROM samples WHERE server_id = ? AND ts >= ? ORDER BY ts ASC')
    .all(id, now - effectiveMs);
  const bucketMs = Math.max(config.metricsIntervalMs * 2, Math.ceil(effectiveMs / 160 / config.metricsIntervalMs) * config.metricsIntervalMs);
  const series = aggregateSampleRows(rows, bucketMs);
  let cpuSum = 0;
  let cpuMax = 0;
  let ramSum = 0;
  let diskMax = 0;
  let netRxMax = 0;
  let netTxMax = 0;
  for (const rowSample of rows) {
    const p = metricPoint(rowSample.ts, rowSample.payload);
    if (!p) continue;
    cpuSum += p.cpu;
    cpuMax = Math.max(cpuMax, p.cpu);
    ramSum += p.ramPct;
    diskMax = Math.max(diskMax, p.diskPct);
    netRxMax = Math.max(netRxMax, p.rxBps);
    netTxMax = Math.max(netTxMax, p.txBps);
  }
  const count = rows.length;
  return {
    server: decorateServer(db, row, { withSparkline: false }),
    latest: latestSample(db, id),
    series,
    bucketMs,
    range: rangeKey,
    truncated: requestedMs > retentionMs,
    summary: {
      samples: count,
      from: count ? rows[0].ts : null,
      to: count ? rows[count - 1].ts : null,
      cpuAvg: count ? round(cpuSum / count, 1) : null,
      cpuMax: count ? round(cpuMax, 1) : null,
      ramAvg: count ? round(ramSum / count, 1) : null,
      diskMax: count ? round(diskMax, 1) : null,
      netRxMaxMbps: count ? round((netRxMax * 8) / 1e6, 3) : null,
      netTxMaxMbps: count ? round((netTxMax * 8) / 1e6, 3) : null,
    },
  };
}

export function createMetricsPoller({ db, config, hub, logger = console }) {
  const inFlight = new Set();
  let timer = null;

  async function pollOne(serverRow) {
    const id = Number(serverRow.id);
    if (inFlight.has(id)) return { skipped: true };
    inFlight.add(id);
    const started = performance.now();
    let previous = null;
    try {
      previous = db.prepare('SELECT id, name, online, last_ok_at FROM servers WHERE id = ?').get(id);
      if (!previous) return { skipped: true };
      const metrics = await callAgent(serverRow, '/v1/metrics', {
        config, timeoutMs: config.agentTimeoutMs, maxBytes: 1_500_000,
      });
      ensureValidMetrics(metrics);
      const latency = round(performance.now() - started, 1);
      const now = Date.now();
      const info = extractServerInfo(metrics);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO samples (server_id, ts, payload) VALUES (?, ?, ?)')
          .run(id, now, JSON.stringify({ ...metrics, ts: now }));
        db.prepare(`
          UPDATE servers SET online = 1, last_ok_at = ?, last_attempt_at = ?, last_error = NULL,
            last_latency_ms = ?, info_json = ? WHERE id = ?
        `).run(now, now, latency, JSON.stringify(info), id);
        if (previous.online === 0 && previous.last_ok_at) {
          recordEvent(db, { level: 'info', kind: 'server_online', serverId: id, title: 'Сервер снова на связи', detail: previous.name });
        }
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* noop */ }
        throw err;
      }
      hub.broadcast({ type: 'servers', serverId: id });
      if (previous.online === 0 && previous.last_ok_at) hub.broadcast({ type: 'events' });
      return { ok: true };
    } catch (err) {
      const now = Date.now();
      if (!previous) {
        try { previous = db.prepare('SELECT id, name, online, last_ok_at FROM servers WHERE id = ?').get(id); } catch { /* noop */ }
      }
      if (previous) {
        const message = describeAgentError(err);
        db.prepare('UPDATE servers SET online = 0, last_attempt_at = ?, last_error = ?, last_latency_ms = NULL WHERE id = ?')
          .run(now, message, id);
        if (previous.online === 1) {
          recordEvent(db, {
            level: 'critical', kind: 'server_offline', serverId: id,
            title: 'Сервер не отвечает', detail: `${previous.name} · ${message}`,
          });
          hub.broadcast({ type: 'events' });
        }
        hub.broadcast({ type: 'servers', serverId: id });
      }
      logger.warn(`[Маяк] Сервер #${id} не опрошен: ${err.message || err}`);
      return { ok: false, error: err.message || 'Ошибка опроса' };
    } finally {
      inFlight.delete(id);
    }
  }

  async function tick() {
    const now = Date.now();
    const due = db.prepare(`
      SELECT * FROM servers WHERE enabled = 1
        AND (last_attempt_at IS NULL OR last_attempt_at <= ?)
      ORDER BY last_attempt_at IS NOT NULL, last_attempt_at ASC
    `).all(now - config.metricsIntervalMs + 250);
    if (due.length === 0) return;
    await Promise.allSettled(due.map((server) => pollOne(server)));
  }

  async function pollNow(id) {
    const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(id);
    if (!server) throw new HttpError(404, 'Сервер не найден');
    const res = await pollOne(server);
    return { result: res, server: decorateServer(db, db.prepare('SELECT * FROM servers WHERE id = ?').get(id), { withSparkline: false }) };
  }

  function start() {
    if (timer) return;
    const interval = Math.max(750, Math.min(2500, Math.floor(config.metricsIntervalMs / 2)));
    timer = setInterval(() => { tick().catch((err) => logger.error('[Маяк] Планировщик метрик:', err)); }, interval);
    timer.unref?.();
    tick().catch((err) => logger.error('[Маяк] Планировщик метрик:', err));
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { pollOne, pollNow, tick, start, stop };
}
