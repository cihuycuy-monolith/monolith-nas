import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sampleNetworkTelemetry, type NetworkTelemetrySnapshot } from './networkMonitor.ts';

export interface CpuTicksSample {
  idle: number;
  total: number;
}

export interface BatteryTelemetry {
  present: boolean;
  name: string | null;
  percent: number | null;
  status: string;
  powerWatts: number | null;
  health: string | null;
}

export interface PowerTelemetry {
  watts: number;
  source: 'rapl' | 'hwmon' | 'battery_sensor' | 'estimated';
  voltageVolts: number | null;
}

export interface HardwareTelemetrySnapshot {
  timestamp: string;
  epochMs: number;
  uptimeSeconds: number;
  cpu: {
    usagePercent: number;
    cores: number;
    model: string;
    loadAvg: [number, number, number];
    tempC: number | null;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usagePercent: number;
  };
  network: {
    connected: boolean;
    interfaceName: string;
    ipv4: string;
    rxBytesPerSec: number;
    txBytesPerSec: number;
    totalRxBytes: number;
    totalTxBytes: number;
  };
  battery: BatteryTelemetry;
  power: PowerTelemetry;
}

export function parseProcStatCpu(content: string): CpuTicksSample | null {
  const firstLine = content.split(/\r?\n/).find((line) => /^cpu\s+/.test(line));
  if (!firstLine) return null;
  const parts = firstLine.trim().split(/\s+/).slice(1).map(Number);
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const user = parts[0] || 0;
  const nice = parts[1] || 0;
  const system = parts[2] || 0;
  const idle = parts[3] || 0;
  const iowait = parts[4] || 0;
  const irq = parts[5] || 0;
  const softirq = parts[6] || 0;
  const steal = parts[7] || 0;

  const idleTotal = idle + iowait;
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  return { idle: idleTotal, total };
}

export function computeCpuUsagePercent(prev: CpuTicksSample | null, curr: CpuTicksSample): number {
  if (!prev || curr.total <= prev.total) {
    const load1 = os.loadavg()[0] || 0;
    const cores = Math.max(1, os.cpus().length);
    return Math.min(100, Math.max(0, Math.round((load1 / cores) * 1000) / 10));
  }
  const totalDiff = curr.total - prev.total;
  const idleDiff = Math.max(0, curr.idle - prev.idle);
  if (totalDiff <= 0) return 0;
  const pct = ((totalDiff - idleDiff) / totalDiff) * 100;
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
}

export function parseProcMeminfo(content: string): {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  usagePercent: number;
} | null {
  const map = new Map<string, number>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(line.trim());
    if (match) {
      map.set(match[1], Number(match[2]) * 1024);
    }
  }
  const totalBytes = map.get('MemTotal') || 0;
  if (totalBytes <= 0) return null;

  let availableBytes = map.get('MemAvailable');
  if (availableBytes === undefined) {
    const free = map.get('MemFree') || 0;
    const buffers = map.get('Buffers') || 0;
    const cached = map.get('Cached') || 0;
    availableBytes = Math.min(totalBytes, free + buffers + cached);
  }
  availableBytes = Math.max(0, Math.min(totalBytes, availableBytes));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usagePercent = Math.round((usedBytes / totalBytes) * 1000) / 10;
  return { totalBytes, availableBytes, usedBytes, usagePercent };
}

