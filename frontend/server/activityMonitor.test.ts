import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compactOldMetrics,
  markCleanShutdown,
  querySystemAnalytics,
  reconcileStartupShutdownState,
  recordAnalyticsTick,
} from './analyticsService.ts';
import type { MonolithPaths } from './config.ts';
import { MonolithDB } from './db.ts';
import {
  computeCpuUsagePercent,
  detectBatteryTelemetry,
  estimateSystemPowerWatts,
  parseProcMeminfo,
  parseProcStatCpu,
  type HardwareTelemetrySnapshot,
} from './hardwareMonitor.ts';
import { createAdminAndSystemRouters } from './routes/admin.ts';
import { createAuthRouter } from './routes/auth.ts';

function createTempMonolithContext() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-activity-test-'));
  const fakeHomeRoot = path.join(tmpRoot, 'linux-home');
  fs.mkdirSync(fakeHomeRoot, { recursive: true });
  const prevHomeRoot = process.env.MONOLITH_SYSTEM_HOME_ROOT;
  process.env.MONOLITH_SYSTEM_HOME_ROOT = fakeHomeRoot;

  const paths: MonolithPaths = {
    storageRoot: path.join(tmpRoot, 'storage'),
    usersDir: path.join(tmpRoot, 'storage', 'users'),
    avatarsDir: path.join(tmpRoot, 'storage', 'avatars'),
    trashDir: path.join(tmpRoot, 'storage', 'trash'),
    wallpapersDir: path.join(tmpRoot, 'storage', 'wallpapers'),
    dbPath: path.join(tmpRoot, 'monolith.db'),
    logsDir: path.join(tmpRoot, 'logs'),
  };
  for (const d of [paths.storageRoot, paths.usersDir, paths.avatarsDir, paths.trashDir, paths.wallpapersDir, paths.logsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const db = new MonolithDB(paths);
  return {
    tmpRoot,
    paths,
    db,
    cleanup: () => {
      db.db.close();
      if (prevHomeRoot === undefined) delete process.env.MONOLITH_SYSTEM_HOME_ROOT;
      else process.env.MONOLITH_SYSTEM_HOME_ROOT = prevHomeRoot;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

function makeSnapshot(overrides?: Partial<HardwareTelemetrySnapshot>): HardwareTelemetrySnapshot {
  const epochMs = overrides?.epochMs ?? Date.now();
  return {
    timestamp: overrides?.timestamp ?? new Date(epochMs).toISOString(),
    epochMs,
    uptimeSeconds: overrides?.uptimeSeconds ?? 3600,
    cpu: {
      usagePercent: 22.5,
      cores: 4,
      model: 'Test Xeon',
      loadAvg: [0.4, 0.35, 0.3],
      tempC: 45,
      ...(overrides?.cpu ?? {}),
    },
    memory: {
      totalBytes: 8 * 1024 ** 3,
      usedBytes: 3 * 1024 ** 3,
      availableBytes: 5 * 1024 ** 3,
      usagePercent: 37.5,
      ...(overrides?.memory ?? {}),
    },
    network: {
      connected: true,
      interfaceName: 'eth0',
      ipv4: '192.168.1.50',
      rxBytesPerSec: 12000,
      txBytesPerSec: 4500,
      totalRxBytes: 500000,
      totalTxBytes: 250000,
      ...(overrides?.network ?? {}),
    },
    battery: {
      present: false,
      name: null,
      percent: null,
      status: 'none',
      powerWatts: null,
      health: null,
      ...(overrides?.battery ?? {}),
    },
    power: {
      watts: 28.4,
      source: 'estimated',
      voltageVolts: null,
      ...(overrides?.power ?? {}),
    },
  };
}

test('parseProcStatCpu, computeCpuUsagePercent, and parseProcMeminfo parse Linux telemetry accurately', () => {
  const s1 = parseProcStatCpu('cpu  1000 0 500 8000 500 0 0 0\ncpu0 250 0 125 2000 125');
  const s2 = parseProcStatCpu('cpu  1400 0 700 8400 500 0 0 0\n');
  assert.ok(s1 && s2);
  // delta total = 11000 - 10000 = 1000; delta idle+iowait = 8900 - 8500 = 400 -> 60.0%
  assert.equal(computeCpuUsagePercent(s1, s2), 60);

  const mem = parseProcMeminfo(
    ['MemTotal:        8000000 kB', 'MemFree:         2000000 kB', 'MemAvailable:    6000000 kB'].join('\n')
  );
  assert.ok(mem);
  assert.equal(mem.totalBytes, 8000000 * 1024);
  assert.equal(mem.availableBytes, 6000000 * 1024);
  assert.equal(mem.usedBytes, 2000000 * 1024);
  assert.equal(mem.usagePercent, 25);

  const watts = estimateSystemPowerWatts({
    cpuPercent: 50,
    cpuCores: 4,
    ramUsedBytes: 4 * 1024 ** 3,
    netRxBps: 125_000_000,
    netTxBps: 0,
  });
  assert.ok(watts > 20 && watts < 120);
});

test('detectBatteryTelemetry returns present:false without battery sysfs and reads present:true with BAT0', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-psu-test-'));
  try {
    // 1. Desktop / AC-only PSU only (Mains, no Battery)
    const acDir = path.join(tmpDir, 'AC');
    fs.mkdirSync(acDir, { recursive: true });
    fs.writeFileSync(path.join(acDir, 'type'), 'Mains\n');
    fs.writeFileSync(path.join(acDir, 'online'), '1\n');
    const noBat = detectBatteryTelemetry(tmpDir);
    assert.equal(noBat.present, false);
    assert.equal(noBat.percent, null);

    // 2. Laptop / UPS with BAT0 present
    const batDir = path.join(tmpDir, 'BAT0');
    fs.mkdirSync(batDir, { recursive: true });
    fs.writeFileSync(path.join(batDir, 'type'), 'Battery\n');
    fs.writeFileSync(path.join(batDir, 'present'), '1\n');
    fs.writeFileSync(path.join(batDir, 'capacity'), '78\n');
    fs.writeFileSync(path.join(batDir, 'status'), 'Discharging\n');
    fs.writeFileSync(path.join(batDir, 'power_now'), '15400000\n');
    fs.writeFileSync(path.join(batDir, 'health'), 'Good\n');

    const withBat = detectBatteryTelemetry(tmpDir);
    assert.equal(withBat.present, true);
    assert.equal(withBat.name, 'BAT0');
    assert.equal(withBat.percent, 78);
    assert.equal(withBat.status, 'Discharging');
    assert.equal(withBat.powerWatts, 15.4);
    assert.equal(withBat.health, 'Good');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('analyticsService records network outages & recoveries, detects power_loss vs battery_depleted, and compacts old samples', () => {
  const ctx = createTempMonolithContext();
  try {
    const t0 = Date.now() - 120_000;
    const boot1 = makeSnapshot({ epochMs: t0, timestamp: new Date(t0).toISOString() });
    reconcileStartupShutdownState(ctx.db, boot1);
    recordAnalyticsTick(ctx.db, boot1);

    // Network drops at t0 + 15s
    const tNetDown = t0 + 15_000;
    recordAnalyticsTick(
      ctx.db,
      makeSnapshot({
        epochMs: tNetDown,
        timestamp: new Date(tNetDown).toISOString(),
        network: {
          connected: false,
          interfaceName: 'eth0',
          ipv4: '0.0.0.0',
          rxBytesPerSec: 0,
          txBytesPerSec: 0,
          totalRxBytes: 500000,
          totalTxBytes: 250000,
        },
      })
    );

    let report = querySystemAnalytics(ctx.db, '24h');
    assert.equal(report.summary.networkIncidentsCount, 1);
    assert.equal(report.summary.openNetworkIssue, true);

    // Network recovers 30s later
    const tNetUp = tNetDown + 30_000;
    recordAnalyticsTick(
      ctx.db,
      makeSnapshot({
        epochMs: tNetUp,
        timestamp: new Date(tNetUp).toISOString(),
        network: {
          connected: true,
          interfaceName: 'eth0',
          ipv4: '192.168.1.50',
          rxBytesPerSec: 2048,
          txBytesPerSec: 1024,
          totalRxBytes: 520000,
          totalTxBytes: 260000,
        },
      })
    );

    report = querySystemAnalytics(ctx.db, '24h');
    assert.equal(report.summary.networkIncidentsCount, 1);
    assert.equal(report.summary.openNetworkIssue, false);
    const netEv = report.events.find((e) => e.eventType === 'network_down');
    assert.ok(netEv);
    assert.equal(netEv.status, 'resolved');
    assert.equal(netEv.durationSec, 30);

    // Simulate abrupt power loss (runtimeCleanShutdown stays '0') and reboot
    const tReboot1 = tNetUp + 20_000;
    reconcileStartupShutdownState(
      ctx.db,
      makeSnapshot({ epochMs: tReboot1, timestamp: new Date(tReboot1).toISOString() })
    );
    report = querySystemAnalytics(ctx.db, 'all');
    assert.equal(report.summary.powerOutageCount, 1);
    assert.equal(report.summary.batteryOutageCount, 0);

    // Simulate battery discharging at 5% before ungraceful shutdown
    recordAnalyticsTick(
      ctx.db,
      makeSnapshot({
        epochMs: tReboot1 + 5_000,
        timestamp: new Date(tReboot1 + 5_000).toISOString(),
        battery: {
          present: true,
          name: 'BAT0',
          percent: 5,
          status: 'Discharging',
          powerWatts: 18,
          health: 'Good',
        },
      })
    );
    const tReboot2 = tReboot1 + 25_000;
    reconcileStartupShutdownState(
      ctx.db,
      makeSnapshot({ epochMs: tReboot2, timestamp: new Date(tReboot2).toISOString() })
    );
    report = querySystemAnalytics(ctx.db, 'all');
    assert.equal(report.summary.batteryOutageCount, 1);
    assert.equal(report.summary.hasBatteryHistory, true);
    assert.equal(report.summary.latestBatteryPercent, 5);

    // Clean shutdown should NOT record an outage on next startup
    markCleanShutdown(ctx.db);
    reconcileStartupShutdownState(
      ctx.db,
      makeSnapshot({ epochMs: tReboot2 + 5_000, timestamp: new Date(tReboot2 + 5_000).toISOString() })
    );
    report = querySystemAnalytics(ctx.db, 'all');
    assert.equal(report.summary.powerOutageCount, 1);
    assert.equal(report.summary.batteryOutageCount, 1);

    // Test compaction of >7d old samples into hourly buckets
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const baseHour = Math.floor(eightDaysAgo / 3_600_000) * 3_600_000;
    const insOld = ctx.db.db.prepare(
      `INSERT INTO hardware_metrics_history
       (recorded_at, epoch_ms, cpu_percent, ram_percent, ram_used_bytes, ram_total_bytes, net_rx_bps, net_tx_bps, net_connected, power_watts, battery_present, battery_percent, battery_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (let i = 0; i < 250; i++) {
      const ts = baseHour + (i % 60) * 1000 + Math.floor(i / 60) * 3_600_000;
      insOld.run(new Date(ts).toISOString(), ts, 10, 40, 2000, 8000, 100, 50, 1, 22, 0, null, '');
    }
    const compactedCount = compactOldMetrics(ctx.db);
    assert.ok(compactedCount > 200);
  } finally {
    ctx.cleanup();
  }
});

test('Activity HTTP API enforces Master Admin RBAC and serves hardware, analytics, search & online green-dot state', async () => {
  const ctx = createTempMonolithContext();
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter({ db: ctx.db, paths: ctx.paths }));
  const adminRouters = createAdminAndSystemRouters({ db: ctx.db, paths: ctx.paths });
  app.use('/api/users', adminRouters.usersRouter);
  app.use('/api/activity', adminRouters.activityRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Setup Master Admin
    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({
        username: 'master',
        displayName: 'Master Admin',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        systemName: 'MONOLITH',
      }),
    });
    assert.equal(setupRes.status, 201);
    const adminCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
    const setupJson = (await setupRes.json()) as { csrfToken: string };
    const adminHeaders = {
      Cookie: adminCookie,
      'X-CSRF-Token': setupJson.csrfToken,
      'X-Requested-With': 'MONOLITH',
      'Content-Type': 'application/json',
    };

    // Create Standard User "budi"
    const createStd = await fetch(`${baseUrl}/api/users/create`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'budi',
        displayName: 'Budi Santoso',
        password: 'StrongPassword123!',
        role: 'standard',
      }),
    });
    assert.equal(createStd.status, 201);

    // Seed one analytics tick
    recordAnalyticsTick(ctx.db, makeSnapshot());

    // 1. Hardware endpoint
    const hwRes = await fetch(`${baseUrl}/api/activity/hardware`, { headers: { Cookie: adminCookie } });
    assert.equal(hwRes.status, 200);
    const hwJson = (await hwRes.json()) as HardwareTelemetrySnapshot;
    assert.equal(typeof hwJson.cpu.usagePercent, 'number');
    assert.equal(typeof hwJson.memory.usagePercent, 'number');
    assert.equal(typeof hwJson.power.watts, 'number');

    // 2. Analytics endpoint
    const anRes = await fetch(`${baseUrl}/api/activity/analytics?range=all`, { headers: { Cookie: adminCookie } });
    assert.equal(anRes.status, 200);
    const anJson = (await anRes.json()) as { summary: { totalSamples: number }; series: unknown[] };
    assert.ok(anJson.summary.totalSamples >= 1);
    assert.ok(Array.isArray(anJson.series));

    // 3. Active Session list with search + online flags (master online, budi offline initially)
    const sessAll = await fetch(`${baseUrl}/api/activity/list?category=all`, { headers: { Cookie: adminCookie } });
    assert.equal(sessAll.status, 200);
    const sessAllJson = (await sessAll.json()) as {
      accounts: Array<{ username: string; isOnline: boolean }>;
      logs: Array<{ action: string }>;
    };
    const masterRow = sessAllJson.accounts.find((a) => a.username === 'master');
    const budiRow = sessAllJson.accounts.find((a) => a.username === 'budi');
    assert.equal(masterRow?.isOnline, true);
    assert.equal(budiRow?.isOnline, false);

    // Search filter matches only budi
    const sessSearch = await fetch(`${baseUrl}/api/activity/list?category=user&search=budi`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(sessSearch.status, 200);
    const searchJson = (await sessSearch.json()) as {
      accounts: Array<{ username: string }>;
      logs: Array<{ action: string }>;
    };
    assert.equal(searchJson.accounts.length, 1);
    assert.equal(searchJson.accounts[0].username, 'budi');
    assert.ok(searchJson.logs.every((l) => l.action.startsWith('user.')));

    // Standard user login -> online status becomes true, and standard user is blocked (403) from /api/activity/*
    const stdLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MONOLITH' },
      body: JSON.stringify({ username: 'budi', password: 'StrongPassword123!' }),
    });
    assert.equal(stdLogin.status, 200);
    const stdCookie = (stdLogin.headers.get('set-cookie') || '').split(';')[0];
    const stdJson = (await stdLogin.json()) as { csrfToken: string };

    const forbidHw = await fetch(`${baseUrl}/api/activity/hardware`, { headers: { Cookie: stdCookie } });
    assert.equal(forbidHw.status, 403);

    const afterLoginSess = await fetch(`${baseUrl}/api/activity/list`, { headers: { Cookie: adminCookie } });
    const afterLoginJson = (await afterLoginSess.json()) as {
      accounts: Array<{ username: string; isOnline: boolean }>;
    };
    assert.equal(afterLoginJson.accounts.find((a) => a.username === 'budi')?.isOnline, true);

    // Standard user logout -> online status returns to false
    await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: stdCookie, 'X-CSRF-Token': stdJson.csrfToken, 'X-Requested-With': 'MONOLITH' },
    });
    const afterLogoutSess = await fetch(`${baseUrl}/api/activity/list`, { headers: { Cookie: adminCookie } });
    const afterLogoutJson = (await afterLogoutSess.json()) as {
      accounts: Array<{ username: string; isOnline: boolean }>;
    };
    assert.equal(afterLogoutJson.accounts.find((a) => a.username === 'budi')?.isOnline, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.cleanup();
  }
});
