import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { encryptSecret } from './crypto.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS servers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  agent_url TEXT NOT NULL,
  agent_token_enc TEXT NOT NULL,
  is_local INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_attempt_at INTEGER,
  online INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_latency_ms REAL,
  info_json TEXT
);

CREATE TABLE IF NOT EXISTS samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_samples_server_ts ON samples(server_id, ts);

CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 60,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  next_check_at INTEGER NOT NULL DEFAULT 0,
  last_check_at INTEGER,
  ok INTEGER,
  http_status INTEGER,
  response_ms REAL,
  tcp_ms REAL,
  error TEXT,
  final_url TEXT,
  server_header TEXT,
  tls_json TEXT,
  domain_json TEXT
);

CREATE TABLE IF NOT EXISTS site_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  http_status INTEGER,
  response_ms REAL,
  tcp_ms REAL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_site_checks_site_ts ON site_checks(site_id, ts);

CREATE TABLE IF NOT EXISTS domain_cache (
  domain TEXT PRIMARY KEY,
  expires_at INTEGER,
  checked_at INTEGER NOT NULL,
  error TEXT
);

CREATE TABLE IF NOT EXISTS log_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'dir')),
  created_at INTEGER NOT NULL,
  monitor_enabled INTEGER NOT NULL DEFAULT 0,
  UNIQUE (server_id, path)
);

CREATE TABLE IF NOT EXISTS log_anomalies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER REFERENCES log_sources(id) ON DELETE SET NULL,
  server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL,
  source_name TEXT NOT NULL,
  server_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  ip TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  bucket_start INTEGER NOT NULL,
  bucket_end INTEGER NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '{}',
  dedup_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_log_anomalies_last_seen ON log_anomalies(last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_log_anomalies_source_last ON log_anomalies(source_id, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_log_anomalies_kind_last ON log_anomalies(kind, last_seen DESC);

CREATE TABLE IF NOT EXISTS log_ip_counts (
  source_id INTEGER NOT NULL REFERENCES log_sources(id) ON DELETE CASCADE,
  server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL,
  bucket_start INTEGER NOT NULL,
  ip TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (source_id, bucket_start, ip)
);
CREATE INDEX IF NOT EXISTS idx_log_ip_counts_bucket ON log_ip_counts(bucket_start);
CREATE INDEX IF NOT EXISTS idx_log_ip_counts_ip ON log_ip_counts(ip);

CREATE TABLE IF NOT EXISTS geoip_cache (
  ip TEXT PRIMARY KEY,
  country_code TEXT,
  checked_at INTEGER NOT NULL,
  failed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'critical')),
  kind TEXT NOT NULL,
  server_id INTEGER,
  site_id INTEGER,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

export function openDatabase(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  // Миграция существующих баз: в старых log_sources ещё нет переключателя мониторинга.
  const logSourceColumns = db.prepare('PRAGMA table_info(log_sources)').all();
  if (!logSourceColumns.some((column) => column.name === 'monitor_enabled')) {
    db.exec('ALTER TABLE log_sources ADD COLUMN monitor_enabled INTEGER NOT NULL DEFAULT 0');
  }
  return db;
}

/**
 * В режиме all панель и локальный агент живут в одном процессе. Запись
 * «Этот сервер» всегда указывает на актуальные локальные URL и токен.
 */
export function ensureLocalServer(db, { config, agentUrl }) {
  const encryptedToken = encryptSecret(config.agentToken, config.appSecret);
  const existing = db.prepare('SELECT id FROM servers WHERE is_local = 1 ORDER BY id LIMIT 1').get();
  if (existing) {
    db.prepare('UPDATE servers SET agent_url = ?, agent_token_enc = ? WHERE id = ?')
      .run(agentUrl, encryptedToken, existing.id);
    return Number(existing.id);
  }
  const result = db.prepare(`
    INSERT INTO servers (name, agent_url, agent_token_enc, is_local, enabled, created_at)
    VALUES (?, ?, ?, 1, 1, ?)
  `).run('Этот сервер', agentUrl, encryptedToken, Date.now());
  return Number(result.lastInsertRowid);
}

export function pruneDatabase(db, config) {
  const now = Date.now();
  const sampleCutoff = now - config.retentionDays * 86_400_000;
  const checkCutoff = sampleCutoff;
  const eventCutoff = now - 30 * 86_400_000;
  db.prepare('DELETE FROM samples WHERE ts < ?').run(sampleCutoff);
  db.prepare('DELETE FROM site_checks WHERE ts < ?').run(checkCutoff);
  db.prepare('DELETE FROM events WHERE ts < ?').run(eventCutoff);
  const anomalyCutoff = now - (config.anomalyRetentionDays || 30) * 86_400_000;
  db.prepare('DELETE FROM log_anomalies WHERE last_seen < ?').run(anomalyCutoff);
  db.prepare('DELETE FROM log_ip_counts WHERE bucket_start < ?').run(anomalyCutoff);
  db.prepare('DELETE FROM geoip_cache WHERE checked_at < ?').run(now - 180 * 86_400_000);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM domain_cache WHERE checked_at < ?').run(now - 45 * 86_400_000);
}
