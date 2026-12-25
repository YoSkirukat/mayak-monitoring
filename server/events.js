export function recordEvent(db, {
  level = 'info',
  kind,
  serverId = null,
  siteId = null,
  title,
  detail = '',
}) {
  const res = db.prepare(`
    INSERT INTO events (ts, level, kind, server_id, site_id, title, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(Date.now(), level, kind, serverId, siteId, title, detail);
  return Number(res.lastInsertRowid);
}

export function listEvents(db, limit = 24) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 24));
  return db.prepare(`
    SELECT id, ts, level, kind, server_id, site_id, title, detail
    FROM events ORDER BY ts DESC, id DESC LIMIT ?
  `).all(safeLimit).map((row) => ({
    id: row.id,
    ts: row.ts,
    level: row.level,
    kind: row.kind,
    serverId: row.server_id,
    siteId: row.site_id,
    title: row.title,
    detail: row.detail,
  }));
}

