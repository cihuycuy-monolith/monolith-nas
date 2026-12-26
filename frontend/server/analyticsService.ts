import type { MonolithDB } from './db.ts';
import { sampleHardwareSnapshot, type HardwareTelemetrySnapshot } from './hardwareMonitor.ts';

export type AnalyticsRange = '1h' | '24h' | '7d' | '30d' | 'all';

export interface AnalyticsSeriesPoint {
  timestamp: string;
  epochMs: number;
  cpuPercent: number;
  ramPercent: number;
  ramUsedBytes: number;
  ramTotalBytes: number;
  netRxBps: number;
  netTxBps: number;
  netConnected: boolean;
  powerWatts: number;
  batteryPresent: boolean;
  batteryPercent: number | null;
}

export interface SystemEventRecord {
  id: number;
  eventType: 'network_down' | 'power_loss' | 'battery_depleted' | 'system_boot';
  severity: string;
  status: 'open' | 'resolved';
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  title: string;
  details: string;
  metadata: Record<string, unknown>;
}

export interface SystemAnalyticsResponse {
  range: AnalyticsRange;
  summary: {
    monitoringSince: string;
    totalSamples: number;
    avgCpuPercent: number;
    peakCpuPercent: number;
    avgRamPercent: number;
    peakRamPercent: number;
    avgPowerWatts: number;
    peakPowerWatts: number;
    totalEstimatedKwh: number;
    avgNetRxBps: number;
    avgNetTxBps: number;
    hasBatteryHistory: boolean;
    latestBatteryPercent: number | null;
    networkIncidentsCount: number;
    openNetworkIssue: boolean;
    powerOutageCount: number;
    batteryOutageCount: number;
    lastBootAt: string;
  };
  series: AnalyticsSeriesPoint[];
  events: SystemEventRecord[];
}

interface RawMetricRow {
  recorded_at: string;
  epoch_ms: number;
  cpu_percent: number;
  ram_percent: number;
  ram_used_bytes: number;
  ram_total_bytes: number;
  net_rx_bps: number;
  net_tx_bps: number;
  net_connected: number;
  power_watts: number;
  battery_present: number;
  battery_percent: number | null;
  battery_status: string;
}

function getRangeStartEpochMs(range: AnalyticsRange, nowMs: number): number {
  switch (range) {
    case '1h':
      return nowMs - 60 * 60 * 1000;
    case '24h':
      return nowMs - 24 * 60 * 60 * 1000;
    case '7d':
      return nowMs - 7 * 24 * 60 * 60 * 1000;
    case '30d':
      return nowMs - 30 * 24 * 60 * 60 * 1000;
    case 'all':
    default:
      return 0;
  }
}

