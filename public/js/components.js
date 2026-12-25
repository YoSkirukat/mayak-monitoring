import { chartColors } from './charts.js';
import {
  expiryDaysText, expiryTone, fmtBitrate, fmtBytes, fmtDaysShort, fmtMbps, fmtMs,
  fmtNumber, fmtPct, plural,
} from './format.js';
import { h, icon, badge } from './ui.js';

export function serverOnlineInfo(server) {
  if (!server?.enabled) return { tone: 'muted', label: 'Отключён' };
  if (server.online) return { tone: 'ok', label: 'На связи' };
  if (server.lastAttemptAt) return { tone: 'danger', label: 'Не отвечает' };
  return { tone: 'muted', label: 'Ожидает данных' };
}

export function siteStatusInfo(site) {
  if (!site.enabled) return { tone: 'muted', label: 'Отключён', short: 'Отключён' };
  if (site.ok === null || site.ok === undefined) return { tone: 'muted', label: 'Ожидает проверки', short: 'Проверяется' };
  if (!site.ok) {
    return {
      tone: 'danger',
      label: 'Недоступен',
      short: site.httpStatus ? `HTTP ${site.httpStatus}` : 'Нет ответа',
    };
  }
  return {
    tone: 'ok',
    label: 'Работает',
    short: site.httpStatus ? `HTTP ${site.httpStatus}` : 'OK',
  };
}

export function siteExpiry(site) {
  const tlsDays = site.tls?.daysLeft ?? null;
  const domainDays = site.domain?.daysLeft ?? null;
  return {
    tlsDays,
    domainDays,
    tlsTone: expiryTone(tlsDays),
    domainTone: expiryTone(domainDays),
    tlsText: fmtDaysShort(tlsDays),
    domainText: fmtDaysShort(domainDays),
  };
}

function addPart(parts, key, one, few, many) {
  let item = parts.find((p) => p.key === key);
  if (!item) { item = { key, count: 0, one, few, many }; parts.push(item); }
  item.count += 1;
}

export function computeAttention(servers = [], sites = []) {
  const parts = [];
  for (const server of servers) {
    if (!server.enabled) continue;
    if (server.lastAttemptAt && !server.online) addPart(parts, 'server', 'сервер', 'сервера', 'серверов');
    if (server.online && server.latest) {
      const load = server.latest.cpu?.usage ?? 0;
      const ram = server.latest.memory?.usagePct ?? 0;
      if (load >= 90 || ram >= 90) addPart(parts, 'load', 'высокая нагрузка', 'высокие нагрузки', 'высоких нагрузок');
      const disk = Math.max(0, ...(server.latest.disks || []).map((d) => Number(d.usagePct) || 0));
      if (disk >= 90) addPart(parts, 'disk', 'заполненный диск', 'заполненных диска', 'заполненных дисков');
    }
  }
  for (const site of sites) {
    if (!site.enabled) continue;
    if (site.ok === false) addPart(parts, 'site', 'недоступный сайт', 'недоступных сайта', 'недоступных сайтов');
    const tlsDays = site.tls?.daysLeft;
    const domainDays = site.domain?.daysLeft;
    if (typeof tlsDays === 'number' && tlsDays <= 14) addPart(parts, 'tls', 'сертификат', 'сертификата', 'сертификатов');
    if (typeof domainDays === 'number' && domainDays <= 14) addPart(parts, 'domain', 'домен', 'домена', 'доменов');
  }
  const total = parts.reduce((sum, p) => sum + p.count, 0);
  const text = parts.length
    ? parts.map((p) => `${p.count} ${plural(p.count, p.one, p.few, p.many)}`).join(' · ')
    : 'Всё спокойно';
  return { count: total, parts, text };
}

