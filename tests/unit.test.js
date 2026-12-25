import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInside, createLogAccess, isArchivedLogName } from '../server/logs.js';
import {
  encryptSecret, decryptSecret, makePasswordVerifier, safeEqual, randomToken,
} from '../server/crypto.js';
import {
  getRegistrableDomain, parseRdapExpiry, parseWhoisExpiry,
} from '../server/domain.js';
import {
  normalizeAgentUrl, aggregateSampleRows, describeAgentError,
} from '../server/monitoring.js';
import {
  normalizeSiteUrl, siteNameFromUrl,
} from '../server/site-monitor.js';
import { parseNetstatBytes } from '../server/metrics.js';
import { parseGithubRepo } from '../server/config.js';
import {
  analyzeAccessLines, parseAccessLine, parseAccessTime, parseErrorLogLine,
} from '../server/log-anomalies.js';
import { isPublicIp, countryNameForCode, createGeoIpEnricher } from '../server/geoip.js';

test('isInside корректно работает с границами путей', () => {
  const root = path.resolve(os.tmpdir(), 'mayak-root');
  assert.equal(isInside(root, path.join(root, 'a', 'b.log')), true);
  assert.equal(isInside(root, root), true);
  assert.equal(isInside(root, path.join(root, '..', 'other', 'x.log')), false);
  assert.equal(isInside(root, `${root}2${path.sep}x.log`), false);
  if (process.platform === 'win32') {
    assert.equal(isInside('C:\\Logs', 'c:\\logs\\app\\error.log'), true);
    assert.equal(isInside('C:\\Logs', 'C:\\Logs2\\x.log'), false);
  } else {
    assert.equal(isInside('/var/log', '/var/log/nginx/access.log'), true);
    assert.equal(isInside('/var/log', '/var/log2/access.log'), false);
  }
});

test('шифрование токенов обратимо и ловит подмену', () => {
  const secret = 'test-app-secret-0123456789';
  const encrypted = encryptSecret('agent-token-value', secret);
  assert.notEqual(encrypted, 'agent-token-value');
  assert.equal(decryptSecret(encrypted, secret), 'agent-token-value');
  assert.throws(() => decryptSecret(`${encrypted.slice(0, -2)}xx`, secret));
  assert.throws(() => decryptSecret(encrypted, 'other-secret'));
});

test('проверка пароля сравнивает и логин, и пароль', () => {
  const verify = makePasswordVerifier('admin', 'correct horse battery staple');
  assert.equal(verify('admin', 'correct horse battery staple'), true);
  assert.equal(verify('admin', 'wrong'), false);
  assert.equal(verify('root', 'correct horse battery staple'), false);
  assert.equal(verify(null, 'x'), false);
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.ok(randomToken(24).length >= 24);
});

test('RDAP: дата окончания берётся из события expiration', () => {
  const result = parseRdapExpiry({
    events: [
      { eventAction: 'registration', eventDate: '2000-01-01T00:00:00Z' },
      { eventAction: 'last changed', eventDate: '2024-01-01T00:00:00Z' },
      { eventAction: 'expiration', eventDate: '2027-08-15T04:00:00Z' },
    ],
    status: ['client transfer prohibited'],
  });
  assert.equal(result.expiresAt, Date.parse('2027-08-15T04:00:00Z'));
  assert.deepEqual(result.statuses, ['client transfer prohibited']);
  assert.throws(() => parseRdapExpiry({ events: [] }), /дату окончания/);
});

test('WHOIS: дата продления paid-till и другие форматы', () => {
  const ru = [
    'domain:        YA.RU',
    'state:         REGISTERED, DELEGATED, VERIFIED',
    'created:       1997-09-23T09:00:00Z',
    'paid-till:     2027-09-30T21:00:00Z',
    'free-date:     2027-11-01',
  ].join('\n');
  assert.equal(parseWhoisExpiry(ru), Date.parse('2027-09-30T21:00:00Z'));
  assert.equal(parseWhoisExpiry('Registry Expiry Date: 2026-12-31T00:00:00Z\n'), Date.parse('2026-12-31T00:00:00Z'));
  assert.throws(() => parseWhoisExpiry('domain: example.com\nstate: ok\n'), /WHOIS не вернул/);
});

test('регистрируемый домен отбрасывает поддомены и многоуровневые зоны', () => {
  assert.equal(getRegistrableDomain('www.example.com'), 'example.com');
  assert.equal(getRegistrableDomain('a.b.example.co.uk'), 'example.co.uk');
  assert.equal(getRegistrableDomain('shop.example.ru'), 'example.ru');
  assert.equal(getRegistrableDomain('example.рф'), 'example.xn--p1ai');
  assert.equal(getRegistrableDomain('localhost'), null);
  assert.equal(getRegistrableDomain('127.0.0.1'), null);
  assert.equal(getRegistrableDomain('[::1]'), null);
  assert.equal(getRegistrableDomain('example.com.'), 'example.com');
});

