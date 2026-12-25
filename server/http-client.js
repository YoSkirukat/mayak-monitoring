import http from 'node:http';
import https from 'node:https';

export class RequestError extends Error {
  constructor(message, { code = 'EREQUEST', status = null } = {}) {
    super(message);
    this.name = 'RequestError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Один HTTP-запрос без автоматических редиректов. Тело читается с ограничением.
 */
export function request(urlString, { method = 'GET', headers = {}, timeoutMs = 10_000, maxBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol');
    } catch {
      reject(new RequestError('Некорректный URL', { code: 'EBADURL' }));
      return;
    }

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      fn(value);
    };
    const fail = (err) => finish(reject, err);
    const mod = url.protocol === 'https:' ? https : http;
    let req;
    const hardTimer = setTimeout(() => {
      const err = new RequestError('Тайм-аут запроса', { code: 'ETIMEDOUT' });
      try { req?.destroy(err); } catch { /* noop */ }
      fail(err);
    }, Math.max(1, timeoutMs));
    hardTimer.unref?.();

    try {
      req = mod.request(url, {
        method,
        headers: {
          'user-agent': 'MayakMonitor/0.1',
          'accept-encoding': 'identity',
          ...headers,
        },
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            const err = new RequestError('Ответ превышает допустимый размер', { code: 'ETOOLARGE' });
            try { req.destroy(err); } catch { /* noop */ }
            fail(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish(resolve, {
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          url: String(url),
        }));
        res.on('error', (err) => fail(err instanceof RequestError ? err : new RequestError(err.message, { code: err.code || 'ERESPONSE' })));
      });
      req.on('error', (err) => {
        if (err instanceof RequestError) return fail(err);
        fail(new RequestError(err.message || 'Ошибка сети', { code: err.code || 'ENETWORK' }));
      });
      req.end();
    } catch (err) {
      fail(err instanceof RequestError ? err : new RequestError(err.message, { code: err.code || 'EREQUEST' }));
    }
  });
}

/**
 * GET JSON с поддержкой перенаправлений и единым дедлайном.
 */
export async function requestJson(urlString, {
  headers = {},
  timeoutMs = 10_000,
  maxBytes = 1_500_000,
  maxRedirects = 4,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = urlString;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new RequestError('Тайм-аут запроса', { code: 'ETIMEDOUT' });
    const res = await request(current, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      timeoutMs: remaining,
      maxBytes,
    });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      if (hop === maxRedirects) throw new RequestError('Слишком много перенаправлений', { code: 'EREDIRECT' });
      let next;
      try {
        next = new URL(res.headers.location, current);
        if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('bad protocol');
      } catch {
        throw new RequestError('Некорректный адрес перенаправления', { code: 'EREDIRECT' });
      }
      current = next.toString();
      continue;
    }
    const text = res.body.toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch { /* не JSON — вызывающий код решит, что делать */ }
    return { status: res.status, headers: res.headers, json, text, url: current };
  }
  throw new RequestError('Слишком много перенаправлений', { code: 'EREDIRECT' });
}

