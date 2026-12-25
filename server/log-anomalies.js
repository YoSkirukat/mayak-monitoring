import { callAgent, describeAgentError } from './monitoring.js';
import { HttpError } from './errors.js';
import { createGeoIpEnricher, countryNameForCode } from './geoip.js';

// Окно анализа — 5 минут. Это компромисс: короткие всплески уже видны,
// а одиночные случайные запросы не превращаются в шум журнала.
export const ANOMALY_DEFAULTS = Object.freeze({
  windowMs: 5 * 60_000,
  lookbackMs: 30 * 60_000,
});

export const ANOMALY_RANGES = Object.freeze({
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  all: null,
});

const MONTHS = Object.freeze({
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
});

// Combined / common access log nginx и Apache:
// IP - - [25/Dec/2026:16:05:00 +0300] "GET /path HTTP/1.1" 404 162 "-" "UA"
const ACCESS_RE = /^(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"((?:\\.|[^"\\])*)"\s+(\d{3})\s+(\d+|-)(?:\s+"((?:\\.|[^"\\])*)"\s+"((?:\\.|[^"\\])*)")?/;

const AUTOMATION_UA_RE = /(curl|wget|python-requests|python-urllib|aiohttp|httpx|scrapy|go-http-client|libwww-perl|apache-httpclient|okhttp|java\/|axios|node-fetch|undici|headlesschrome|phantomjs|selenium|playwright|puppeteer|masscan|zgrab|sqlmap|nikto|nmap|nuclei|dirbuster|gobuster|ffuf|feroxbuster|wpscan|httpclient|mechanize|httrack)/i;
const SEARCH_BOT_RE = /(googlebot|yandexbot|bingbot|duckduckbot|baiduspider|applebot|mail\.ru_bot|slurp|yeti|exabot)/i;

const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git(?:\/|$)|\.svn(?:\/|$)|\.hg(?:\/|$)|\.htaccess|\.htpasswd|wp-config\.php|wp-login\.php|xmlrpc\.php|phpmyadmin(?:\/|$)|pma(?:\/|$)|adminer\.php|vendor\/phpunit|server-status|server-info|cgi-bin(?:\/|$)|etc\/passwd|proc\/self\/environ|actuator\/(?:env|heapdump|mappings|beans)|\.ds_store)(?:\/|$)/i;
const BACKUP_PATH_RE = /(?:^|\/)(?:backup|backups|dump|dumps|db|database)(?:[._-][^/]*)?\.(?:sql|sqlite|db|zip|tar|tgz|gz|bak|old|rar|7z)$/i;
const TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)|%2e%2e|(?:%2f|\/)\.\.(?:%2f|\/)/i;

export const ANOMALY_THRESHOLDS = Object.freeze({
  notFoundMin: 12,
  notFoundRatio: 0.5,
  notFoundHardMin: 25,
  notFoundCritical: 60,
  notFoundCriticalRatio: 0.8,
  repeatedMin: 20,
  repeatedCritical: 100,
  crawlerMinRequests: 20,
  crawlerMinPaths: 10,
  crawlerMinAutomated: 8,
  crawlerAutomatedShare: 0.4,
  crawlerCriticalRequests: 200,
  crawlerCriticalPaths: 40,
  floodMin: 120,
  floodCritical: 500,
  serverErrorMin: 15,
  serverErrorRatio: 0.2,
  serverErrorHardMin: 40,
  errorSpikeMin: 10,
  errorSpikeCritical: 30,
  repeatedErrorMin: 5,
  repeatedErrorCritical: 20,
});

function round(value, digits = 1) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentText(value) {
  return `${String(round(value, 1)).replace('.', ',')}%`;
}

