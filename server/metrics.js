import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const round = (value, digits = 1) => {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const clampPct = (value) => Math.min(100, Math.max(0, value));

function cpuSnapshot() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

async function linuxMeminfo() {
  try {
    const text = await fsp.readFile('/proc/meminfo', 'utf8');
    const out = {};
    for (const line of text.split('\n')) {
      const m = /^([A-Za-z_()]+):\s+(\d+)\s+kB/.exec(line);
      if (m) out[m[1]] = Number(m[2]) * 1024;
    }
    return out;
  } catch {
    return null;
  }
}

function readOsRelease() {
  try {
    const text = fs.readFileSync('/etc/os-release', 'utf8');
    const match = /^PRETTY_NAME=(?:"([^"]+)"|'([^']+)'|(.+))$/m.exec(text);
    return (match?.[1] || match?.[2] || match?.[3] || '').trim() || null;
  } catch {
    return null;
  }
}

function decodeOem(buffer) {
  for (const encoding of ['ibm866', 'windows-1251', 'utf-8']) {
    try { return new TextDecoder(encoding).decode(buffer); } catch { /* пробуем следующую */ }
  }
  return buffer.toString('latin1');
}

function runNetstat(timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const child = spawn(path.join(systemRoot, 'System32', 'netstat.exe'), ['-e'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* noop */ }
      finish(reject, Object.assign(new Error('netstat не ответил вовремя'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', () => {});
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      if (code !== 0) return finish(reject, Object.assign(new Error(`netstat завершился с кодом ${code}`), { code: 'ENETSTAT' }));
      finish(resolve, Buffer.concat(chunks));
    });
  });
}

export function parseNetstatBytes(buffer) {
  const text = decodeOem(buffer);
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !/\d/.test(trimmed)) continue;
    // Строка «Байт 123 456» / «Bytes 123 456». Заголовки таблицы не содержат цифр.
    const withLabel = /^([^\d]+?)\s+([\d][\d\s]*?)\s+([\d][\d\s]*?)$/.exec(trimmed);
    if (!withLabel) continue;
    if (!/[A-Za-zА-Яа-яЁё]/.test(withLabel[1])) continue;
    const rx = Number(withLabel[2].replace(/\s+/g, ''));
    const tx = Number(withLabel[3].replace(/\s+/g, ''));
    if (Number.isFinite(rx) && Number.isFinite(tx) && rx >= 0 && tx >= 0) return { rx, tx };
  }
  throw new Error('Не удалось разобрать вывод netstat -e');
}

async function readLinuxNetwork() {
  const text = await fsp.readFile('/proc/net/dev', 'utf8');
  let rx = 0;
  let tx = 0;
  const interfaces = [];
  for (const line of text.split('\n')) {
    const m = /^\s*([^:]+):\s*(.+)$/.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    if (name === 'lo') continue;
    const fields = m[2].trim().split(/\s+/).map(Number);
    if (fields.length < 9) continue;
    const ifaceRx = fields[0];
    const ifaceTx = fields[8];
    if (!Number.isFinite(ifaceRx) || !Number.isFinite(ifaceTx)) continue;
    rx += ifaceRx;
    tx += ifaceTx;
    interfaces.push({ name, rxTotal: ifaceRx, txTotal: ifaceTx });
  }
  return { rx, tx, interfaces };
}

async function networkSnapshot() {
  if (process.platform === 'linux') {
    return readLinuxNetwork();
  }
  if (process.platform === 'win32') {
    const buffer = await runNetstat();
    const parsed = parseNetstatBytes(buffer);
    const interfaces = [];
    for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
      if ((addresses || []).some((a) => !a.internal)) interfaces.push({ name });
    }
    return { ...parsed, interfaces };
  }
  return { rx: 0, tx: 0, interfaces: [], available: false, error: 'Сбор сетевой статистики поддержан для Linux и Windows' };
}

function linuxMountName(mount) {
  // В /proc/self/mounts пробелы кодируются как \040 и т. п.
  return mount.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(Number.parseInt(oct, 8)));
}

async function diskStat(mount, fsLabel) {
  const st = await fsp.statfs(mount);
  const bsize = Number(st.bsize);
  const total = bsize * Number(st.blocks);
  const used = bsize * (Number(st.blocks) - Number(st.bfree));
  const available = bsize * Number(st.bavail);
  if (!Number.isFinite(total) || total <= 0) return null;
  const denominator = used + available;
  return {
    mount,
    fs: fsLabel,
    total,
    used: Math.max(0, used),
    available: Math.max(0, available),
    usagePct: round(denominator > 0 ? clampPct((used / denominator) * 100) : 0, 1),
  };
}

async function collectWindowsDisks() {
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const settled = await Promise.allSettled(
    letters.map((letter) => diskStat(`${letter}:\\`, 'Локальный диск')),
  );
  const disks = [];
  settled.forEach((item, index) => {
    if (item.status === 'fulfilled' && item.value) {
      disks.push({ ...item.value, mount: `${letters[index]}:` });
    }
  });
  return disks;
}