function readTrimmedFile(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

export function detectBatteryTelemetry(powerSupplyDirOverride?: string): BatteryTelemetry {
  const baseDir = powerSupplyDirOverride || process.env.MONOLITH_POWER_SUPPLY_DIR || '/sys/class/power_supply';
  try {
    if (!fs.existsSync(baseDir)) {
      return { present: false, name: null, percent: null, status: 'none', powerWatts: null, health: null };
    }
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const devDir = path.join(baseDir, entry.name);
      const devType = readTrimmedFile(path.join(devDir, 'type'));
      if (!devType || devType.toLowerCase() !== 'battery') continue;

      const presentRaw = readTrimmedFile(path.join(devDir, 'present'));
      if (presentRaw === '0') continue;

      const capacityRaw = readTrimmedFile(path.join(devDir, 'capacity'));
      const percentNum = capacityRaw !== null ? Number(capacityRaw) : NaN;
      if (!Number.isFinite(percentNum) && presentRaw !== '1') {
        continue;
      }

      const percent = Number.isFinite(percentNum) ? Math.min(100, Math.max(0, Math.round(percentNum * 10) / 10)) : null;
      const status = readTrimmedFile(path.join(devDir, 'status')) || 'Unknown';
      const health = readTrimmedFile(path.join(devDir, 'health'));

      let powerWatts: number | null = null;
      const powerNowRaw = readTrimmedFile(path.join(devDir, 'power_now'));
      if (powerNowRaw !== null && Number.isFinite(Number(powerNowRaw))) {
        powerWatts = Math.round((Math.abs(Number(powerNowRaw)) / 1_000_000) * 10) / 10;
      } else {
        const currRaw = readTrimmedFile(path.join(devDir, 'current_now'));
        const voltRaw = readTrimmedFile(path.join(devDir, 'voltage_now'));
        if (currRaw !== null && voltRaw !== null && Number.isFinite(Number(currRaw)) && Number.isFinite(Number(voltRaw))) {
          powerWatts = Math.round(((Math.abs(Number(currRaw)) * Math.abs(Number(voltRaw))) / 1e12) * 10) / 10;
        }
      }

      return {
        present: true,
        name: entry.name,
        percent,
        status,
        powerWatts,
        health,
      };
    }
  } catch {
    // ignore hardware sysfs read errors
  }

  return { present: false, name: null, percent: null, status: 'none', powerWatts: null, health: null };
}