export function parseAccessTime(value) {
  const match = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:\s+([+-])(\d{2})(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return null;
  const month = MONTHS[match[2][0].toUpperCase() + match[2].slice(1).toLowerCase()];
  if (month === undefined) return null;
  const day = Number(match[1]);
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  let ts = Date.UTC(year, month, day, hour, minute, second);
  if (!Number.isFinite(ts)) return null;
  if (match[7]) {
    const offset = (Number(match[8]) * 60 + Number(match[9])) * (match[7] === '+' ? 1 : -1);
    ts -= offset * 60_000;
  }
  return ts;
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function normalizePattern(pathname) {
  const normalized = pathname
    .split('/')
    .map((segment) => {
      if (/^\d+$/.test(segment)) return ':id';
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return ':uuid';
      if (/^[0-9a-f]{16,}$/i.test(segment)) return ':hex';
      if (segment.length >= 24 && /^[A-Za-z0-9_-]+$/.test(segment)) return ':token';
      return segment;
    })
    .join('/');
  return normalized.slice(0, 400) || '/';
}

function parseRequest(rawRequest) {
  const text = String(rawRequest || '').trim();
  const normalized = text.replace(/\\"/g, '"');
  let method = '';
  let target = '';
  const match = /^([A-Z]+)\s+(\S+)(?:\s+HTTP\/[\d.]+)?$/.exec(normalized);
  if (match) {
    method = match[1];
    target = match[2];
  } else {
    const parts = normalized.split(/\s+/);
    method = parts[0] || '';
    target = parts[1] || '';
  }
  let pathname = target;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) pathname = new URL(target).pathname;
  } catch { /* оставляем target как есть */ }
  pathname = pathname.split('#')[0].split('?')[0];
  if (!pathname) pathname = '/';
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  pathname = pathname.replace(/\/{2,}/g, '/').slice(0, 500);
  return { method: method.slice(0, 16).toUpperCase(), pathname, pattern: normalizePattern(pathname) };
}

function automationKind(ua) {
  const value = String(ua || '').trim();
  if (SEARCH_BOT_RE.test(value)) return '';
  if (!value || value === '-') return 'empty';
  if (AUTOMATION_UA_RE.test(value)) return 'tool';
  return '';
}

function isSensitivePath(pathname) {
  const decoded = safeDecode(pathname).toLowerCase();
  return SENSITIVE_PATH_RE.test(decoded) || BACKUP_PATH_RE.test(decoded) || TRAVERSAL_RE.test(decoded);
}

/**
 * Разбирает одну строку access-лога. Возвращает null для посторонних строк
 * (например, application-логов) и некорректных дат.
 */
export function parseAccessLine(line) {
  const match = ACCESS_RE.exec(String(line || '').trim());
  if (!match) return null;
  const ts = parseAccessTime(match[2]);
  if (ts === null) return null;
  const ip = match[1] === '-' ? '' : match[1];
  if (!ip) return null;
  const req = parseRequest(match[3]);
  if (!req.pathname) return null;
  const status = Number(match[4]);
  const ua = (match[7] || '').trim();
  return {
    ts, ip, status, ua,
    method: req.method,
    pathname: req.pathname,
    pattern: req.pattern,
    automation: automationKind(ua),
    sensitive: isSensitivePath(req.pathname),
  };
}

function normalizeErrorTemplate(message) {
  return String(message || '')
    .toLowerCase()
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\b\d+(?:[.,]\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

const ERROR_WORD_RE = /\b(?:FATAL|CRITICAL|CRIT|PANIC|SEVERE|ERROR|ERR)\b/i;
const CRITICAL_ERROR_WORD_RE = /\b(?:FATAL|CRITICAL|CRIT|PANIC|SEVERE)\b/i;

/**
 * Ошибки из прикладных логов и nginx error.log:
 *  2026/12/25 16:05:00 [error] ...   или   2026-12-25T16:05:00Z ERROR ...
 * Строки без даты и уровня ошибки не учитываются.
 */
export function parseErrorLogLine(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  let match = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\s+\[(emerg|alert|crit|error|warn|notice|info|debug)\]\s*(.*)$/i.exec(text);
  if (match) {
    const level = match[7].toLowerCase();
    if (!['emerg', 'alert', 'crit', 'error'].includes(level)) return null;
    const ts = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]),
      Number(match[4]), Number(match[5]), Number(match[6])).getTime();
    const message = match[8].trim();
    if (!Number.isFinite(ts) || !message) return null;
    return {
      ts, severity: level === 'error' ? 'error' : 'critical',
      template: normalizeErrorTemplate(message), message: message.slice(0, 500),
    };
  }
  match = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/.exec(text);
  if (!match) return null;
  const rest = match[2];
  if (!ERROR_WORD_RE.test(rest)) return null;
  const ts = Date.parse(match[1].replace(',', '.').replace(' ', 'T'));
  if (!Number.isFinite(ts)) return null;
  return {
    ts, severity: CRITICAL_ERROR_WORD_RE.test(rest) ? 'critical' : 'error',
    template: normalizeErrorTemplate(rest), message: rest.slice(0, 500),
  };
}

function topEntries(map, limit = 5) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([path, count]) => ({ path: path.slice(0, 500), count }));
}

