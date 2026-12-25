import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { domainToASCII } from 'node:url';
import { ROOT_DIR } from './config.js';
import { requestJson } from './http-client.js';

// Небольшой резервный список многоуровневых зон. Полный Public Suffix List
// подхватывается из server/public_suffix_list.dat, если файл присутствует.
const FALLBACK_MULTI_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'co.nz', 'net.nz', 'org.nz',
  'co.za', 'org.za', 'com.br', 'net.br', 'org.br', 'com.cn', 'net.cn', 'org.cn',
  'com.hk', 'com.tw', 'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'or.kr', 'com.tr',
  'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.ua', 'in.ua', 'com.by', 'com.kz',
  'com.ru', 'net.ru', 'org.ru', 'pp.ru', 'msk.ru', 'spb.ru', 'co.il', 'org.il',
  'com.sg', 'com.my', 'co.id', 'co.th', 'co.in', 'net.in', 'org.in', 'com.vn',
  'com.ph', 'com.pk', 'com.eg', 'com.sa', 'co.ae', 'com.pl', 'net.pl', 'org.pl',
  'com.es', 'co.cr', 'com.do', 'com.gt', 'com.sv', 'com.ni', 'com.pa', 'com.uy',
]);

let psl = null;
let pslTried = false;

function normalizeHost(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
}

function toAsciiRule(rule) {
  if (rule.startsWith('!')) return `!${domainToASCII(rule.slice(1)) || rule.slice(1)}`;
  if (rule.startsWith('*.')) return `*.${domainToASCII(rule.slice(2)) || rule.slice(2)}`;
  return domainToASCII(rule) || rule;
}

function loadPsl() {
  if (psl || pslTried) return psl;
  pslTried = true;
  try {
    const text = fs.readFileSync(path.join(ROOT_DIR, 'server', 'public_suffix_list.dat'), 'utf8');
    const exact = new Set();
    const wildcard = new Set();
    const exception = new Set();
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('//')) continue;
      const rule = toAsciiRule(line).toLowerCase();
      if (rule.startsWith('!')) exception.add(rule.slice(1));
      else if (rule.startsWith('*.')) wildcard.add(rule.slice(2));
      else exact.add(rule);
    }
    psl = { exact, wildcard, exception };
  } catch {
    psl = null;
  }
  return psl;
}

/**
 * Возвращает зарегистрированный домен (eTLD+1) для hostname.
 * Для IP-адресов, localhost и имён без зоны возвращает null.
 */
export function getRegistrableDomain(hostname) {
  const host = normalizeHost(hostname);
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null;
  if (net.isIP(host)) return null;
  const ascii = domainToASCII(host);
  if (!ascii) return null;
  const labels = ascii.split('.');
  if (labels.length < 2 || labels.some((label) => !label)) return null;

  const rules = loadPsl();
  if (rules) {
    // Исключения: !www.ck означает, что публичный суффикс здесь — ck.
    for (let i = 0; i < labels.length; i += 1) {
      const candidate = labels.slice(i).join('.');
      if (rules.exception.has(candidate)) {
        // Например, !www.ck: публичный суффикс — ck, а www.ck — регистрируемый домен.
        return labels.length - i >= 2 ? labels.slice(i).join('.') : null;
      }
    }
    let suffixStart = -1;
    for (let i = 0; i < labels.length; i += 1) {
      const candidate = labels.slice(i).join('.');
      const parentCandidate = labels.slice(i + 1).join('.');
      if (rules.exact.has(candidate) || (i + 1 < labels.length && rules.wildcard.has(parentCandidate))) {
        if (suffixStart === -1 || i < suffixStart) suffixStart = i;
      }
    }
    if (suffixStart === -1) suffixStart = labels.length - 1; // неявное правило "*"
    if (suffixStart < 1) return null;
    return labels.slice(suffixStart - 1).join('.');
  }

  const lastTwo = labels.slice(-2).join('.');
  if (FALLBACK_MULTI_SUFFIXES.has(lastTwo)) {
    return labels.length >= 3 ? labels.slice(-3).join('.') : null;
  }
  return lastTwo;
}

export function parseRdapExpiry(json) {
  if (!json || typeof json !== 'object') throw new Error('Пустой ответ RDAP');
  const events = Array.isArray(json.events) ? json.events : [];
  let found = null;
  for (const event of events) {
    const action = String(event?.eventAction || '').toLowerCase();
    if (!action.includes('expir')) continue;
    const ms = Date.parse(event.eventDate);
    if (Number.isFinite(ms)) { found = ms; break; }
  }
  if (!found) throw new Error('RDAP не вернул дату окончания домена');
  return {
    expiresAt: found,
    statuses: Array.isArray(json.status) ? json.status.map(String) : [],
  };
}

