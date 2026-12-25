import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from './errors.js';

const ARCHIVE_NAME_RE = /\.(?:gz|gzip|bz2|bzip2|xz|lzma|lz4|zst|zip|rar|7z|tar|tgz|tbz2?|txz|taz)$/i;

export function isArchivedLogName(name) {
  return ARCHIVE_NAME_RE.test(String(name || ''));
}

function comparable(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Проверяет, что target находится внутри root (включая сам root).
 * Работает и для Windows-путей, и для POSIX.
 */
export function isInside(root, target) {
  if (!root || !target) return false;
  const rel = path.relative(comparable(root), comparable(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realSync(p) {
  try { return fs.realpathSync.native(path.resolve(p)); } catch { return null; }
}

async function fsError(err, fallbackMessage = 'Ошибка доступа к файлу') {
  if (err instanceof HttpError) return err;
  if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return new HttpError(404, 'Путь не найден');
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return new HttpError(403, 'Нет доступа к пути');
  return new HttpError(500, fallbackMessage);
}

export function createLogAccess(config) {
  const roots = [];
  const seen = new Set();
  for (const given of config.logRoots) {
    const real = realSync(given);
    if (!real) {
      console.warn(`[Маяк] Каталог для логов не найден и пропущен: ${given}`);
      continue;
    }
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(real);
  }

  function rootsOrThrow() {
    if (roots.length === 0) {
      throw new HttpError(500, 'Агенту не разрешён ни один существующий каталог для чтения логов (LOG_ROOTS)');
    }
    return roots;
  }

  async function resolvePath(input, { within = null } = {}) {
    rootsOrThrow();
    if (typeof input !== 'string' || !input.trim()) throw new HttpError(400, 'Не указан путь');
    if (input.includes('\0')) throw new HttpError(400, 'Некорректный путь');
    let real;
    try {
      real = await fsp.realpath(path.resolve(input.trim()));
    } catch (err) {
      throw await fsError(err, 'Не удалось открыть путь');
    }
    if (!roots.some((root) => isInside(root, real))) {
      throw new HttpError(403, 'Путь вне разрешённых каталогов агента');
    }
    let realWithin = null;
    if (within) {
      try {
        realWithin = await fsp.realpath(path.resolve(String(within)));
      } catch (err) {
        throw await fsError(err, 'Выбранный источник недоступен');
      }
      if (!roots.some((root) => isInside(root, realWithin))) {
        throw new HttpError(403, 'Выбранный источник вне разрешённых каталогов агента');
      }
      if (!isInside(realWithin, real)) {
        throw new HttpError(403, 'Путь вне выбранного источника');
      }
    }
    return { real, within: realWithin };
  }

  async function stat(input, { within = null } = {}) {
    const { real } = await resolvePath(input, { within });
    let st;
    try { st = await fsp.stat(real); } catch (err) { throw await fsError(err); }
    const kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
    if (!kind) throw new HttpError(400, 'Поддерживаются только обычные файлы и каталоги');
    if (kind === 'file' && isArchivedLogName(path.basename(real))) {
      throw new HttpError(400, 'Архивные логи не поддерживаются');
    }
    return {
      name: path.basename(real) || real,
      path: real,
      kind,
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  }

  function fallbackRoot() {
    return roots[0];
  }

  function boundaryFor(dir) {
    return roots
      .filter((root) => isInside(root, dir))
      .sort((a, b) => b.length - a.length)[0] || null;
  }

  async function browse(input, { within = null } = {}) {
    let baseWithin = null;
    if (within) {
      const withinResolved = await resolvePath(within);
      let withinStat;
      try { withinStat = await fsp.stat(withinResolved.real); } catch (err) { throw await fsError(err); }
      if (!withinStat.isDirectory()) throw new HttpError(400, 'Источник должен быть каталогом');
      baseWithin = withinResolved.real;
    }

    let target;
    if (typeof input === 'string' && input.trim()) {
      target = (await resolvePath(input, { within: baseWithin })).real;
    } else {
      target = baseWithin || fallbackRoot();
    }

    let st;
    try { st = await fsp.stat(target); } catch (err) { throw await fsError(err); }
    let dir = target;
    let selected = null;
    if (st.isFile()) {
      if (isArchivedLogName(path.basename(target))) throw new HttpError(400, 'Архивные логи не поддерживаются');
      selected = target;
      dir = path.dirname(target);
    } else if (!st.isDirectory()) {
      throw new HttpError(400, 'Поддерживаются только обычные файлы и каталоги');
    }

    const boundary = baseWithin || boundaryFor(dir);
    if (!boundary || !isInside(boundary, dir)) {
      throw new HttpError(403, 'Каталог вне разрешённой области');
    }

    let dirents;
    try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch (err) { throw await fsError(err, 'Не удалось прочитать каталог'); }
    const entries = [];
    for (const dirent of dirents) {
      if (entries.length >= 500) break;
      const full = path.join(dir, dirent.name);
      let real;
      try { real = await fsp.realpath(full); } catch { continue; }
      if (!isInside(boundary, real) || !roots.some((root) => isInside(root, real))) continue;
      let est;
      try { est = await fsp.stat(real); } catch { continue; }
      let kind = est.isDirectory() ? 'dir' : est.isFile() ? 'file' : null;
      if (!kind) continue;
      if (kind === 'file' && isArchivedLogName(dirent.name)) continue;
      entries.push({
        name: dirent.name,
        path: real,
        kind,
        size: kind === 'file' ? est.size : null,
        mtimeMs: est.mtimeMs,
      });
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' });
    });

    const parentCandidate = path.dirname(dir);
    const parent = parentCandidate !== dir && isInside(boundary, parentCandidate) ? parentCandidate : null;

    return {
      path: dir,
      parent,
      root: boundary,
      selected,
      entries,
    };
  }

  async function read(input, {
    within = null,
    limit = 500,
    maxBytes = config.logMaxBytes || 2 * 1024 * 1024,
  } = {}) {
    const { real } = await resolvePath(input, { within });
    let st;
    try { st = await fsp.stat(real); } catch (err) { throw await fsError(err); }
    if (st.isDirectory()) throw new HttpError(400, 'Выбран каталог — сначала выберите файл');
    if (!st.isFile()) throw new HttpError(400, 'Поддерживаются только обычные файлы');

    const maxLines = Math.min(2000, Math.max(1, Number.parseInt(limit, 10) || 500));
    const capBytes = Math.min(
      config.logMaxBytes || 2 * 1024 * 1024,
      Math.max(64 * 1024, Number.parseInt(maxBytes, 10) || config.logMaxBytes || 2 * 1024 * 1024),
    );
    const start = Math.max(0, st.size - capBytes);
    const length = st.size - start;
    let lines = [];
    if (length > 0) {
      let handle;
      let buffer;
      let bytesRead = 0;
      try {
        handle = await fsp.open(real, 'r');
        buffer = Buffer.allocUnsafe(length);
        ({ bytesRead } = await handle.read(buffer, 0, length, start));
      } catch (err) {
        throw await fsError(err, 'Не удалось прочитать файл');
      } finally {
        await handle?.close().catch(() => {});
      }
      let text = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
      if (start > 0) {
        const firstNewline = text.indexOf('\n');
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
      }
      lines = text.split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      if (lines.length > maxLines) lines = lines.slice(-maxLines);
    }
    return {
      name: path.basename(real) || real,
      path: real,
      size: st.size,
      mtimeMs: st.mtimeMs,
      lines,
      truncated: start > 0,
      linesLimited: lines.length >= maxLines,
    };
  }

  return { roots: () => [...roots], stat, browse, read };
}