function topValue(map) {
  const first = [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return first ? first[0] : '';
}

function newIpState() {
  return {
    events: 0, firstTs: null, lastTs: null,
    notFound: 0, notFoundFirst: null, notFoundLast: null, notFoundPaths: new Map(),
    paths: new Map(), patterns: new Map(), automated: 0, emptyUa: 0, toolUas: new Map(),
    sensitive: 0, sensitiveFirst: null, sensitiveLast: null, sensitivePaths: new Map(),
  };
}

/**
 * Анализирует строки access-лога и возвращает найденные аномалии.
 * Один и тот же временной бакет при повторном сканировании даёт одинаковые
 * dedupKey — сканер обновит запись, а не создаст дубликат.
 */
export function analyzeAccessLines(lines, {
  sourceId = null,
  windowMs = ANOMALY_DEFAULTS.windowMs,
  lookbackMs = ANOMALY_DEFAULTS.lookbackMs,
} = {}) {
  const parsed = [];
  const errorEvents = [];
  for (const line of lines || []) {
    const event = parseAccessLine(line);
    if (event) parsed.push(event);
    else {
      const errorEvent = parseErrorLogLine(line);
      if (errorEvent) errorEvents.push(errorEvent);
    }
  }
  if (parsed.length === 0 && errorEvents.length === 0) return [];
  const latest = Math.max(...parsed.map((event) => event.ts), ...errorEvents.map((event) => event.ts));
  const cutoff = latest - lookbackMs;
  const events = parsed.filter((event) => event.ts > cutoff).sort((a, b) => a.ts - b.ts);
  const recentErrors = errorEvents.filter((event) => event.ts > cutoff).sort((a, b) => a.ts - b.ts);
  if (events.length === 0 && recentErrors.length === 0) return [];

  const buckets = new Map();
  for (const event of events) {
    const bucketStart = Math.floor(event.ts / windowMs) * windowMs;
    let bucket = buckets.get(bucketStart);
    if (!bucket) {
      bucket = {
        start: bucketStart, end: bucketStart + windowMs - 1, events: 0, error5xx: 0,
        errorFirst: null, errorLast: null, errorPaths: new Map(), ips: new Map(),
      };
      buckets.set(bucketStart, bucket);
    }
    bucket.events += 1;
    let state = bucket.ips.get(event.ip);
    if (!state) {
      state = newIpState();
      bucket.ips.set(event.ip, state);
    }
    state.events += 1;
    if (state.firstTs === null || event.ts < state.firstTs) state.firstTs = event.ts;
    if (state.lastTs === null || event.ts > state.lastTs) state.lastTs = event.ts;
    state.paths.set(event.pathname, (state.paths.get(event.pathname) || 0) + 1);

    const patternKey = `${event.method} ${event.pattern}`;
    let pattern = state.patterns.get(patternKey);
    if (!pattern) {
      pattern = { method: event.method, pattern: event.pattern, count: 0, firstTs: null, lastTs: null };
      state.patterns.set(patternKey, pattern);
    }
    pattern.count += 1;
    if (pattern.firstTs === null || event.ts < pattern.firstTs) pattern.firstTs = event.ts;
    if (pattern.lastTs === null || event.ts > pattern.lastTs) pattern.lastTs = event.ts;

    if (event.status === 404 || event.status === 410) {
      state.notFound += 1;
      state.notFoundPaths.set(event.pathname, (state.notFoundPaths.get(event.pathname) || 0) + 1);
      if (state.notFoundFirst === null || event.ts < state.notFoundFirst) state.notFoundFirst = event.ts;
      if (state.notFoundLast === null || event.ts > state.notFoundLast) state.notFoundLast = event.ts;
    }
    if (event.automation === 'tool') {
      state.automated += 1;
      state.toolUas.set(event.ua.slice(0, 200), (state.toolUas.get(event.ua.slice(0, 200)) || 0) + 1);
    } else if (event.automation === 'empty') {
      state.emptyUa += 1;
    }
    if (event.sensitive) {
      state.sensitive += 1;
      state.sensitivePaths.set(event.pathname, (state.sensitivePaths.get(event.pathname) || 0) + 1);
      if (state.sensitiveFirst === null || event.ts < state.sensitiveFirst) state.sensitiveFirst = event.ts;
      if (state.sensitiveLast === null || event.ts > state.sensitiveLast) state.sensitiveLast = event.ts;
    }
    if (event.status >= 500) {
      bucket.error5xx += 1;
      bucket.errorPaths.set(event.pathname, (bucket.errorPaths.get(event.pathname) || 0) + 1);
      if (bucket.errorFirst === null || event.ts < bucket.errorFirst) bucket.errorFirst = event.ts;
      if (bucket.errorLast === null || event.ts > bucket.errorLast) bucket.errorLast = event.ts;
    }
  }

  const findings = [];
  const sourceKey = sourceId ?? 0;
  function add({ kind, severity, ip = '', method = '', path = '', bucket, firstSeen, lastSeen, count, title, description, details, detailKey }) {
    findings.push({
      kind, severity, ip, method, path,
      bucketStart: bucket.start, bucketEnd: bucket.end,
      firstSeen, lastSeen, count, title, description, details,
      dedupKey: `${sourceKey}:${kind}:${bucket.start}:${detailKey}`,
    });
  }

  for (const bucket of [...buckets.values()].sort((a, b) => a.start - b.start)) {
    for (const [ip, state] of bucket.ips.entries()) {
      const total = state.events;
      const nf = state.notFound;
      if (nf > 0) {
        const ratio = nf / total;
        if ((nf >= ANOMALY_THRESHOLDS.notFoundMin && ratio >= ANOMALY_THRESHOLDS.notFoundRatio) || nf >= ANOMALY_THRESHOLDS.notFoundHardMin) {
          add({
            kind: 'not_found_scan',
            severity: nf >= ANOMALY_THRESHOLDS.notFoundCritical
              || (nf >= 30 && ratio >= ANOMALY_THRESHOLDS.notFoundCriticalRatio) ? 'critical' : 'warning',
            ip, path: topEntries(state.notFoundPaths, 1)[0]?.path || '',
            bucket, firstSeen: state.notFoundFirst, lastSeen: state.notFoundLast, count: nf,
            title: 'Перебор несуществующих страниц',
            description: `За 5 минут с адреса ${ip} — ${nf} ответов 404/410 из ${total} запросов (${percentText(ratio * 100)}). Похоже на сканирование сайта.`,
            details: { totalRequests: total, notFound: nf, ratio: round(ratio * 100, 1), topPaths: topEntries(state.notFoundPaths) },
            detailKey: ip,
          });
        }
      }

      const repeated = [...state.patterns.values()]
        .filter((pattern) => pattern.count >= ANOMALY_THRESHOLDS.repeatedMin && pattern.pattern)
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
      for (const pattern of repeated) {
        add({
          kind: 'repeated_requests',
          severity: pattern.count >= ANOMALY_THRESHOLDS.repeatedCritical ? 'critical' : 'warning',
          ip, method: pattern.method, path: pattern.pattern,
          bucket, firstSeen: pattern.firstTs, lastSeen: pattern.lastTs, count: pattern.count,
          title: 'Однотипные запросы с одного IP',
          description: `${pattern.count} запросов с адреса ${ip} по шаблону ${pattern.pattern}${pattern.method ? ` (${pattern.method})` : ''} за 5 минут.`,
          details: { requests: pattern.count, totalRequests: total, pattern: pattern.pattern, method: pattern.method },
          detailKey: `${ip}|${pattern.method}|${pattern.pattern}`,
        });
      }

      const autoTotal = state.automated + state.emptyUa;
      const autoThreshold = Math.max(
        ANOMALY_THRESHOLDS.crawlerMinAutomated,
        Math.ceil(total * ANOMALY_THRESHOLDS.crawlerAutomatedShare),
      );
      if (total >= ANOMALY_THRESHOLDS.crawlerMinRequests
        && state.paths.size >= ANOMALY_THRESHOLDS.crawlerMinPaths
        && autoTotal >= autoThreshold) {
        const topUa = topValue(state.toolUas);
        const topPath = topEntries(state.paths, 1)[0]?.path || '';
        const uaText = topUa ? ` (${topUa})` : (state.emptyUa > 0 ? ' (пустой User-Agent)' : '');
        add({
          kind: 'crawler_signature',
          severity: total >= ANOMALY_THRESHOLDS.crawlerCriticalRequests && state.paths.size >= ANOMALY_THRESHOLDS.crawlerCriticalPaths ? 'critical' : 'warning',
          ip, path: topPath, bucket, firstSeen: state.firstTs, lastSeen: state.lastTs, count: total,
          title: 'Признаки автоматического обхода',
          description: `За 5 минут с адреса ${ip} — ${total} запросов к ${state.paths.size} разным адресам; ${autoTotal} с признаками автоматизированного клиента${uaText}.`,
          details: {
            requests: total, distinctPaths: state.paths.size, automatedRequests: autoTotal,
            userAgent: topUa || (state.emptyUa > 0 ? '(пустой)' : ''), topPaths: topEntries(state.paths),
          },
          detailKey: ip,
        });
      }

      if (total >= ANOMALY_THRESHOLDS.floodMin) {
        add({
          kind: 'request_flood',
          severity: total >= ANOMALY_THRESHOLDS.floodCritical ? 'critical' : 'warning',
          ip, path: topEntries(state.paths, 1)[0]?.path || '',
          bucket, firstSeen: state.firstTs, lastSeen: state.lastTs, count: total,
          title: 'Всплеск запросов с одного IP',
          description: `За 5 минут с адреса ${ip} — ${total} запросов (${round(total / 5, 1)} в минуту, ${state.paths.size} разных путей).`,
          details: {
            requests: total, perMinute: round(total / 5, 1),
            distinctPaths: state.paths.size, topPaths: topEntries(state.paths),
          },
          detailKey: ip,
        });
      }

      if (state.sensitive > 0) {
        const paths = topEntries(state.sensitivePaths, 3);
        add({
          kind: 'sensitive_paths',
          severity: state.sensitive >= 3 ? 'critical' : 'warning',
          ip, path: paths[0]?.path || '',
          bucket, firstSeen: state.sensitiveFirst, lastSeen: state.sensitiveLast, count: state.sensitive,
          title: 'Запросы к чувствительным путям',
          description: `За 5 минут с адреса ${ip} — ${state.sensitive} обращений к служебным или скрытым путям: ${paths.map((item) => item.path).join(', ')}.`,
          details: {
            events: state.sensitive, totalRequests: total,
            topPaths: topEntries(state.sensitivePaths),
          },
          detailKey: ip,
        });
      }
    }

    const error5xx = bucket.error5xx;
    const ratio = bucket.events > 0 ? error5xx / bucket.events : 0;
    if (error5xx >= ANOMALY_THRESHOLDS.serverErrorMin
      && (ratio >= ANOMALY_THRESHOLDS.serverErrorRatio || error5xx >= ANOMALY_THRESHOLDS.serverErrorHardMin)) {
      add({
        kind: 'server_error_spike',
        severity: 'critical',
        path: topEntries(bucket.errorPaths, 1)[0]?.path || '',
        bucket, firstSeen: bucket.errorFirst, lastSeen: bucket.errorLast, count: error5xx,
        title: 'Всплеск ошибок 5xx',
        description: `За 5 минут ${error5xx} из ${bucket.events} запросов завершились ошибкой 5xx (${percentText(ratio * 100)}).`,
        details: {
          totalRequests: bucket.events, errors5xx: error5xx, ratio: round(ratio * 100, 1),
          topPaths: topEntries(bucket.errorPaths),
        },
        detailKey: 'all',
      });
    }
  }

  const errorBuckets = new Map();
  for (const event of recentErrors) {
    const bucketStart = Math.floor(event.ts / windowMs) * windowMs;
    let bucket = errorBuckets.get(bucketStart);
    if (!bucket) {
      bucket = {
        start: bucketStart, end: bucketStart + windowMs - 1, events: 0, criticalEvents: 0,
        firstTs: null, lastTs: null, templates: new Map(),
      };
      errorBuckets.set(bucketStart, bucket);
    }
    bucket.events += 1;
    if (event.severity === 'critical') bucket.criticalEvents += 1;
    if (bucket.firstTs === null || event.ts < bucket.firstTs) bucket.firstTs = event.ts;
    if (bucket.lastTs === null || event.ts > bucket.lastTs) bucket.lastTs = event.ts;
    let template = bucket.templates.get(event.template);
    if (!template) {
      template = { count: 0, firstTs: null, lastTs: null };
      bucket.templates.set(event.template, template);
    }
    template.count += 1;
    if (template.firstTs === null || event.ts < template.firstTs) template.firstTs = event.ts;
    if (template.lastTs === null || event.ts > template.lastTs) template.lastTs = event.ts;
  }
  for (const bucket of [...errorBuckets.values()].sort((a, b) => a.start - b.start)) {
    if (bucket.events >= ANOMALY_THRESHOLDS.errorSpikeMin) {
      add({
        kind: 'log_error_spike',
        severity: bucket.events >= ANOMALY_THRESHOLDS.errorSpikeCritical ? 'critical' : 'warning',
        bucket, firstSeen: bucket.firstTs, lastSeen: bucket.lastTs, count: bucket.events,
        title: 'Всплеск ошибок в журнале',
        description: `За 5 минут в журнале ${bucket.events} ошибок${bucket.criticalEvents ? `, из них ${bucket.criticalEvents} критических` : ''} (${bucket.templates.size} разных сообщений).`,
        details: {
          errors: bucket.events, criticalEvents: bucket.criticalEvents,
          uniqueMessages: bucket.templates.size, topPatterns: topEntries(bucket.templates),
        },
        detailKey: 'all',
      });
    }
    const repeatedErrors = [...bucket.templates.entries()]
      .filter(([, info]) => info.count >= ANOMALY_THRESHOLDS.repeatedErrorMin)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 5);
    for (const [template, info] of repeatedErrors) {
      add({
        kind: 'repeated_log_errors',
        severity: info.count >= ANOMALY_THRESHOLDS.repeatedErrorCritical ? 'critical' : 'warning',
        bucket, firstSeen: info.firstTs, lastSeen: info.lastTs, count: info.count,
        title: 'Повторяющаяся ошибка в журнале',
        description: `Одна и та же ошибка повторилась ${info.count} раз за 5 минут: ${template.slice(0, 220)}`,
        details: { occurrences: info.count, totalErrors: bucket.events, template: template.slice(0, 300) },
        detailKey: template,
      });
    }
  }

  return findings.sort((a, b) => a.bucketStart - b.bucketStart
    || a.kind.localeCompare(b.kind)
    || a.ip.localeCompare(b.ip)
    || a.path.localeCompare(b.path));
}

