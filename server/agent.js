import { safeEqual } from './crypto.js';
import { HttpError, sendJson, applySecurityHeaders } from './http.js';

function bearer(req) {
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

export function createAgent({ config, collector, logAccess }) {
  async function handler(req, res) {
    applySecurityHeaders(res);
    let url;
    try {
      url = new URL(req.url, 'http://agent.local');
    } catch {
      return sendJson(res, 400, { error: 'Некорректный запрос' });
    }
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      return sendJson(res, 405, { error: 'Метод не поддерживается' });
    }
    if (!safeEqual(bearer(req), config.agentToken)) {
      res.setHeader('www-authenticate', 'Bearer realm="mayak-agent"');
      return sendJson(res, 401, { error: 'Требуется корректный токен агента' });
    }
    const q = url.searchParams;
    try {
      switch (url.pathname) {
        case '/v1/info':
          return sendJson(res, 200, {
            ok: true,
            version: config.version,
            hostname: config.hostname,
            platform: process.platform,
            logRoots: logAccess.roots(),
          });
        case '/v1/metrics':
          return sendJson(res, 200, await collector.collect());
        case '/v1/logs/browse':
          return sendJson(res, 200, await logAccess.browse(q.get('path') || '', { within: q.get('within') || null }));
        case '/v1/logs/stat':
          return sendJson(res, 200, await logAccess.stat(q.get('path') || '', { within: q.get('within') || null }));
        case '/v1/logs/read':
          return sendJson(res, 200, await logAccess.read(q.get('path') || '', {
            within: q.get('within') || null,
            limit: q.get('limit'),
            maxBytes: q.get('maxBytes'),
          }));
        default:
          return sendJson(res, 404, { error: 'Метод агента не найден' });
      }
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
      console.error('[Маяк:агент] Внутренняя ошибка:', err);
      return sendJson(res, 500, { error: 'Внутренняя ошибка агента' });
    }
  }
  return { handler };
}