function readCpuTempCelsius(): number | null {
  const thermalDir = process.env.MONOLITH_THERMAL_DIR || '/sys/class/thermal';
  try {
    if (!fs.existsSync(thermalDir)) return null;
    const zones = fs.readdirSync(thermalDir).filter((name) => name.startsWith('thermal_zone'));
    for (const zone of zones) {
      const tempRaw = readTrimmedFile(path.join(thermalDir, zone, 'temp'));
      if (!tempRaw) continue;
      const val = Number(tempRaw);
      if (Number.isFinite(val) && val > 0) {
        const celsius = val > 1000 ? val / 1000 : val;
        if (celsius > 0 && celsius < 130) {
          return Math.round(celsius * 10) / 10;
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export function estimateSystemPowerWatts(params: {
  cpuPercent: number;
  cpuCores: number;
  ramUsedBytes: number;
  netRxBps: number;
  netTxBps: number;
}): number {
  const baseIdleWatts = Math.min(28, 8 + Math.max(1, params.cpuCores) * 1.2);
  const cpuDynamicWatts = (params.cpuPercent / 100) * Math.max(10, Math.min(65, params.cpuCores * 7.5));
  const ramGb = params.ramUsedBytes / (1024 * 1024 * 1024);
  const ramWatts = Math.min(8, ramGb * 0.35);
  const netMbps = ((params.netRxBps + params.netTxBps) * 8) / 1_000_000;
  const netWatts = Math.min(6, netMbps * 0.015);
  return Math.round((baseIdleWatts + cpuDynamicWatts + ramWatts + netWatts) * 10) / 10;
}

function readHwmonPowerWatts(hwmonDirOverride?: string): number | null {
  const baseDir = hwmonDirOverride || process.env.MONOLITH_HWMON_DIR || '/sys/class/hwmon';
  try {
    if (!fs.existsSync(baseDir)) return null;
    const entries = fs.readdirSync(baseDir);
    for (const entry of entries) {
      const devDir = path.join(baseDir, entry);
      if (!fs.existsSync(devDir)) continue;
      const files = fs.readdirSync(devDir).filter((f) => /^power\d+_(input|average)$/.test(f));
      for (const f of files) {
        const raw = readTrimmedFile(path.join(devDir, f));
        const microwatts = raw !== null ? Number(raw) : NaN;
        if (Number.isFinite(microwatts) && microwatts > 0) {
          return Math.round((microwatts / 1_000_000) * 10) / 10;
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

let prevRaplSample: { energyUj: number; timestampMs: number } | null = null;

function readRaplPowerWatts(powercapDirOverride?: string): number | null {
  const baseDir = powercapDirOverride || process.env.MONOLITH_POWERCAP_DIR || '/sys/class/powercap';
  try {
    const pkgEnergyFile = path.join(baseDir, 'intel-rapl', 'intel-rapl:0', 'energy_uj');
    const raw = readTrimmedFile(pkgEnergyFile);
    const energyUj = raw !== null ? Number(raw) : NaN;
    if (!Number.isFinite(energyUj) || energyUj < 0) return null;

    const now = Date.now();
    if (prevRaplSample && now > prevRaplSample.timestampMs && energyUj >= prevRaplSample.energyUj) {
      const dtSec = Math.max(0.25, (now - prevRaplSample.timestampMs) / 1000);
      const deltaJoules = (energyUj - prevRaplSample.energyUj) / 1_000_000;
      prevRaplSample = { energyUj, timestampMs: now };
      const watts = deltaJoules / dtSec;
      if (Number.isFinite(watts) && watts >= 0 && watts < 1500) {
        return Math.round(watts * 10) / 10;
      }
    }
    prevRaplSample = { energyUj, timestampMs: now };
  } catch {
    // ignore
  }
  return null;
}

let prevCpuSample: CpuTicksSample | null = null;

function readCurrentCpuSample(): CpuTicksSample {
  try {
    if (fs.existsSync('/proc/stat')) {
      const content = fs.readFileSync('/proc/stat', 'utf8');
      const parsed = parseProcStatCpu(content);
      if (parsed) return parsed;
    }
  } catch {
    // fallback below
  }
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

export function sampleHardwareSnapshot(opts?: {
  netTelemetry?: NetworkTelemetrySnapshot;
  powerSupplyDir?: string;
  hwmonDir?: string;
  powercapDir?: string;
}): HardwareTelemetrySnapshot {
  const epochMs = Date.now();
  const timestamp = new Date(epochMs).toISOString();

  const currCpu = readCurrentCpuSample();
  const usagePercent = computeCpuUsagePercent(prevCpuSample, currCpu);
  prevCpuSample = currCpu;

  const cpus = os.cpus();
  const rawModel = cpus[0]?.model?.trim();
  const model =
    !rawModel || rawModel.toLowerCase() === 'unknown'
      ? `${cpus.length}-Core ${os.arch().toUpperCase()} Processor`
      : rawModel;
  const rawLoad = os.loadavg();
  const loadAvg: [number, number, number] = [
    Math.round((rawLoad[0] || 0) * 100) / 100,
    Math.round((rawLoad[1] || 0) * 100) / 100,
    Math.round((rawLoad[2] || 0) * 100) / 100,
  ];

  let memory = {
    totalBytes: os.totalmem(),
    availableBytes: os.freemem(),
    usedBytes: Math.max(0, os.totalmem() - os.freemem()),
    usagePercent:
      os.totalmem() > 0 ? Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 1000) / 10 : 0,
  };
  try {
    if (fs.existsSync('/proc/meminfo')) {
      const parsedMem = parseProcMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
      if (parsedMem) {
        memory = parsedMem;
      }
    }
  } catch {
    // fallback already populated
  }

  const net = opts?.netTelemetry || sampleNetworkTelemetry();
  const battery = detectBatteryTelemetry(opts?.powerSupplyDir);

  let power: PowerTelemetry;
  const hwmonWatts = readHwmonPowerWatts(opts?.hwmonDir);
  const raplWatts = readRaplPowerWatts(opts?.powercapDir);

  if (hwmonWatts !== null) {
    power = { watts: hwmonWatts, source: 'hwmon', voltageVolts: null };
  } else if (raplWatts !== null) {
    power = { watts: raplWatts, source: 'rapl', voltageVolts: null };
  } else if (battery.present && battery.powerWatts !== null && battery.powerWatts > 0) {
    power = { watts: battery.powerWatts, source: 'battery_sensor', voltageVolts: null };
  } else {
    power = {
      watts: estimateSystemPowerWatts({
        cpuPercent: usagePercent,
        cpuCores: Math.max(1, cpus.length),
        ramUsedBytes: memory.usedBytes,
        netRxBps: net.rxBytesPerSec,
        netTxBps: net.txBytesPerSec,
      }),
      source: 'estimated',
      voltageVolts: null,
    };
  }

  return {
    timestamp,
    epochMs,
    uptimeSeconds: Math.floor(os.uptime()),
    cpu: {
      usagePercent,
      cores: cpus.length,
      model,
      loadAvg,
      tempC: readCpuTempCelsius(),
    },
    memory,
    network: {
      connected: net.connected,
      interfaceName: net.interfaceName,
      ipv4: net.ipv4,
      rxBytesPerSec: net.rxBytesPerSec,
      txBytesPerSec: net.txBytesPerSec,
      totalRxBytes: net.totalRxBytes,
      totalTxBytes: net.totalTxBytes,
    },
    battery,
    power,
  };
}