/**
 * Считает ВСЕ запросы access-лога по IP в 5-минутных корзинах (а не только
 * аномальные). Нужно для блока «ТОП-20 IP по запросам».
 */
export function countAccessRequestsByIp(lines, {
  windowMs = ANOMALY_DEFAULTS.windowMs,
  lookbackMs = ANOMALY_DEFAULTS.lookbackMs,
} = {}) {
  const events = [];
  for (const line of lines || []) {
    const event = parseAccessLine(line);
    if (event) events.push(event);
  }
  if (events.length === 0) return [];
  const latest = Math.max(...events.map((event) => event.ts));
  const cutoff = latest - lookbackMs;
  const counts = new Map();
  for (const event of events) {
    if (event.ts <= cutoff) continue;
    const bucketStart = Math.floor(event.ts / windowMs) * windowMs;
    const key = `${bucketStart}|${event.ip}`;
    let item = counts.get(key);
    if (!item) {
      item = { bucketStart, ip: event.ip, requests: 0, firstSeen: event.ts, lastSeen: event.ts };
      counts.set(key, item);
    }
    item.requests += 1;
    if (event.ts < item.firstSeen) item.firstSeen = event.ts;
    if (event.ts > item.lastSeen) item.lastSeen = event.ts;
  }
  return [...counts.values()].sort((a, b) => a.bucketStart - b.bucketStart || a.ip.localeCompare(b.ip));
}