export function metricView(metricKey, detail) {
  const latest = detail?.latest || {};
  const summary = detail?.summary || {};
  const cpuNow = Number(latest.cpu?.usage) || 0;
  const ramNow = Number(latest.memory?.usagePct) || 0;
  const pctAxis = (v) => `${fmtNumber(v, v % 1 === 0 ? 0 : 1)}%`;
  if (metricKey === 'ram') {
    return {
      title: 'Оперативная память',
      short: 'RAM',
      iconName: 'memory',
      color: chartColors.ink,
      series: [{ key: 'ramPct', label: 'Занято памяти', color: chartColors.ink, fillColor: chartColors.accent, fillOpacity: 0.52 }],
      yMax: 100, yFormat: pctAxis, tooltipFormat: (v) => fmtPct(v, 1), unit: '%',
      stats: [
        { label: 'Сейчас', value: fmtPct(ramNow, 1) },
        { label: 'Среднее', value: summary.ramAvg === null ? '—' : fmtPct(summary.ramAvg, 1) },
        { label: 'Объём', value: fmtBytes(latest.memory?.total) },
        { label: 'Свободно', value: fmtBytes(latest.memory?.available) },
      ],
    };
  }
  if (metricKey === 'disk') {
    const disks = latest.disks || [];
    const free = disks.reduce((sum, d) => sum + (Number(d.available) || 0), 0);
    return {
      title: 'Дисковое пространство',
      short: 'HDD',
      iconName: 'hardDrive',
      color: chartColors.ink,
      series: [{ key: 'diskPct', label: 'Макс. занятость диска', color: chartColors.ink, fillColor: chartColors.accent, fillOpacity: 0.52 }],
      yMax: 100, yFormat: pctAxis, tooltipFormat: (v) => fmtPct(v, 1), unit: '%',
      stats: [
        { label: 'Макс. занятость', value: summary.diskMax === null ? '—' : fmtPct(summary.diskMax, 1) },
        { label: 'Разделов', value: String(disks.length) },
        { label: 'Свободно', value: fmtBytes(free) },
      ],
    };
  }
  if (metricKey === 'network') {
    return {
      title: 'Сетевой трафик',
      short: 'LAN',
      iconName: 'network',
      color: chartColors.ink,
      series: [
        { key: 'rxMbps', label: 'Входящий', color: chartColors.ink, fillColor: chartColors.accent, fillOpacity: 0.38 },
        { key: 'txMbps', label: 'Исходящий', color: chartColors.inkSoft, fill: false, dash: '5 4' },
      ],
      yMax: null,
      yFormat: (v) => fmtNumber(v, v >= 10 ? 0 : 1),
      tooltipFormat: (v) => fmtMbps(v),
      unit: 'Мбит/с',
      stats: [
        { label: 'Входящий', value: fmtBitrate(latest.network?.rxBps) },
        { label: 'Исходящий', value: fmtBitrate(latest.network?.txBps) },
        { label: 'Пик входа', value: summary.netRxMaxMbps == null ? '—' : fmtMbps(summary.netRxMaxMbps) },
      ],
    };
  }
  return {
    title: 'Загрузка процессора',
    short: 'CPU',
    iconName: 'cpu',
    color: chartColors.ink,
    series: [{ key: 'cpu', label: 'Загрузка CPU', color: chartColors.ink, fillColor: chartColors.accent, fillOpacity: 0.55 }],
    yMax: 100, yFormat: pctAxis, tooltipFormat: (v) => fmtPct(v, 1), unit: '%',
    stats: [
      { label: 'Сейчас', value: fmtPct(cpuNow, 1) },
      { label: 'Среднее', value: summary.cpuAvg === null ? '—' : fmtPct(summary.cpuAvg, 1) },
      { label: 'Пик', value: summary.cpuMax === null ? '—' : fmtPct(summary.cpuMax, 1) },
      { label: 'Ядер', value: latest.cpu?.cores ? String(latest.cpu.cores) : '—' },
    ],
  };
}

export function expiryBadge(info, { tls = false } = {}) {
  const days = info?.daysLeft ?? null;
  const tone = expiryTone(days);
  const label = fmtDaysShort(days);
  if (!info) {
    return h('span', { class: 'expiry-empty', title: tls ? 'Сертификат не проверялся' : 'Домен не проверялся' }, '—');
  }
  const titleParts = [];
  if (info.expiresAt) {
    try { titleParts.push(new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long' }).format(new Date(info.expiresAt))); } catch { /* noop */ }
  }
  if (info.error) titleParts.push(info.error);
  if (info.authorizationError) titleParts.push(info.authorizationError);
  return h('span', { class: `expiry-badge expiry-${tone}`, title: titleParts.join(' · ') || label },
    icon(tls ? 'lock' : 'calendar', 13),
    h('span', label),
  );
}

export function statusPill(tone, label) {
  return badge(label, tone, true);
}

export function serverVersionLabel(info) {
  if (!info) return 'Неизвестная система';
  const distro = info.distro || info.osName || info.platform || 'Сервер';
  return `${distro}${info.kernel ? ` · ${info.kernel}` : ''}`;
}