test('нормализация адресов сайта и агента', () => {
  assert.equal(normalizeSiteUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeSiteUrl('HTTP://Example.com:8080/path#frag'), 'http://example.com:8080/path');
  assert.throws(() => normalizeSiteUrl('ftp://example.com'), /http/i);
  assert.throws(() => normalizeSiteUrl('https://user:pass@example.com'), /логин/);
  assert.throws(() => normalizeSiteUrl(''), /Укажите/);
  assert.equal(siteNameFromUrl('https://www.example.com/'), 'example.com');
  assert.equal(normalizeAgentUrl('http://127.0.0.1:8788/'), 'http://127.0.0.1:8788');
  assert.equal(normalizeAgentUrl('192.168.1.5:8788'), 'http://192.168.1.5:8788');
  assert.equal(normalizeAgentUrl('https://monitor.example/agent/'), 'https://monitor.example/agent');
  assert.throws(() => normalizeAgentUrl('ftp://host'), /http/);
  assert.throws(() => normalizeAgentUrl('http://user:pass@host:8788'), /логин/);
  assert.throws(() => normalizeAgentUrl('http://host:8788/?x=1'), /query/);
  assert.equal(describeAgentError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'Агент недоступен: соединение отклонено');
});

test('разбор счётчиков netstat -e (ASCII и cp866)', () => {
  const english = parseNetstatBytes(Buffer.from([
    'Interface Statistics',
    '',
    '                           Received            Sent',
    'Bytes                      560819080      2684879540',
    'Unicast packets               22873188        18822884',
  ].join('\r\n'), 'ascii'));
  assert.deepEqual(english, { rx: 560819080, tx: 2684879540 });
  const cp866 = Buffer.concat([
    Buffer.from([0x81, 0xA0, 0xA9, 0xE2]), // «Байт» в cp866
    Buffer.from('                      555682364      2665437208\r\n', 'ascii'),
  ]);
  assert.deepEqual(parseNetstatBytes(cp866), { rx: 555682364, tx: 2665437208 });
  assert.throws(() => parseNetstatBytes(Buffer.from('nothing here', 'ascii')), /Не удалось разобрать/);
});

test('агрегация метрик усредняет точки по интервалам', () => {
  const payload = (cpu, ram) => JSON.stringify({
    cpu: { usage: cpu }, memory: { usagePct: ram },
    disks: [{ usagePct: 40 }, { usagePct: 70 }],
    network: { rxBps: 1000, txBps: 2000 },
  });
  const rows = [
    { ts: 1000, payload: payload(10, 50) },
    { ts: 2000, payload: payload(30, 70) },
    { ts: 70_000, payload: payload(90, 90) },
  ];
  const series = aggregateSampleRows(rows, 60_000);
  assert.equal(series.length, 2);
  assert.equal(series[0].cpu, 20);
  assert.equal(series[0].ramPct, 60);
  assert.equal(series[0].diskPct, 70);
  assert.equal(series[0].rxMbps, 0.008);
  assert.equal(series[0].samples, 2);
  assert.equal(series[1].cpu, 90);
});

test('агрегация сохраняет хронологический порядок независимо от числа точек в интервале', () => {
  const payload = JSON.stringify({ cpu: { usage: 10 }, memory: { usagePct: 20 }, disks: [], network: { rxBps: 0, txBps: 0 } });
  const rows = [
    { ts: 10_000, payload }, { ts: 15_000, payload }, { ts: 20_000, payload }, { ts: 24_000, payload },
    { ts: 61_000, payload },
  ];
  const series = aggregateSampleRows(rows, 60_000);
  assert.equal(series.length, 2);
  assert.ok(series[0].ts < series[1].ts, 'точки должны идти по возрастанию времени');
  assert.equal(series[0].samples, 4);
  assert.equal(series[0].ts, 17_250);
  assert.equal(series[1].samples, 1);
});