function parseDetails(raw) {
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function anomalyRow(row) {
  return {
    id: row.id,
    sourceId: row.source_id,
    serverId: row.server_id,
    sourceName: row.source_name,
    serverName: row.server_name,
    kind: row.kind,
    severity: row.severity,
    ip: row.ip,
    method: row.method,
    path: row.path,
    bucketStart: row.bucket_start,
    bucketEnd: row.bucket_end,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    count: row.count,
    title: row.title,
    description: row.description,
    details: parseDetails(row.details),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listAnomalies(db, {
  range = '24h', kind = '', severity = '', sourceId = null, serverId = null,
  q = '', limit = 50, offset = 0,
} = {}) {
  if (!Object.prototype.hasOwnProperty.call(ANOMALY_RANGES, range)) {
    throw new HttpError(400, 'Неизвестный период журнала аномалий');
  }
  if (severity && !['warning', 'critical'].includes(severity)) {
    throw new HttpError(400, 'Неизвестный уровень важности аномалии');
  }
  const safeLimit = Math.min(200, Math.max(1, Number.parseInt(String(limit), 10) || 50));
  const safeOffset = Math.min(1_000_000, Math.max(0, Number.parseInt(String(offset), 10) || 0));
  const where = [];
  const params = [];
  if (ANOMALY_RANGES[range] !== null) {
    where.push('last_seen >= ?');
    params.push(Date.now() - ANOMALY_RANGES[range]);
  }
  if (kind) { where.push('kind = ?'); params.push(String(kind)); }
  if (severity) { where.push('severity = ?'); params.push(severity); }
  if (sourceId !== null && sourceId !== undefined) { where.push('source_id = ?'); params.push(Number(sourceId)); }
  if (serverId !== null && serverId !== undefined) { where.push('server_id = ?'); params.push(Number(serverId)); }
  const query = String(q || '').trim().toLowerCase().slice(0, 200);
  if (query) {
    const fields = ['ip', 'path', 'title', 'description', 'source_name', 'server_name', 'kind'];
    where.push(`(${fields.map((field) => `instr(lower(${field}), ?) > 0`).join(' OR ')})`);
    for (let i = 0; i < fields.length; i += 1) params.push(query);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM log_anomalies ${whereSql}`).get(...params).n);
  const bySeverity = db.prepare(`SELECT severity, COUNT(*) AS n FROM log_anomalies ${whereSql} GROUP BY severity`).all(...params);
  const critical = Number(bySeverity.find((row) => row.severity === 'critical')?.n || 0);
  const warning = Number(bySeverity.find((row) => row.severity === 'warning')?.n || 0);
  const monitoredSources = Number(db.prepare("SELECT COUNT(*) AS n FROM log_sources WHERE kind = 'file' AND monitor_enabled = 1").get().n);
  const rows = db.prepare(`
    SELECT * FROM log_anomalies ${whereSql}
    ORDER BY last_seen DESC, id DESC LIMIT ? OFFSET ?
  `).all(...params, safeLimit, safeOffset);
  return {
    anomalies: rows.map(anomalyRow),
    total,
    limit: safeLimit,
    offset: safeOffset,
    summary: { total, critical, warning, monitoredSources },
  };
}

export function listTopIps(db, {
  range = '24h', sourceId = null, serverId = null, limit = 20,
} = {}) {
  if (!Object.prototype.hasOwnProperty.call(ANOMALY_RANGES, range)) {
    throw new HttpError(400, 'Неизвестный период журнала аномалий');
  }
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(String(limit), 10) || 20));
  const where = [];
  const params = [];
  if (ANOMALY_RANGES[range] !== null) {
    where.push('i.bucket_start >= ?');
    params.push(Date.now() - ANOMALY_RANGES[range]);
  }
  if (sourceId !== null && sourceId !== undefined) { where.push('i.source_id = ?'); params.push(Number(sourceId)); }
  if (serverId !== null && serverId !== undefined) { where.push('i.server_id = ?'); params.push(Number(serverId)); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT i.ip, SUM(i.requests) AS requests, g.country_code AS country_code
    FROM log_ip_counts i
    LEFT JOIN geoip_cache g ON g.ip = i.ip
    ${whereSql}
    GROUP BY i.ip
    ORDER BY requests DESC, i.ip ASC
    LIMIT ?
  `).all(...params, safeLimit);
  return rows.map((row) => {
    const code = row.country_code ? String(row.country_code).toUpperCase() : null;
    return {
      ip: row.ip,
      requests: Number(row.requests) || 0,
      countryCode: code,
      countryName: code ? countryNameForCode(code) : null,
    };
  });
}

/**
 * Фоновый сканер. Хранит агрегированные срабатывания в log_anomalies;
 * при повторном сканировании того же окна обновляет запись по dedup_key.
 */
export function createLogAnomalyScanner({ config, db, hub, logger = console }) {
  const windowMs = (config.logAnomalyWindowSec || 300) * 1000;
  const lookbackMs = (config.logAnomalyLookbackSec || 1800) * 1000;
  const intervalMs = config.logAnomalyIntervalMs || 20_000;
  const lastErrors = new Map();
  const geo = createGeoIpEnricher({ db, enabled: config.geoipEnabled !== false, logger });
  let timer = null;
  let startupTimer = null;
  let scanPromise = null;
  let stopped = false;

  const selectSource = db.prepare(`
    SELECT l.id, l.name, l.path, l.kind, l.monitor_enabled, l.server_id,
           s.name AS server_name, s.agent_url, s.agent_token_enc, s.enabled AS server_enabled
    FROM log_sources l JOIN servers s ON s.id = l.server_id
    WHERE l.id = ? AND l.kind = 'file' AND l.monitor_enabled = 1 AND s.enabled = 1
  `);
  const listSources = db.prepare(`
    SELECT l.id, l.name, l.path, l.kind, l.monitor_enabled, l.server_id,
           s.name AS server_name, s.agent_url, s.agent_token_enc, s.enabled AS server_enabled
    FROM log_sources l JOIN servers s ON s.id = l.server_id
    WHERE l.kind = 'file' AND l.monitor_enabled = 1 AND s.enabled = 1
    ORDER BY l.id
  `);
  const existingStmt = db.prepare(`
    SELECT id, count, first_seen, last_seen, severity, title, description, details
    FROM log_anomalies WHERE dedup_key = ?
  `);
  const upsert = db.prepare(`
    INSERT INTO log_anomalies (
      source_id, server_id, source_name, server_name, kind, severity, ip, method, path,
      bucket_start, bucket_end, first_seen, last_seen, count, title, description, details,
      dedup_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(dedup_key) DO UPDATE SET
      source_id = excluded.source_id,
      server_id = excluded.server_id,
      source_name = excluded.source_name,
      server_name = excluded.server_name,
      kind = excluded.kind,
      severity = excluded.severity,
      ip = excluded.ip,
      method = excluded.method,
      path = excluded.path,
      bucket_start = excluded.bucket_start,
      bucket_end = excluded.bucket_end,
      first_seen = MIN(first_seen, excluded.first_seen),
      last_seen = MAX(last_seen, excluded.last_seen),
      count = excluded.count,
      title = excluded.title,
      description = excluded.description,
      details = excluded.details,
      updated_at = excluded.updated_at
  `);
  const existingIpStmt = db.prepare(`
    SELECT requests, first_seen, last_seen FROM log_ip_counts
    WHERE source_id = ? AND bucket_start = ? AND ip = ?
  `);
  const upsertIpStmt = db.prepare(`
    INSERT INTO log_ip_counts (source_id, server_id, bucket_start, ip, requests, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_id, bucket_start, ip) DO UPDATE SET
      server_id = excluded.server_id,
      requests = excluded.requests,
      first_seen = MIN(first_seen, excluded.first_seen),
      last_seen = MAX(last_seen, excluded.last_seen)
  `);

  function triggerGeo() {
    if (config.geoipEnabled === false) return;
    void geo.enrichPending({ limit: 20 }).then((updated) => {
      if (updated > 0) hub?.broadcast({ type: 'anomalies' });
    }).catch((err) => logger.warn?.('[Маяк:геолокация]', err));
  }

  function saveFinding(source, finding) {
    const now = Date.now();
    const details = JSON.stringify(finding.details || {});
    const existing = existingStmt.get(finding.dedupKey);
    const changed = !existing
      || existing.count !== finding.count
      || existing.first_seen !== finding.firstSeen
      || existing.last_seen !== finding.lastSeen
      || existing.severity !== finding.severity
      || existing.title !== finding.title
      || existing.description !== finding.description
      || existing.details !== details;
    if (!changed) return false;
    upsert.run(
      source.id, source.server_id, source.name, source.server_name, finding.kind, finding.severity,
      finding.ip || '', finding.method || '', finding.path || '',
      finding.bucketStart, finding.bucketEnd, finding.firstSeen, finding.lastSeen, finding.count,
      finding.title, finding.description, details, finding.dedupKey, now, now,
    );
    return true;
  }

  async function scanSource(source) {
    const data = await callAgent(source, '/v1/logs/read', {
      config,
      query: { path: source.path, limit: 2000 },
      timeoutMs: Math.max(15_000, config.agentTimeoutMs || 0),
      maxBytes: 4_000_000,
    });
    const findings = analyzeAccessLines(data.lines || [], { sourceId: source.id, windowMs, lookbackMs });
    let changed = 0;
    for (const finding of findings) {
      if (saveFinding(source, finding)) changed += 1;
    }
    let ipChanged = 0;
    for (const item of countAccessRequestsByIp(data.lines || [], { windowMs, lookbackMs })) {
      const existing = existingIpStmt.get(source.id, item.bucketStart, item.ip);
      const isChanged = !existing
        || existing.requests !== item.requests
        || existing.first_seen !== item.firstSeen
        || existing.last_seen !== item.lastSeen;
      if (!isChanged) continue;
      upsertIpStmt.run(source.id, source.server_id, item.bucketStart, item.ip, item.requests, item.firstSeen, item.lastSeen);
      ipChanged += 1;
    }
    return { findings: findings.length, changed, ipChanged };
  }

  async function scanSourceById(sourceId) {
    const source = selectSource.get(Number(sourceId));
    if (!source) return { findings: 0, changed: 0, ipChanged: 0 };
    try {
      const result = await scanSource(source);
      lastErrors.delete(source.id);
      if (result.changed > 0 || result.ipChanged > 0) hub?.broadcast({ type: 'anomalies', sourceId: source.id });
      triggerGeo();
      return result;
    } catch (err) {
      const message = describeAgentError(err);
      if (lastErrors.get(source.id) !== message) {
        logger.warn?.(`[Маяк:аномалии] ${source.name}: ${message}`);
        lastErrors.set(source.id, message);
      }
      return { findings: 0, changed: 0, ipChanged: 0, error: message };
    }
  }

  async function scanOnce() {
    let changed = 0;
    let findings = 0;
    let ipChanged = 0;
    let sources = 0;
    for (const source of listSources.all()) {
      if (stopped) break;
      sources += 1;
      try {
        const result = await scanSource(source);
        lastErrors.delete(source.id);
        changed += result.changed;
        findings += result.findings;
        ipChanged += result.ipChanged;
      } catch (err) {
        const message = describeAgentError(err);
        if (lastErrors.get(source.id) !== message) {
          logger.warn?.(`[Маяк:аномалии] ${source.name}: ${message}`);
          lastErrors.set(source.id, message);
        }
      }
    }
    return { sources, findings, changed, ipChanged };
  }

  async function scanNow() {
    if (scanPromise) return scanPromise;
    scanPromise = (async () => {
      const result = await scanOnce();
      if (result.changed > 0 || result.ipChanged > 0) hub?.broadcast({ type: 'anomalies' });
      if (result.sources > 0) triggerGeo();
      return result;
    })().finally(() => { scanPromise = null; });
    return scanPromise;
  }

  function start() {
    if (timer) return;
    stopped = false;
    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (!stopped) void scanNow().catch((err) => logger.warn?.('[Маяк:аномалии]', err));
    }, 1200);
    startupTimer.unref?.();
    timer = setInterval(() => {
      if (!stopped) void scanNow().catch((err) => logger.warn?.('[Маяк:аномалии]', err));
    }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
  }

  return { start, stop, scanNow, scanSourceById };
}
