import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function makeTempDir(prefix = 'mayak-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function waitFor(fn, { timeout = 10_000, interval = 80, message = 'Условие не выполнилось вовремя' } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ''}`);
}

export async function login(base, username = 'admin', password = 'test-password-123') {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, status: res.status, data, cookie: null };
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  const cookie = setCookies.map((item) => item.split(';')[0]).join('; ');
  return { ok: true, status: res.status, data, cookie };
}

export async function apiCall(base, cookie, pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  return { status: res.status, data, headers: res.headers };
}

export function quietLogger() {
  return {
    log() {},
    info() {},
    warn() {},
    error() {},
  };
}