test('доступ к логам: лимит строк, хвост файла и защита путей', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mayak-logs-'));
  const root = path.join(base, 'logs');
  fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
  const outside = path.join(base, 'outside.txt');
  fs.writeFileSync(outside, 'secret outside\n', 'utf8');
  const file = path.join(root, 'app.log');
  const content = Array.from({ length: 200 }, (_, i) => `line-${String(i + 1).padStart(3, '0')}: ERROR something happened`).join('\n');
  fs.writeFileSync(file, `${content}\n`, 'utf8');
  fs.writeFileSync(path.join(root, 'nested', 'inner.log'), 'INFO inner\n', 'utf8');
  const access = createLogAccess({ logRoots: [root], logMaxBytes: 2 * 1024 * 1024 });

  try {
    const stat = await access.stat(file);
    assert.equal(stat.kind, 'file');
    assert.equal(stat.path, fs.realpathSync.native(file));
    assert.equal((await access.stat(root)).kind, 'dir');

    const tail = await access.read(file, { limit: 5 });
    assert.deepEqual(tail.lines, [
      'line-196: ERROR something happened', 'line-197: ERROR something happened',
      'line-198: ERROR something happened', 'line-199: ERROR something happened',
      'line-200: ERROR something happened',
    ]);
    assert.equal(tail.size, fs.statSync(file).size);
    assert.equal(tail.linesLimited, true);

    const bigLines = Array.from({ length: 3000 }, (_, i) => `${i} ${'x'.repeat(120)}`).join('\n');
    const bigFile = path.join(root, 'big.log');
    fs.writeFileSync(bigFile, bigLines, 'utf8');
    const bigTail = await access.read(bigFile, { limit: 10, maxBytes: 65_536 });
    assert.equal(bigTail.truncated, true);
    assert.equal(bigTail.lines.length, 10);
    assert.match(bigTail.lines[9], /^2999 /);

    const listing = await access.browse('');
    assert.equal(listing.path, fs.realpathSync.native(root));
    assert.equal(listing.parent, null);
    assert.deepEqual(listing.entries.map((e) => e.name), ['nested', 'app.log', 'big.log']);
    const nested = await access.browse(path.join(root, 'nested'));
    assert.equal(nested.parent, fs.realpathSync.native(root));
    assert.equal(nested.entries[0].name, 'inner.log');

    await assert.rejects(() => access.read(outside), (err) => err.status === 403);
    await assert.rejects(() => access.read(path.join(root, '..', 'outside.txt')), (err) => err.status === 403);
    await assert.rejects(() => access.read(outside, { within: root }), (err) => err.status === 403);
    await assert.rejects(() => access.browse(path.join(root, '..')), (err) => err.status === 403);
    await assert.rejects(() => access.read(root), (err) => err.status === 400);
    await assert.rejects(() => access.stat(path.join(root, 'missing.log')), (err) => err.status === 404);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('GitHub-репозиторий распознаётся из owner/repo, HTTPS и SSH-ссылок', () => {
  assert.equal(parseGithubRepo('acme/mayak'), 'acme/mayak');
  assert.equal(parseGithubRepo('https://github.com/acme/mayak'), 'acme/mayak');
  assert.equal(parseGithubRepo('https://github.com/acme/mayak.git'), 'acme/mayak');
  assert.equal(parseGithubRepo('git@github.com:acme/mayak.git'), 'acme/mayak');
  assert.equal(parseGithubRepo('ssh://git@github.com/acme/mayak.git'), 'acme/mayak');
  assert.equal(parseGithubRepo('https://gitlab.com/acme/mayak'), null);
  assert.equal(parseGithubRepo('acme'), null);
  assert.equal(parseGithubRepo('acme/mayak/extra'), null);
  assert.equal(parseGithubRepo(''), null);
});

const ACCESS_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function accessLine({
  ip = '203.0.113.10', ts = Date.UTC(2026, 11, 25, 12, 0, 0), method = 'GET', path = '/',
  status = 200, ua = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0',
} = {}) {
  const d = new Date(ts);
  const stamp = `${String(d.getUTCDate()).padStart(2, '0')}/${ACCESS_MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()}`
    + `:${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')} +0000`;
  return `${ip} - - [${stamp}] "${method} ${path} HTTP/1.1" ${status} 128 "-" "${ua}"`;
}

test('Access-лог: разбор строки, часового пояса и признаков', () => {
  assert.equal(parseAccessTime('25/Dec/2026:16:05:00 +0300'), Date.UTC(2026, 11, 25, 13, 5, 0));
  const event = parseAccessLine(
    '203.0.113.5 - - [25/Dec/2026:16:05:00 +0300] "GET /catalog/item/42?x=1 HTTP/1.1" 404 153 "-" "curl/8.5.0"',
  );
  assert.equal(event.ip, '203.0.113.5');
  assert.equal(event.method, 'GET');
  assert.equal(event.pathname, '/catalog/item/42');
  assert.equal(event.pattern, '/catalog/item/:id');
  assert.equal(event.status, 404);
  assert.equal(event.ts, Date.UTC(2026, 11, 25, 13, 5, 0));
  assert.equal(event.automation, 'tool');
  assert.equal(event.sensitive, false);
  assert.equal(parseAccessLine('INFO not an access line'), null);
  assert.equal(parseAccessLine('203.0.113.5 - - [не дата] "GET / HTTP/1.1" 200 1 "-" "-"'), null);
  assert.equal(parseAccessLine('203.0.113.5 - - [25/Dec/2026:16:05:00 +0300] "GET /.env HTTP/1.1" 404 1 "-" "Mozilla/5.0"').sensitive, true);
});

test('Аномалии: перебор 404 запускается по порогу и даёт стабильный dedupKey', () => {
  const t0 = Date.UTC(2026, 11, 25, 12, 0, 0);
  const notFound = Array.from({ length: 15 }, (_, i) => accessLine({
    ts: t0 + i * 1000, ip: '198.51.100.7', path: `/no-such/page-${String.fromCharCode(65 + i)}`, status: 404,
  }));
  const findings = analyzeAccessLines(notFound, { sourceId: 42 });
  const scan = findings.find((item) => item.kind === 'not_found_scan');
  assert.ok(scan);
  assert.equal(scan.ip, '198.51.100.7');
  assert.equal(scan.severity, 'warning');
  assert.equal(scan.count, 15);
  assert.equal(scan.details.totalRequests, 15);
  assert.equal(scan.details.notFound, 15);
  assert.equal(scan.details.ratio, 100);
  assert.ok(scan.dedupKey.startsWith('42:not_found_scan:'));
  const repeatedScan = analyzeAccessLines(notFound, { sourceId: 42 });
  assert.deepEqual(repeatedScan.map((item) => item.dedupKey), findings.map((item) => item.dedupKey));

  const belowThreshold = analyzeAccessLines(notFound.slice(0, 8), { sourceId: 42 });
  assert.equal(belowThreshold.some((item) => item.kind === 'not_found_scan'), false);
  assert.equal(analyzeAccessLines(['INFO start', 'ERROR boom'], { sourceId: 42 }).length, 0);
});

test('Аномалии: однотипные запросы с одного IP', () => {
  const t0 = Date.UTC(2026, 11, 25, 12, 0, 0);
  const lines = Array.from({ length: 22 }, (_, i) => accessLine({
    ts: t0 + i * 3000, ip: '198.51.100.8', path: '/api/status', status: 200,
  }));
  const scan = analyzeAccessLines(lines, { sourceId: 7 }).find((item) => item.kind === 'repeated_requests');
  assert.ok(scan);
  assert.equal(scan.ip, '198.51.100.8');
  assert.equal(scan.count, 22);
  assert.equal(scan.path, '/api/status');
  assert.equal(scan.severity, 'warning');
});

test('Аномалии: признаки парсинга по User-Agent и разнообразию путей', () => {
  const t0 = Date.UTC(2026, 11, 25, 12, 0, 0);
  const lines = Array.from({ length: 25 }, (_, i) => accessLine({
    ts: t0 + i * 2000, ip: '198.51.100.9',
    path: `/catalog/alpha-${String.fromCharCode(97 + i)}`, status: 200, ua: 'python-requests/2.31.0',
  }));
  const scan = analyzeAccessLines(lines, { sourceId: 9 }).find((item) => item.kind === 'crawler_signature');
  assert.ok(scan);
  assert.equal(scan.count, 25);
  assert.equal(scan.details.distinctPaths, 25);
  assert.equal(scan.details.automatedRequests, 25);
  assert.match(scan.details.userAgent, /python-requests/);
});

test('Аномалии: всплеск запросов с IP, чувствительные пути и 5xx', () => {
  const t0 = Date.UTC(2026, 11, 25, 12, 0, 0);
  const floodLines = Array.from({ length: 130 }, (_, i) => accessLine({
    ts: t0 + i * 1000, ip: '198.51.100.15',
    path: `/assets/${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`, status: 200,
  }));
  const flood = analyzeAccessLines(floodLines, { sourceId: 15 }).find((item) => item.kind === 'request_flood');
  assert.ok(flood);
  assert.equal(flood.severity, 'warning');
  assert.equal(flood.count, 130);
  assert.equal(flood.details.perMinute, 26);

  const sensitive = analyzeAccessLines([accessLine({
    ts: t0, ip: '198.51.100.16', path: '/.env', status: 404, ua: 'Mozilla/5.0',
  })], { sourceId: 16 }).find((item) => item.kind === 'sensitive_paths');
  assert.ok(sensitive);
  assert.equal(sensitive.count, 1);
  assert.equal(sensitive.path, '/.env');

  const errors = Array.from({ length: 20 }, (_, i) => accessLine({
    ts: t0 + i * 1000, ip: `198.51.100.${100 + i}`, path: '/api/check', status: 500,
  }));
  const errorSpike = analyzeAccessLines(errors, { sourceId: 17 }).find((item) => item.kind === 'server_error_spike');
  assert.ok(errorSpike);
  assert.equal(errorSpike.severity, 'critical');
  assert.equal(errorSpike.count, 20);
  assert.equal(errorSpike.ip, '');
  assert.equal(errorSpike.details.ratio, 100);
});

test('Аномалии: ошибки прикладного лога и nginx error.log', () => {
  const nginx = parseErrorLogLine('2026/12/25 16:05:00 [error] 123#0: *45 access forbidden by rule, client: 203.0.113.5');
  assert.ok(nginx);
  assert.equal(nginx.severity, 'error');
  assert.match(nginx.template, /<ip>/);
  assert.equal(parseErrorLogLine('2026/12/25 16:05:00 [warn] 123#0: something'), null);
  assert.equal(parseErrorLogLine('2026/12/25 16:05:00 [info] 123#0: started'), null);

  const lines = Array.from({ length: 12 }, (_, i) =>
    `2026-12-25T12:00:${String(i).padStart(2, '0')}Z ERROR database query failed id=123 at 203.0.113.5`);
  const findings = analyzeAccessLines(lines, { sourceId: 5 });
  const spike = findings.find((item) => item.kind === 'log_error_spike');
  assert.ok(spike);
  assert.equal(spike.count, 12);
  assert.equal(spike.severity, 'warning');
  assert.equal(spike.ip, '');
  const repeated = findings.find((item) => item.kind === 'repeated_log_errors');
  assert.ok(repeated);
  assert.equal(repeated.count, 12);
  assert.equal(repeated.details.totalErrors, 12);
  assert.equal(repeated.details.template, 'error database query failed id=<n> at <ip>');
  assert.equal(analyzeAccessLines(lines.slice(0, 4), { sourceId: 5 }).length, 0);
});

test('Архивные логи скрываются, а геоданные не запрашиваются для приватных IP', () => {
  assert.equal(isArchivedLogName('app.log.1.gz'), true);
  assert.equal(isArchivedLogName('nginx.tar.xz'), true);
  assert.equal(isArchivedLogName('ERROR.LOG.ZIP'), true);
  assert.equal(isArchivedLogName('printblog.ru.access.log'), false);
  assert.equal(isArchivedLogName('app.log.1'), false);
  assert.equal(isArchivedLogName(''), false);
  assert.equal(isPublicIp('8.8.8.8'), true);
  assert.equal(isPublicIp('203.0.113.5'), false);
  assert.equal(isPublicIp('198.51.100.7'), false);
  assert.equal(isPublicIp('192.168.1.10'), false);
  assert.equal(isPublicIp('10.0.0.5'), false);
  assert.equal(isPublicIp('127.0.0.1'), false);
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('fe80::1'), false);
  assert.equal(isPublicIp('::ffff:192.168.1.10'), false);
  assert.equal(isPublicIp('not-an-ip'), false);
  assert.match(countryNameForCode('US'), /Штаты/);
  assert.ok(countryNameForCode('RU'));
  assert.equal(countryNameForCode(null), null);
});

test('Геолокация: страна кешируется, приватные IP не отправляются наружу', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE log_ip_counts (
      source_id INTEGER NOT NULL, server_id INTEGER, bucket_start INTEGER NOT NULL,
      ip TEXT NOT NULL, requests INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL
    );
    CREATE TABLE geoip_cache (
      ip TEXT PRIMARY KEY, country_code TEXT, checked_at INTEGER NOT NULL, failed INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO log_ip_counts VALUES (1, 1, 0, '8.8.8.8', 10, 1, 2);
    INSERT INTO log_ip_counts VALUES (1, 1, 0, '192.168.1.5', 3, 1, 2);
  `);
  const calls = [];
  const enricher = createGeoIpEnricher({
    db, enabled: true, logger: { warn() {} },
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({ country: 'US' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    assert.equal(await enricher.enrichPending(), 1);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /8\.8\.8\.8/);
    const rows = db.prepare('SELECT ip, country_code, failed FROM geoip_cache ORDER BY ip').all();
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { ip: '192.168.1.5', country_code: null, failed: 0 },
      { ip: '8.8.8.8', country_code: 'US', failed: 0 },
    ]);
    assert.equal(await enricher.enrichPending(), 0);
    assert.equal(calls.length, 1);
  } finally {
    db.close();
  }
});