async function collectLinuxDisks() {
  let mounts = [];
  try {
    const text = await fsp.readFile('/proc/self/mounts', 'utf8');
    mounts = text.split('\n').map((line) => {
      const parts = line.trim().split(/\s+/);
      return parts.length >= 3 ? { dev: parts[0], mount: linuxMountName(parts[1]), type: parts[2] } : null;
    }).filter(Boolean);
  } catch {
    mounts = [{ dev: 'root', mount: '/', type: 'rootfs' }];
  }
  const allowedTypes = new Set([
    'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'jfs', 'reiserfs',
    'vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'overlay', 'ecryptfs',
  ]);
  const seenDevices = new Set();
  const seenMounts = new Set();
  const candidates = [];
  for (const item of mounts) {
    const realDevice = item.dev.startsWith('/dev/');
    if (!allowedTypes.has(item.type) && !realDevice) continue;
    if (item.mount.startsWith('/proc') || item.mount.startsWith('/sys') || item.mount.startsWith('/dev') || item.mount.startsWith('/run')) continue;
    if (realDevice) {
      if (seenDevices.has(item.dev)) continue;
      seenDevices.add(item.dev);
    } else if (seenMounts.has(item.mount)) {
      continue;
    }
    seenMounts.add(item.mount);
    candidates.push(item);
  }
  candidates.sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : a.mount.localeCompare(b.mount)));
  const settled = await Promise.allSettled(candidates.slice(0, 12).map((item) => diskStat(item.mount, item.type)));
  return settled.filter((s) => s.status === 'fulfilled' && s.value).map((s) => s.value);
}

async function collectDisks() {
  if (process.platform === 'win32') return collectWindowsDisks();
  if (process.platform === 'linux') return collectLinuxDisks();
  try {
    const root = await diskStat('/', 'root');
    return root ? [root] : [];
  } catch {
    return [];
  }
}

/**
 * Сборщик показателей агента. Держит предыдущие счётчики CPU/сети в памяти,
 * чтобы возвращать мгновенные проценты и скорости, а не только totals.
 */
export function createMetricsCollector({ config }) {
  let prevCpu = cpuSnapshot();
  let prevNet = null;
  let lastNetwork = null;
  let cached = null;
  let inFlight = null;
  let staticSystem = null;

  async function collectCpu() {
    const cur = cpuSnapshot();
    const dtTotal = cur.total - prevCpu.total;
    const dtIdle = cur.idle - prevCpu.idle;
    let usage;
    if (dtTotal > 250) usage = (1 - dtIdle / dtTotal) * 100;
    else usage = cur.total > 0 ? (1 - cur.idle / cur.total) * 100 : 0;
    prevCpu = cur;
    return {
      usage: round(clampPct(usage), 1),
      cores: os.cpus().length,
      loadAvg: os.loadavg().map((v) => round(v, 2)),
    };
  }

  async function collectMemory() {
    let total = os.totalmem();
    let available = os.freemem();
    let swapTotal = 0;
    let swapUsed = 0;
    if (process.platform === 'linux') {
      const info = await linuxMeminfo();
      if (info?.MemTotal) {
        total = info.MemTotal;
        available = info.MemAvailable ?? info.MemFree ?? available;
        swapTotal = info.SwapTotal || 0;
        swapUsed = Math.max(0, (info.SwapTotal || 0) - (info.SwapFree || 0));
      }
    }
    const used = Math.max(0, total - available);
    return {
      total,
      used,
      available: Math.max(0, available),
      usagePct: round(total > 0 ? clampPct((used / total) * 100) : 0, 1),
      swapTotal,
      swapUsed,
    };
  }

  async function collectNetwork() {
    let snapshot;
    try {
      snapshot = await networkSnapshot();
    } catch (err) {
      lastNetwork = {
        rxBps: 0, txBps: 0, rxTotal: null, txTotal: null,
        interfaces: [], available: false, error: err.message || 'Ошибка чтения сети',
      };
      return lastNetwork;
    }
    if (snapshot.available === false) {
      lastNetwork = {
        rxBps: 0, txBps: 0, rxTotal: null, txTotal: null,
        interfaces: [], available: false, error: snapshot.error,
      };
      return lastNetwork;
    }
    const now = Date.now();
    let rxBps = 0;
    let txBps = 0;
    if (prevNet && now > prevNet.ts) {
      const sec = (now - prevNet.ts) / 1000;
      const dRx = snapshot.rx - prevNet.rx;
      const dTx = snapshot.tx - prevNet.tx;
      // Сброс/переполнение счётчика не должен давать гигантский всплеск.
      rxBps = dRx >= 0 ? dRx / sec : 0;
      txBps = dTx >= 0 ? dTx / sec : 0;
    }
    prevNet = { rx: snapshot.rx, tx: snapshot.tx, ts: now };
    lastNetwork = {
      rxBps: Math.max(0, round(rxBps, 1)),
      txBps: Math.max(0, round(txBps, 1)),
      rxTotal: snapshot.rx,
      txTotal: snapshot.tx,
      interfaces: (snapshot.interfaces || []).map((i) => i.name || i),
      available: true,
      error: null,
    };
    return lastNetwork;
  }

  async function collectSystem() {
    if (!staticSystem) {
      const cpus = os.cpus();
      staticSystem = {
        hostname: os.hostname(),
        platform: process.platform,
        osName: { win32: 'Windows', linux: 'Linux', darwin: 'macOS' }[process.platform] || process.platform,
        distro: process.platform === 'linux' ? readOsRelease() : null,
        release: os.release(),
        kernel: os.release(),
        arch: os.arch(),
        cpuModel: cpus[0]?.model?.trim() || 'Неизвестный процессор',
        cpuCores: cpus.length,
        agentVersion: config.version,
        node: process.version,
      };
    }
    return { ...staticSystem, uptimeSec: Math.round(os.uptime()) };
  }

  async function fresh() {
    const cpu = await collectCpu();
    const [memory, disks, network, system] = await Promise.all([
      collectMemory(),
      collectDisks(),
      collectNetwork(),
      collectSystem(),
    ]);
    return { ts: Date.now(), cpu, memory, disks, network, system };
  }

  async function collect() {
    if (cached && Date.now() - cached.at < 900) return cached.value;
    if (inFlight) return inFlight;
    inFlight = fresh()
      .then((value) => {
        cached = { at: Date.now(), value };
        return value;
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  return { collect };
}

export const __testing = { parseNetstatBytes, decodeOem };
