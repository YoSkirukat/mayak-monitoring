import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(SERVER_DIR, '..');

function parseEnvFile(text) {
  const result = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadEnv(envFile = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envFile)) return;
  const parsed = parseEnvFile(fs.readFileSync(envFile, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function positiveInt(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function readOrCreateSecret(file, bytes) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    // файла ещё нет — создадим ниже
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const value = crypto.randomBytes(bytes).toString('base64url');
  fs.writeFileSync(file, `${value}\n`, { mode: 0o600, encoding: 'utf8' });
  return value;
}

function realOrResolved(p) {
  const absolute = path.resolve(p);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Принимает owner/repo, HTTPS- или SSH-адрес GitHub и возвращает owner/repo.
 * Возвращает null, если значение не похоже на репозиторий GitHub.
 */
export function parseGithubRepo(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  const patterns = [
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(value);
    if (!match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') continue;
    return `${match[1]}/${match[2]}`;
  }
  return null;
}

function gitOutput(args) {
  try {
    return execFileSync('git', ['-C', ROOT_DIR, ...args], {
      encoding: 'utf8', timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function githubSettings(env) {
  let repo = null;
  const configuredRepo = String(env.MAYAK_GITHUB_REPO || '').trim();
  if (configuredRepo) {
    repo = parseGithubRepo(configuredRepo);
    if (!repo) throw new Error('MAYAK_GITHUB_REPO должен быть в формате владелец/репозиторий или ссылкой на GitHub.');
  } else if (env.NODE_ENV !== 'test') {
    // Если панель запущена из git-клона, репозиторий определяется по origin.
    repo = parseGithubRepo(gitOutput(['config', '--get', 'remote.origin.url']));
  }

  let branch = 'main';
  const configuredBranch = String(env.MAYAK_GITHUB_BRANCH || '').trim();
  if (configuredBranch) {
    if (!/^[A-Za-z0-9._-]+$/.test(configuredBranch)) throw new Error('MAYAK_GITHUB_BRANCH содержит недопустимые символы.');
    branch = configuredBranch;
  } else if (env.NODE_ENV !== 'test') {
    const detected = gitOutput(['branch', '--show-current']);
    if (/^[A-Za-z0-9._-]+$/.test(detected)) branch = detected;
  }
  return { repo, branch };
}

function parseLogRoots(raw, mode) {
  const entries = String(raw || '')
    .split(path.delimiter)
    .map((v) => v.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    if (mode === 'panel') return [];
    if (mode === 'agent') {
      throw new Error('Для отдельного агента задайте LOG_ROOTS — каталоги, логи из которых ему разрешено читать.');
    }
    // Локальный ПК: разрешаем диск, на котором лежит проект. Это позволяет
    // добавлять в «Анализ логов» любые файлы без правки .env.
    return [path.parse(ROOT_DIR).root];
  }
  const roots = entries.map(realOrResolved);
  const seen = new Set();
  return roots.filter((root) => {
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function version() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

/**
 * @param {{mode?: 'all'|'panel'|'agent', env?: Record<string,string|undefined>}} options
 */
export function loadConfig({ mode = 'all', env = process.env } = {}) {
  if (!['all', 'panel', 'agent'].includes(mode)) throw new Error(`Неизвестный режим: ${mode}`);
  const dataDir = path.resolve(ROOT_DIR, env.DATA_DIR || 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const adminPasswordFile = path.join(dataDir, 'initial-admin-password.txt');
  const needsPanelSecrets = mode !== 'agent';
  let adminPassword = env.ADMIN_PASSWORD || '';
  let generatedAdminPassword = false;
  if (needsPanelSecrets && !adminPassword) {
    adminPassword = readOrCreateSecret(adminPasswordFile, 12);
    generatedAdminPassword = true;
  }

  const appSecret = env.APP_SECRET || (needsPanelSecrets
    ? readOrCreateSecret(path.join(dataDir, 'app-secret'), 32)
    : 'agent-mode-no-panel-secrets');
  const agentToken = env.AGENT_TOKEN || readOrCreateSecret(path.join(dataDir, 'agent-token'), 24);
  const github = needsPanelSecrets ? githubSettings(env) : { repo: null, branch: 'main' };

  const config = {
    mode,
    rootDir: ROOT_DIR,
    publicDir: path.join(ROOT_DIR, 'public'),
    dataDir,
    dbPath: path.join(dataDir, 'mayak.sqlite'),
    version: version(),
    nodeEnv: env.NODE_ENV || 'development',
    adminUser: env.ADMIN_USER || 'admin',
    adminPassword,
    generatedAdminPassword,
    adminPasswordFile,
    appSecret,
    agentToken,
    githubRepo: github.repo,
    githubBranch: github.branch,
    panelHost: env.PANEL_HOST || '127.0.0.1',
    panelPort: positiveInt(env.PANEL_PORT, 8787, { min: 1, max: 65535 }),
    agentHost: env.AGENT_HOST || '127.0.0.1',
    agentPort: positiveInt(env.AGENT_PORT, 8788, { min: 1, max: 65535 }),
    metricsIntervalMs: positiveInt(env.METRICS_INTERVAL_MS, 5000, { min: 2000, max: 300000 }),
    agentTimeoutMs: positiveInt(env.AGENT_TIMEOUT_MS, 4000, { min: 500, max: 30000 }),
    retentionDays: positiveInt(env.RETENTION_DAYS, 14, { min: 1, max: 90 }),
    siteTimeoutMs: positiveInt(env.SITE_TIMEOUT_MS, 12000, { min: 2000, max: 30000 }),
    siteTickMs: positiveInt(env.SITE_TICK_MS, 5000, { min: 1000, max: 60000 }),
    domainCacheHours: positiveInt(env.DOMAIN_CACHE_HOURS, 12, { min: 1, max: 168 }),
    domainTimeoutMs: positiveInt(env.DOMAIN_TIMEOUT_MS, 8500, { min: 1000, max: 30000 }),
    logAnomalyIntervalMs: positiveInt(env.LOG_ANOMALY_INTERVAL_MS, 20_000, { min: 2000, max: 300000 }),
    logAnomalyWindowSec: positiveInt(env.LOG_ANOMALY_WINDOW_SEC, 300, { min: 60, max: 3600 }),
    logAnomalyLookbackSec: positiveInt(env.LOG_ANOMALY_LOOKBACK_SEC, 1800, { min: 60, max: 86400 }),
    anomalyRetentionDays: positiveInt(env.ANOMALY_RETENTION_DAYS, 30, { min: 1, max: 365 }),
    geoipEnabled: String(env.GEOIP_ENABLED ?? (env.NODE_ENV === 'test' ? 'false' : 'true')).toLowerCase() === 'true',
    trustProxy: String(env.TRUST_PROXY || '').toLowerCase() === 'true' || env.TRUST_PROXY === '1',
    cookieSecure: (env.COOKIE_SECURE || 'auto').toLowerCase(),
    logRoots: parseLogRoots(env.LOG_ROOTS, mode),
    logMaxBytes: positiveInt(env.LOG_MAX_BYTES, 2 * 1024 * 1024, { min: 65536, max: 8 * 1024 * 1024 }),
    sessionDays: positiveInt(env.SESSION_DAYS, 30, { min: 1, max: 365 }),
    hostname: os.hostname(),
  };
  return config;
}