export function reconcileStartupShutdownState(db: MonolithDB, snapshot: HardwareTelemetrySnapshot): void {
  const bootIso = snapshot.timestamp;
  const bootMs = snapshot.epochMs;

  if (!db.getSetting('systemFirstLiveAt', '')) {
    db.setSetting('systemFirstLiveAt', bootIso);
  }

  const cleanFlag = db.getSetting('runtimeCleanShutdown', '1');
  const lastHbIso = db.getSetting('runtimeLastHeartbeatAt', '');
  const lastBatPresent = db.getSetting('runtimeLastBatteryPresent', '0') === '1';
  const lastBatPctRaw = db.getSetting('runtimeLastBatteryPercent', '');
  const lastBatPct = lastBatPctRaw !== '' && Number.isFinite(Number(lastBatPctRaw)) ? Number(lastBatPctRaw) : null;
  const lastBatStatus = db.getSetting('runtimeLastBatteryStatus', '');

  if (lastHbIso && cleanFlag !== '1') {
    const lastHbMs = Date.parse(lastHbIso);
    const durationSec = Number.isFinite(lastHbMs) ? Math.max(1, Math.round((bootMs - lastHbMs) / 1000)) : null;

    if (lastBatPresent && lastBatStatus.toLowerCase() === 'discharging' && lastBatPct !== null && lastBatPct <= 12) {
      db.db
        .prepare(
          `INSERT INTO system_events (event_type, severity, status, started_at, ended_at, duration_sec, title, details, metadata_json)
           VALUES ('battery_depleted', 'critical', 'resolved', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          lastHbIso,
          bootIso,
          durationSec,
          'Shutdown due to depleted battery',
          `Battery was discharging at ${lastBatPct}% before system powered off.`,
          JSON.stringify({ batteryPercent: lastBatPct, lastHeartbeatAt: lastHbIso })
        );
    } else {
      db.db
        .prepare(
          `INSERT INTO system_events (event_type, severity, status, started_at, ended_at, duration_sec, title, details, metadata_json)
           VALUES ('power_loss', 'critical', 'resolved', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          lastHbIso,
          bootIso,
          durationSec,
          'Unexpected power loss detected',
          'System stopped abruptly without a clean shutdown (possible power outage or forced reset).',
          JSON.stringify({ lastHeartbeatAt: lastHbIso, batteryPresent: lastBatPresent, batteryPercent: lastBatPct })
        );
    }
  }

  // If network was marked down before reboot and is now online, close the stale open incident
  if (snapshot.network.connected) {
    const openNetEvents = db.db
      .prepare("SELECT id, started_at FROM system_events WHERE event_type = 'network_down' AND status = 'open'")
      .all() as Array<{ id: number; started_at: string }>;
    for (const ev of openNetEvents) {
      const startMs = Date.parse(ev.started_at);
      const durationSec = Number.isFinite(startMs) ? Math.max(1, Math.round((bootMs - startMs) / 1000)) : null;
      db.db
        .prepare("UPDATE system_events SET status = 'resolved', ended_at = ?, duration_sec = ? WHERE id = ?")
        .run(bootIso, durationSec, ev.id);
    }
  }

  db.setSetting('runtimeCleanShutdown', '0');
  db.setSetting('runtimeLastHeartbeatAt', bootIso);
  db.setSetting('runtimeLastNetConnected', snapshot.network.connected ? '1' : '0');
  db.setSetting('runtimeLastBatteryPresent', snapshot.battery.present ? '1' : '0');
  db.setSetting('runtimeLastBatteryPercent', snapshot.battery.percent !== null ? String(snapshot.battery.percent) : '');
  db.setSetting('runtimeLastBatteryStatus', snapshot.battery.status || '');
  db.setSetting('runtimeLastBootAt', bootIso);
}

export function recordAnalyticsTick(db: MonolithDB, snapshot: HardwareTelemetrySnapshot): void {
  const prevNetConnected = db.getSetting('runtimeLastNetConnected', '1') === '1';
  const nowConnected = snapshot.network.connected;

  // Network incident detection & recovery
  if (!nowConnected) {
    const existingOpen = db.db
      .prepare("SELECT id FROM system_events WHERE event_type = 'network_down' AND status = 'open' LIMIT 1")
      .get() as { id: number } | undefined;
    if (!existingOpen && prevNetConnected) {
      db.db
        .prepare(
          `INSERT INTO system_events (event_type, severity, status, started_at, title, details, metadata_json)
           VALUES ('network_down', 'warning', 'open', ?, ?, ?, ?)`
        )
        .run(
          snapshot.timestamp,
          'Network connection lost',
          `Interface ${snapshot.network.interfaceName} disconnected.`,
          JSON.stringify({ interfaceName: snapshot.network.interfaceName })
        );
    } else if (!existingOpen) {
      db.db
        .prepare(
          `INSERT INTO system_events (event_type, severity, status, started_at, title, details, metadata_json)
           VALUES ('network_down', 'warning', 'open', ?, ?, ?, ?)`
        )
        .run(
          snapshot.timestamp,
          'Network connection lost',
          `Interface ${snapshot.network.interfaceName} disconnected.`,
          JSON.stringify({ interfaceName: snapshot.network.interfaceName })
        );
    }
  } else {
    const openEvents = db.db
      .prepare("SELECT id, started_at FROM system_events WHERE event_type = 'network_down' AND status = 'open'")
      .all() as Array<{ id: number; started_at: string }>;
    for (const ev of openEvents) {
      const startMs = Date.parse(ev.started_at);
      const durationSec = Number.isFinite(startMs) ? Math.max(1, Math.round((snapshot.epochMs - startMs) / 1000)) : null;
      db.db
        .prepare(
          "UPDATE system_events SET status = 'resolved', ended_at = ?, duration_sec = ?, details = ? WHERE id = ?"
        )
        .run(
          snapshot.timestamp,
          durationSec,
          `Connection restored on ${snapshot.network.interfaceName} (${snapshot.network.ipv4}).`,
          ev.id
        );
    }
  }

  db.db
    .prepare(
      `INSERT INTO hardware_metrics_history
       (recorded_at, epoch_ms, cpu_percent, ram_percent, ram_used_bytes, ram_total_bytes, net_rx_bps, net_tx_bps, net_connected, power_watts, battery_present, battery_percent, battery_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      snapshot.timestamp,
      snapshot.epochMs,
      snapshot.cpu.usagePercent,
      snapshot.memory.usagePercent,
      snapshot.memory.usedBytes,
      snapshot.memory.totalBytes,
      snapshot.network.rxBytesPerSec,
      snapshot.network.txBytesPerSec,
      snapshot.network.connected ? 1 : 0,
      snapshot.power.watts,
      snapshot.battery.present ? 1 : 0,
      snapshot.battery.percent,
      snapshot.battery.status || ''
    );

  db.setSetting('runtimeLastHeartbeatAt', snapshot.timestamp);
  db.setSetting('runtimeLastNetConnected', nowConnected ? '1' : '0');
  db.setSetting('runtimeLastBatteryPresent', snapshot.battery.present ? '1' : '0');
  db.setSetting('runtimeLastBatteryPercent', snapshot.battery.percent !== null ? String(snapshot.battery.percent) : '');
  db.setSetting('runtimeLastBatteryStatus', snapshot.battery.status || '');
}

export function markCleanShutdown(db: MonolithDB): void {
  db.setSetting('runtimeCleanShutdown', '1');
  db.setSetting('runtimeLastHeartbeatAt', new Date().toISOString());
}

function downsampleRows(rows: RawMetricRow[], maxPoints = 96): AnalyticsSeriesPoint[] {
  if (rows.length <= maxPoints) {
    return rows.map((r) => ({
      timestamp: r.recorded_at,
      epochMs: r.epoch_ms,
      cpuPercent: Math.round(r.cpu_percent * 10) / 10,
      ramPercent: Math.round(r.ram_percent * 10) / 10,
      ramUsedBytes: r.ram_used_bytes,
      ramTotalBytes: r.ram_total_bytes,
      netRxBps: r.net_rx_bps,
      netTxBps: r.net_tx_bps,
      netConnected: Boolean(r.net_connected),
      powerWatts: Math.round(r.power_watts * 10) / 10,
      batteryPresent: Boolean(r.battery_present),
      batteryPercent: r.battery_percent !== null && r.battery_percent !== undefined ? Math.round(r.battery_percent * 10) / 10 : null,
    }));
  }

  const bucketSize = Math.ceil(rows.length / maxPoints);
  const out: AnalyticsSeriesPoint[] = [];
  for (let i = 0; i < rows.length; i += bucketSize) {
    const slice = rows.slice(i, i + bucketSize);
    const n = slice.length;
    const mid = slice[Math.floor(n / 2)];
    const batRows = slice.filter((r) => r.battery_present && r.battery_percent !== null);
    out.push({
      timestamp: mid.recorded_at,
      epochMs: mid.epoch_ms,
      cpuPercent: Math.round((slice.reduce((s, r) => s + r.cpu_percent, 0) / n) * 10) / 10,
      ramPercent: Math.round((slice.reduce((s, r) => s + r.ram_percent, 0) / n) * 10) / 10,
      ramUsedBytes: Math.round(slice.reduce((s, r) => s + r.ram_used_bytes, 0) / n),
      ramTotalBytes: mid.ram_total_bytes,
      netRxBps: Math.round(slice.reduce((s, r) => s + r.net_rx_bps, 0) / n),
      netTxBps: Math.round(slice.reduce((s, r) => s + r.net_tx_bps, 0) / n),
      netConnected: slice.every((r) => r.net_connected === 1),
      powerWatts: Math.round((slice.reduce((s, r) => s + r.power_watts, 0) / n) * 10) / 10,
      batteryPresent: batRows.length > 0,
      batteryPercent:
        batRows.length > 0
          ? Math.round((batRows.reduce((s, r) => s + (r.battery_percent || 0), 0) / batRows.length) * 10) / 10
          : null,
    });
  }
  return out;
}

export function compactOldMetrics(db: MonolithDB, retentionRawMs = 7 * 24 * 60 * 60 * 1000): number {
  const cutoff = Date.now() - retentionRawMs;
  const countRow = db.db
    .prepare('SELECT COUNT(*) as count FROM hardware_metrics_history WHERE epoch_ms < ?')
    .get(cutoff) as { count: number };
  if (countRow.count < 240) return 0;

  const oldRows = db.db
    .prepare('SELECT * FROM hardware_metrics_history WHERE epoch_ms < ? ORDER BY epoch_ms ASC')
    .all(cutoff) as unknown as RawMetricRow[];

  // Group into 1-hour buckets
  const buckets = new Map<number, RawMetricRow[]>();
  for (const r of oldRows) {
    const hourKey = Math.floor(r.epoch_ms / 3_600_000) * 3_600_000;
    const arr = buckets.get(hourKey);
    if (arr) arr.push(r);
    else buckets.set(hourKey, [r]);
  }

  let deleted = 0;
  db.db.exec('BEGIN IMMEDIATE');
  try {
    const delStmt = db.db.prepare('DELETE FROM hardware_metrics_history WHERE epoch_ms < ?');
    const insStmt = db.db.prepare(
      `INSERT INTO hardware_metrics_history
       (recorded_at, epoch_ms, cpu_percent, ram_percent, ram_used_bytes, ram_total_bytes, net_rx_bps, net_tx_bps, net_connected, power_watts, battery_present, battery_percent, battery_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    delStmt.run(cutoff);
    for (const [hourMs, group] of buckets.entries()) {
      const n = group.length;
      const batGroup = group.filter((r) => r.battery_present && r.battery_percent !== null);
      insStmt.run(
        new Date(hourMs).toISOString(),
        hourMs,
        group.reduce((s, r) => s + r.cpu_percent, 0) / n,
        group.reduce((s, r) => s + r.ram_percent, 0) / n,
        Math.round(group.reduce((s, r) => s + r.ram_used_bytes, 0) / n),
        group[n - 1].ram_total_bytes,
        Math.round(group.reduce((s, r) => s + r.net_rx_bps, 0) / n),
        Math.round(group.reduce((s, r) => s + r.net_tx_bps, 0) / n),
        group.every((r) => r.net_connected === 1) ? 1 : 0,
        group.reduce((s, r) => s + r.power_watts, 0) / n,
        batGroup.length > 0 ? 1 : 0,
        batGroup.length > 0 ? batGroup.reduce((s, r) => s + (r.battery_percent || 0), 0) / batGroup.length : null,
        batGroup.length > 0 ? batGroup[batGroup.length - 1].battery_status : ''
      );
    }
    db.db.exec('COMMIT');
    deleted = oldRows.length - buckets.size;
  } catch (err) {
    db.db.exec('ROLLBACK');
    throw err;
  }
  return Math.max(0, deleted);
}

export function querySystemAnalytics(db: MonolithDB, range: AnalyticsRange = '24h'): SystemAnalyticsResponse {
  const nowMs = Date.now();
  const minEpoch = getRangeStartEpochMs(range, nowMs);

  const rows = db.db
    .prepare(
      'SELECT recorded_at, epoch_ms, cpu_percent, ram_percent, ram_used_bytes, ram_total_bytes, net_rx_bps, net_tx_bps, net_connected, power_watts, battery_present, battery_percent, battery_status FROM hardware_metrics_history WHERE epoch_ms >= ? ORDER BY epoch_ms ASC'
    )
    .all(minEpoch) as unknown as RawMetricRow[];

  const series = downsampleRows(rows, 96);

  const firstSampleRow = db.db
    .prepare('SELECT recorded_at FROM hardware_metrics_history ORDER BY epoch_ms ASC LIMIT 1')
    .get() as { recorded_at: string } | undefined;

  const monitoringSince = db.getSetting('systemFirstLiveAt', '') || firstSampleRow?.recorded_at || new Date(nowMs).toISOString();
  const lastBootAt = db.getSetting('runtimeLastBootAt', monitoringSince);

  const n = rows.length;
  const avgCpuPercent = n > 0 ? Math.round((rows.reduce((s, r) => s + r.cpu_percent, 0) / n) * 10) / 10 : 0;
  const peakCpuPercent = n > 0 ? Math.round(Math.max(...rows.map((r) => r.cpu_percent)) * 10) / 10 : 0;
  const avgRamPercent = n > 0 ? Math.round((rows.reduce((s, r) => s + r.ram_percent, 0) / n) * 10) / 10 : 0;
  const peakRamPercent = n > 0 ? Math.round(Math.max(...rows.map((r) => r.ram_percent)) * 10) / 10 : 0;
  const avgPowerWatts = n > 0 ? Math.round((rows.reduce((s, r) => s + r.power_watts, 0) / n) * 10) / 10 : 0;
  const peakPowerWatts = n > 0 ? Math.round(Math.max(...rows.map((r) => r.power_watts)) * 10) / 10 : 0;
  const avgNetRxBps = n > 0 ? Math.round(rows.reduce((s, r) => s + r.net_rx_bps, 0) / n) : 0;
  const avgNetTxBps = n > 0 ? Math.round(rows.reduce((s, r) => s + r.net_tx_bps, 0) / n) : 0;

  // Estimate kWh energy integrated over consecutive samples in this window
  let totalWh = 0;
  for (let i = 1; i < rows.length; i++) {
    const dtHours = Math.min(2, Math.max(0, (rows[i].epoch_ms - rows[i - 1].epoch_ms) / 3_600_000));
    totalWh += ((rows[i].power_watts + rows[i - 1].power_watts) / 2) * dtHours;
  }
  const totalEstimatedKwh = Math.round((totalWh / 1000) * 1000) / 1000;

  const batteryRows = rows.filter((r) => r.battery_present === 1 && r.battery_percent !== null);
  const hasBatteryHistory = batteryRows.length > 0;
  const latestBatteryPercent =
    hasBatteryHistory ? Math.round((batteryRows[batteryRows.length - 1].battery_percent || 0) * 10) / 10 : null;

  const rawEvents = db.db
    .prepare('SELECT * FROM system_events ORDER BY started_at DESC LIMIT 100')
    .all() as Array<{
    id: number;
    event_type: 'network_down' | 'power_loss' | 'battery_depleted' | 'system_boot';
    severity: string;
    status: 'open' | 'resolved';
    started_at: string;
    ended_at: string | null;
    duration_sec: number | null;
    title: string;
    details: string;
    metadata_json: string;
  }>;

  const events: SystemEventRecord[] = rawEvents.map((e) => {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(e.metadata_json || '{}');
    } catch {
      metadata = {};
    }
    return {
      id: e.id,
      eventType: e.event_type,
      severity: e.severity,
      status: e.status,
      startedAt: e.started_at,
      endedAt: e.ended_at,
      durationSec: e.duration_sec,
      title: e.title,
      details: e.details,
      metadata,
    };
  });

  const networkIncidentsCount = events.filter((e) => e.eventType === 'network_down').length;
  const openNetworkIssue = events.some((e) => e.eventType === 'network_down' && e.status === 'open');
  const powerOutageCount = events.filter((e) => e.eventType === 'power_loss').length;
  const batteryOutageCount = events.filter((e) => e.eventType === 'battery_depleted').length;

  return {
    range,
    summary: {
      monitoringSince,
      totalSamples: n,
      avgCpuPercent,
      peakCpuPercent,
      avgRamPercent,
      peakRamPercent,
      avgPowerWatts,
      peakPowerWatts,
      totalEstimatedKwh,
      avgNetRxBps,
      avgNetTxBps,
      hasBatteryHistory,
      latestBatteryPercent,
      networkIncidentsCount,
      openNetworkIssue,
      powerOutageCount,
      batteryOutageCount,
      lastBootAt,
    },
    series,
    events,
  };
}

export class HardwareAnalyticsScheduler {
  private db: MonolithDB;
  private timer: NodeJS.Timeout | null = null;
  private compactTimer: NodeJS.Timeout | null = null;

  constructor(db: MonolithDB) {
    this.db = db;
  }

  public start(intervalMs = 15_000): void {
    const initial = sampleHardwareSnapshot();
    reconcileStartupShutdownState(this.db, initial);
    recordAnalyticsTick(this.db, initial);

    this.timer = setInterval(() => {
      try {
        const snap = sampleHardwareSnapshot();
        recordAnalyticsTick(this.db, snap);
      } catch {
        // Keep background collector resilient
      }
    }, intervalMs);
    this.timer.unref?.();

    this.compactTimer = setInterval(() => {
      try {
        compactOldMetrics(this.db);
      } catch {
        // ignore compaction error
      }
    }, 6 * 60 * 60 * 1000);
    this.compactTimer.unref?.();
  }

  public stopCleanly(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.compactTimer) {
      clearInterval(this.compactTimer);
      this.compactTimer = null;
    }
    markCleanShutdown(this.db);
  }
}
