import net from 'node:net';

const FAILURE_RETRY_MS = 6 * 3600_000;
let regionNames = null;
try {
  regionNames = new Intl.DisplayNames(['ru'], { type: 'region' });
} catch { /* старые сборки Node без Intl.DisplayNames */ }

function normalizedIp(value) {
  const raw = String(value || '').trim();
  return raw.toLowerCase().startsWith('::ffff:') ? raw.slice(7) : raw;
}

export function isPublicIp(value) {
  const ip = normalizedIp(value);
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    if (a === undefined || b === undefined) return false;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return false;
    if (lower.startsWith('fe80:') || lower.startsWith('ff') || lower.startsWith('fc') || lower.startsWith('fd')) return false;
    if (lower.startsWith('2001:db8:')) return false;
    return true;
  }
  return false;
}

export function countryNameForCode(code) {
  const value = String(code || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(value)) return null;
  try {
    const name = regionNames?.of(value);
    if (name) return name;
  } catch { /* неизвестный регион */ }
  return value;
}

async function readCountryCode(fetchImpl, ip) {
  const timeout = () => AbortSignal.timeout(3500);
  try {
    const res = await fetchImpl(`https://api.country.is/${encodeURIComponent(ip)}`, {
      headers: { accept: 'application/json', 'user-agent': 'Mayak-monitor/0.1' },
      signal: timeout(),
    });
    if (res.ok) {
      const data = await res.json();
      if (typeof data?.country === 'string' && /^[A-Za-z]{2}$/.test(data.country)) return data.country.toUpperCase();
    }
  } catch { /* пробуем резервный сервис */ }
  const res = await fetchImpl(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country_code`, {
    headers: { accept: 'application/json', 'user-agent': 'Mayak-monitor/0.1' },
    signal: timeout(),
  });
  if (!res.ok) throw new Error(`lookup HTTP ${res.status}`);
  const data = await res.json();
  if (data?.success !== false && typeof data?.country_code === 'string' && /^[A-Za-z]{2}$/.test(data.country_code)) {
    return data.country_code.toUpperCase();
  }
  throw new Error('geo lookup did not return a country');
}

/**
 * Ленивое обогащение IP-статистики страной. Результаты кешируются в geoip_cache;
 * приватные адреса не отправляются наружу. При недоступности сервиса попытка
 * повторяется не раньше чем через 6 часов.
 */
export function createGeoIpEnricher({ db, enabled = true, logger = console, fetchImpl = fetch }) {
  let running = null;
  const pendingStmt = db.prepare(`
    SELECT i.ip, SUM(i.requests) AS requests
    FROM log_ip_counts i LEFT JOIN geoip_cache g ON g.ip = i.ip
    WHERE g.ip IS NULL OR (g.failed = 1 AND g.checked_at < ?)
    GROUP BY i.ip ORDER BY requests DESC, i.ip ASC LIMIT ?
  `);
  const saveStmt = db.prepare(`
    INSERT INTO geoip_cache (ip, country_code, checked_at, failed) VALUES (?, ?, ?, ?)
    ON CONFLICT(ip) DO UPDATE SET
      country_code = excluded.country_code,
      checked_at = excluded.checked_at,
      failed = excluded.failed
  `);

  async function enrichPending({ limit = 20 } = {}) {
    if (!enabled) return 0;
    if (running) return running;
    running = (async () => {
      const rows = pendingStmt.all(Date.now() - FAILURE_RETRY_MS, Math.max(1, Math.min(100, Number(limit) || 20)));
      let updated = 0;
      for (const row of rows) {
        const now = Date.now();
        if (!isPublicIp(row.ip)) {
          saveStmt.run(row.ip, null, now, 0);
          continue;
        }
        try {
          const code = await readCountryCode(fetchImpl, normalizedIp(row.ip));
          saveStmt.run(row.ip, code, now, 0);
          updated += 1;
        } catch (err) {
          saveStmt.run(row.ip, null, now, 1);
          logger.warn?.(`[Маяк:геолокация] Не удалось определить страну для ${row.ip}: ${err?.message || err}`);
        }
      }
      return updated;
    })().finally(() => { running = null; });
    return running;
  }

  return { enrichPending };
}
