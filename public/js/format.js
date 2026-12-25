const numberFormat = (digits) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits });

export function fmtNumber(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return numberFormat(digits).format(Number(value));
}

export function fmtBytes(bytes, digits = 1) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '—';
  let value = Math.max(0, Number(bytes));
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  const d = value >= 100 ? 0 : value >= 10 ? Math.min(1, digits) : Math.min(2, digits);
  return `${fmtNumber(value, d)} ${units[i]}`;
}

export function fmtBitrate(bytesPerSecond) {
  if (bytesPerSecond === null || bytesPerSecond === undefined || !Number.isFinite(Number(bytesPerSecond))) return '—';
  let bits = Math.max(0, Number(bytesPerSecond)) * 8;
  const units = ['бит/с', 'Кбит/с', 'Мбит/с', 'Гбит/с'];
  let i = 0;
  while (bits >= 1000 && i < units.length - 1) { bits /= 1000; i += 1; }
  if (i === 0) return `${fmtNumber(bits, 0)} ${units[0]}`;
  return `${fmtNumber(bits, bits >= 100 ? 0 : bits >= 10 ? 1 : 2)} ${units[i]}`;
}

export function fmtMbps(mbps) {
  if (mbps === null || mbps === undefined || !Number.isFinite(Number(mbps))) return '—';
  const value = Number(mbps);
  return `${fmtNumber(value, value >= 100 ? 0 : value >= 10 ? 1 : 2)} Мбит/с`;
}

export function fmtPct(value, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return `${fmtNumber(value, digits)}%`;
}

export function fmtMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
  const value = Number(ms);
  if (value < 1000) return `${fmtNumber(value, value < 10 ? 1 : 0)} мс`;
  return `${fmtNumber(value / 1000, 2)} с`;
}

export function fmtDuration(totalSeconds) {
  if (!Number.isFinite(Number(totalSeconds)) || Number(totalSeconds) < 0) return '—';
  let seconds = Math.floor(Number(totalSeconds));
  const days = Math.floor(seconds / 86400); seconds -= days * 86400;
  const hours = Math.floor(seconds / 3600); seconds -= hours * 3600;
  const mins = Math.floor(seconds / 60);
  if (days > 0) return `${days} д ${hours} ч`;
  if (hours > 0) return `${hours} ч ${mins} м`;
  return `${Math.max(0, mins)} мин`;
}

export function fmtRelative(ts, now = Date.now()) {
  if (!ts) return '—';
  const diff = Math.max(0, Math.floor((now - ts) / 1000));
  if (diff < 5) return 'только что';
  if (diff < 60) return `${diff} сек назад`;
  if (diff < 3600) return `${Math.floor(diff / 60)} мин назад`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} ч назад`;
  if (diff < 172800) return 'вчера';
  return fmtDate(ts);
}

const dateShort = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
const dateFull = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const dateTimeShort = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const dateTimeFull = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const timeOnly = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const timeSeconds = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dayMonth = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' });
const weekday = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });

export const fmtDate = (ts) => (ts ? dateShort.format(new Date(ts)) : '—');
export const fmtDateFull = (ts) => (ts ? dateFull.format(new Date(ts)) : '—');
export const fmtDateTime = (ts) => (ts ? dateTimeShort.format(new Date(ts)) : '—');
export const fmtDateTimeFull = (ts) => (ts ? dateTimeFull.format(new Date(ts)) : '—');
export const fmtTime = (ts) => (ts ? timeOnly.format(new Date(ts)) : '—');
export const fmtTimeSec = (ts) => (ts ? timeSeconds.format(new Date(ts)) : '—');
export const fmtDayMonth = (ts) => (ts ? dayMonth.format(new Date(ts)) : '—');
export const fmtWeekday = (date = new Date()) => {
  const value = weekday.format(date);
  return value.charAt(0).toUpperCase() + value.slice(1);
};

export function fmtAxis(ts, spanMs) {
  if (spanMs <= 2 * 3600_000) return timeSeconds.format(new Date(ts));
  if (spanMs <= 28 * 3600_000) return timeOnly.format(new Date(ts));
  return dateShort.format(new Date(ts));
}

export function fmtDaysShort(days) {
  if (days === null || days === undefined) return '—';
  if (days < 0) return 'истёк';
  if (days === 0) return 'сегодня';
  return `${days} дн.`;
}

export function expiryDaysText(days) {
  if (days === null || days === undefined) return 'нет данных';
  if (days < 0) return 'срок истёк';
  if (days === 0) return 'истекает сегодня';
  if (days === 1) return 'через 1 день';
  return `через ${days} дн.`;
}

export function expiryTone(days) {
  if (days === null || days === undefined) return 'muted';
  if (days <= 14) return 'danger';
  if (days <= 30) return 'warning';
  return 'ok';
}

export function plural(n, one, few, many) {
  const mod10 = Math.abs(n) % 10;
  const mod100 = Math.abs(n) % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}