let bootstrapCache = null;
let bootstrapAt = 0;
let bootstrapFailedAt = 0;

async function getBootstrap(timeoutMs) {
  if (bootstrapCache && Date.now() - bootstrapAt < 24 * 3600_000) return bootstrapCache;
  if (Date.now() - bootstrapFailedAt < 10 * 60_000) return null;
  try {
    const res = await requestJson('https://data.iana.org/rdap/dns.json', {
      timeoutMs: Math.min(timeoutMs, 6000),
      maxBytes: 1_500_000,
      headers: { accept: 'application/rdap+json, application/json' },
    });
    if (res.status !== 200 || !Array.isArray(res.json?.services)) throw new Error(`IANA bootstrap: HTTP ${res.status}`);
    bootstrapCache = res.json.services;
    bootstrapAt = Date.now();
    return bootstrapCache;
  } catch {
    bootstrapFailedAt = Date.now();
    return null;
  }
}

function findBootstrapBase(services, domain) {
  const tld = domain.split('.').pop().toLowerCase();
  for (const service of services || []) {
    const [tlds, urls] = service;
    if (!Array.isArray(tlds) || !Array.isArray(urls)) continue;
    if (!tlds.some((item) => String(item).toLowerCase() === tld)) continue;
    const httpsUrl = urls.find((u) => typeof u === 'string' && u.startsWith('https://')) || urls[0];
    if (typeof httpsUrl === 'string') return httpsUrl.replace(/\/+$/, '') + '/';
  }
  return null;
}

function domainFailure(err) {
  if (err?.code === 'ETIMEDOUT') return 'Сервис проверки домена не ответил вовремя';
  if (err?.code === 'ENOTFOUND') return 'Сервис проверки домена недоступен (DNS)';
  if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET') return 'Сервис проверки домена недоступен';
  return String(err?.message || 'Не удалось получить срок домена').slice(0, 180);
}

// В зонах .ru/.su/.рф публичного RDAP нет; для них сразу используем WHOIS.
const RDAP_SKIP_TLDS = new Set(['ru', 'su', 'xn--p1ai']);
const WHOIS_SERVERS = {
  ru: 'whois.tcinet.ru',
  su: 'whois.tcinet.ru',
  'xn--p1ai': 'whois.tcinet.ru',
  by: 'whois.cctld.by',
  ua: 'whois.ua',
  kz: 'whois.nic.kz',
};

function whoisQuery(server, query, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket;
    let done = false;
    let timer;
    let data = '';
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch { /* noop */ }
      fn(value);
    };
    try {
      socket = net.connect({ host: server, port: 43 });
    } catch (err) {
      return finish(reject, err);
    }
    timer = setTimeout(() => {
      finish(reject, Object.assign(new Error(`WHOIS ${server} не ответил вовремя`), { code: 'ETIMEDOUT' }));
    }, Math.max(500, timeoutMs));
    timer.unref?.();
    socket.setEncoding('utf8');
    socket.once('connect', () => { socket.write(`${query}\r\n`); });
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.length > 512 * 1024) {
        finish(reject, Object.assign(new Error('WHOIS-ответ слишком большой'), { code: 'ETOOLARGE' }));
      }
    });
    socket.once('end', () => finish(resolve, data));
    socket.once('error', (err) => finish(reject, err));
  });
}

/**
 * Разбирает дату продления из ответа WHOIS. Формат полей зависит от реестра,
 * поэтому поддерживаются самые распространённые варианты (включая paid-till
 * для .ru/.su/.рф).
 */
export function parseWhoisExpiry(text) {
  const re = /^(?:paid-till|expiry-date|expiration(?: date)?|registry expiry date|expires(?: on)?|expiry|valid until|renewal-date)\s*:\s*(.+)$/gim;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    const ms = Date.parse(match[1].trim());
    if (Number.isFinite(ms)) return ms;
  }
  throw new Error('WHOIS не вернул дату окончания домена');
}

