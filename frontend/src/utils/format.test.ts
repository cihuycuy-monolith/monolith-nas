import assert from 'node:assert/strict';
import test from 'node:test';
import { detectDeviceMode, formatBytes, formatDuration, getBreadcrumbs } from './format';

test('formatBytes formats human-readable capacities', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1024 * 1024 * 1.5), '1.5 MB');
  assert.equal(formatBytes(1024 * 1024 * 1024 * 20), '20.0 GB');
});

test('formatDuration formats media playback seconds', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(612), '10:12');
});

test('detectDeviceMode handles breakpoints, coarse pointers, and manual override', () => {
  assert.equal(detectDeviceMode({ width: 390, coarsePointer: true }), 'mobile');
  assert.equal(detectDeviceMode({ width: 900, coarsePointer: true }), 'tablet');
  assert.equal(detectDeviceMode({ width: 1280, coarsePointer: true }), 'tablet');
  assert.equal(detectDeviceMode({ width: 1440, coarsePointer: false }), 'desktop');
  assert.equal(detectDeviceMode({ width: 390, override: 'desktop' }), 'desktop');
  assert.equal(detectDeviceMode({ width: 1440, override: 'mobile' }), 'mobile');
});

test('getBreadcrumbs builds progressive navigation paths', () => {
  assert.deepEqual(getBreadcrumbs(''), []);
  assert.deepEqual(getBreadcrumbs('Projects/2026/Raw'), [
    { label: 'Projects', path: 'Projects' },
    { label: '2026', path: 'Projects/2026' },
    { label: 'Raw', path: 'Projects/2026/Raw' },
  ]);
});
