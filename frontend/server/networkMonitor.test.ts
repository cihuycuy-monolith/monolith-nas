import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRatePerSec, parseProcNetDev, sampleNetworkTelemetry } from './networkMonitor.ts';

test('parseProcNetDev parses real interface counters and ignores loopback', () => {
  const sample = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 123456    1000    0    0    0     0          0         0   123456    1000    0    0    0     0       0          0',
    '  eth0: 987654321 54000   0    0    0     0          0         0 123456789  32000   0    0    0     0       0          0',
    ' wlan0:   1024       12   0    0    0     0          0         0     2048     24   0    0    0     0       0          0',
  ].join('\n');

  const parsed = parseProcNetDev(sample);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { name: 'eth0', rxBytes: 987654321, txBytes: 123456789 });
  assert.deepEqual(parsed[1], { name: 'wlan0', rxBytes: 1024, txBytes: 2048 });
});

test('computeRatePerSec calculates clean non-negative byte rates', () => {
  assert.equal(computeRatePerSec(1000, 3000, 1000), 2000);
  assert.equal(computeRatePerSec(5000, 1000, 1000), 0);
  assert.equal(computeRatePerSec(0, 1024, 0), 0);
});

test('sampleNetworkTelemetry returns valid snapshot fields', () => {
  const snap = sampleNetworkTelemetry();
  assert.equal(typeof snap.connected, 'boolean');
  assert.equal(typeof snap.interfaceName, 'string');
  assert.equal(typeof snap.ipv4, 'string');
  assert.ok(snap.rxBytesPerSec >= 0);
  assert.ok(snap.txBytesPerSec >= 0);
  assert.ok(snap.timestamp > 0);
});