async function lookupWhoisExpiry(ascii, { timeoutMs }) {
  const tld = ascii.split('.').pop().toLowerCase();
  let server = WHOIS_SERVERS[tld];
  if (!server) {
    let iana = '';
    try {
      iana = await whoisQuery('whois.iana.org', tld, Math.min(timeoutMs, 3500));
    } catch {
      throw new Error('WHOIS-сервер для зоны не найден');
    }
    const refer = /^(?:refer|whois)\s*:\s*(\S+)/im.exec(iana);
    if (!refer) throw new Error('WHOIS-сервер для зоны не найден');
    server = refer[1].trim();
  }
  const remaining = Math.max(800, timeoutMs - (server === WHOIS_SERVERS[tld] ? 0 : 3500));
  const text = await whoisQuery(server, ascii, remaining);
  return { domain: ascii, expiresAt: parseWhoisExpiry(text), statuses: [], source: `whois://${server}` };
}

/**
 * Получает дату окончания домена: RDAP (bootstrap IANA, затем rdap.org), а при
 * недоступности RDAP — WHOIS. Для .ru/.su/.рф RDAP не существует, поэтому
 * используется WHOIS напрямую.
 */
export async function lookupDomainExpiry(domain, { timeoutMs = 10_000 } = {}) {
  const ascii = domainToASCII(domain);
  if (!ascii) throw new Error('Некорректное имя домена');
  const deadline = Date.now() + timeoutMs;
  const tld = ascii.split('.').pop().toLowerCase();
  let lastError = null;
  if (!RDAP_SKIP_TLDS.has(tld)) {
    const candidates = [];
    const bootstrap = await getBootstrap(Math.max(1000, Math.floor(timeoutMs * 0.55)));
    if (bootstrap) {
      const base = findBootstrapBase(bootstrap, ascii);
      if (base) candidates.push(`${base}domain/${encodeURIComponent(ascii)}`);
    }
    candidates.push(`https://rdap.org/domain/${encodeURIComponent(ascii)}`);

    const seen = new Set();
    for (const url of candidates) {
      if (seen.has(url)) continue;
      seen.add(url);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastError = Object.assign(new Error('Сервис RDAP не ответил вовремя'), { code: 'ETIMEDOUT' });
        break;
      }
      try {
        const res = await requestJson(url, {
          timeoutMs: remaining,
          maxBytes: 2_500_000,
          maxRedirects: 4,
          headers: { accept: 'application/rdap+json, application/json' },
        });
        if (res.status !== 200 || !res.json) {
          lastError = new Error(`RDAP вернул HTTP ${res.status}`);
          continue;
        }
        const parsed = parseRdapExpiry(res.json);
        return { domain: ascii, expiresAt: parsed.expiresAt, statuses: parsed.statuses, source: url };
      } catch (err) {
        lastError = err;
      }
    }
  }
  try {
    return await lookupWhoisExpiry(ascii, { timeoutMs: Math.max(1800, deadline - Date.now()) });
  } catch (err) {
    throw err || lastError || new Error('Не удалось получить срок домена');
  }
}

function toDomainInfo(row) {
  return {
    domain: row.domain,
    expiresAt: row.expires_at || null,
    checkedAt: row.checked_at,
    error: row.error || null,
  };
}

/**
 * Возвращает срок домена из кэша или запрашивает RDAP. Ошибка сети не стирает
 * последнюю успешно полученную дату.
 */
export async function resolveDomainExpiry(db, hostname, { config, force = false } = {}) {
  const domain = getRegistrableDomain(hostname);
  if (!domain) return null;
  const now = Date.now();
  const row = db.prepare('SELECT domain, expires_at, checked_at, error FROM domain_cache WHERE domain = ?').get(domain);
  const ttl = config.domainCacheHours * 3600_000;
  const effectiveTtl = row?.error ? Math.min(ttl, 3600_000) : ttl;
  if (row && !force && now - row.checked_at < effectiveTtl) return toDomainInfo(row);

  try {
    const found = await lookupDomainExpiry(domain, { timeoutMs: config.domainTimeoutMs });
    db.prepare(`
      INSERT INTO domain_cache (domain, expires_at, checked_at, error) VALUES (?, ?, ?, NULL)
      ON CONFLICT(domain) DO UPDATE SET expires_at = excluded.expires_at, checked_at = excluded.checked_at, error = NULL
    `).run(domain, found.expiresAt, now);
    return { domain, expiresAt: found.expiresAt, checkedAt: now, error: null };
  } catch (err) {
    const message = domainFailure(err);
    const kept = row?.expires_at || null;
    db.prepare(`
      INSERT INTO domain_cache (domain, expires_at, checked_at, error) VALUES (?, ?, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET expires_at = COALESCE(domain_cache.expires_at, excluded.expires_at),
        checked_at = excluded.checked_at, error = excluded.error
    `).run(domain, kept, now, message);
    return { domain, expiresAt: kept, checkedAt: now, error: message };
  }
}
