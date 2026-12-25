/**
 * Простая SSE-шина: браузеры получают короткое уведомление «данные изменились»
 * и сами перечитывают нужный раздел API.
 */
export function createHub() {
  const clients = new Set();

  const heartbeat = setInterval(() => {
    for (const res of clients) {
      try { res.write(': keep-alive\n\n'); } catch { clients.delete(res); }
    }
  }, 25_000);
  heartbeat.unref?.();

  function add(res) {
    clients.add(res);
    try {
      res.write('retry: 3000\n');
      res.write(': connected\n\n');
    } catch {
      clients.delete(res);
    }
    res.on('close', () => clients.delete(res));
  }

  function broadcast(message) {
    if (clients.size === 0) return;
    const payload = `data: ${JSON.stringify(message)}\n\n`;
    for (const res of clients) {
      try { res.write(payload); } catch { clients.delete(res); }
    }
  }

  function closeAll() {
    for (const res of clients) {
      try { res.end(); } catch { /* noop */ }
    }
    clients.clear();
  }

  function stop() {
    clearInterval(heartbeat);
    closeAll();
  }

  return { add, broadcast, closeAll, stop };
}

