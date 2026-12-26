import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DOCK_RESERVED_MARGIN,
  MIN_TITLEBAR_BOTTOM_OFFSET,
  MIN_TITLEBAR_VISIBLE_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  TOP_BAR_HEIGHT,
  clampWindowMove,
  clampWindowSpawn,
  computeResizedWindowBounds,
  getUsableDesktopBounds,
  normalizeWindowZOrder,
} from './windowLayout.ts';

test('normalizeWindowZOrder keeps sequential Layer 1 z-indexes bounded and preserves array order', () => {
  const initial = [
    { id: 'win-a', zIndex: 10 },
    { id: 'win-b', zIndex: 999 },
    { id: 'win-c', zIndex: 42 },
  ];

  const focusedA = normalizeWindowZOrder(initial, 'win-a');
  assert.deepEqual(
    focusedA.map((w) => [w.id, w.zIndex]),
    [
      ['win-a', 12],
      ['win-b', 11],
      ['win-c', 10],
    ]
  );

  const focusedAgain = normalizeWindowZOrder(focusedA, 'win-a');
  assert.deepEqual(
    focusedAgain.map((w) => w.zIndex),
    [12, 11, 10]
  );
  assert.ok(focusedAgain.every((w) => w.zIndex >= 10 && w.zIndex < 20));
});

test('getUsableDesktopBounds respects Top Bar and Dock position', () => {
  const bottomDock = getUsableDesktopBounds(1280, 800, 'bottom', false);
  assert.deepEqual(bottomDock, {
    minX: 0,
    minY: TOP_BAR_HEIGHT,
    maxX: 1280,
    maxY: 800 - DOCK_RESERVED_MARGIN,
  });

  const leftDock = getUsableDesktopBounds(1280, 800, 'left', false);
  assert.deepEqual(leftDock, {
    minX: DOCK_RESERVED_MARGIN,
    minY: TOP_BAR_HEIGHT,
    maxX: 1280,
    maxY: 800,
  });

  const autoHide = getUsableDesktopBounds(1280, 800, 'bottom', true);
  assert.deepEqual(autoHide, {
    minX: 0,
    minY: TOP_BAR_HEIGHT,
    maxX: 1280,
    maxY: 800,
  });
});

test('clampWindowSpawn keeps initial window placement inside usable Dock-safe bounds', () => {
  const bounds = getUsableDesktopBounds(1280, 800, 'bottom', false);
  const spawned = clampWindowSpawn(-40, 5, 600, 400, bounds);
  assert.deepEqual(spawned, { x: 0, y: 32 });

  const bottomClamped = clampWindowSpawn(1000, 600, 600, 400, bounds);
  assert.deepEqual(bottomClamped, {
    x: 1280 - 600,
    y: bounds.maxY - 400,
  });
});

test('clampWindowMove allows macOS-style overhang off left/right/bottom behind Dock while guarding Top Bar and handle visibility', () => {
  // 1. Top Bar guard strictly clamps y >= 32, while partial left overhang (-200) is permitted
  const topLeftAttempt = clampWindowMove(-200, 5, 600, 400, 1280, 800);
  assert.deepEqual(topLeftAttempt, { x: -200, y: TOP_BAR_HEIGHT });

  // 2. Extreme left drag still leaves MIN_TITLEBAR_VISIBLE_WIDTH (50px) grab handle
  const farLeft = clampWindowMove(-900, 120, 600, 400, 1280, 800);
  assert.deepEqual(farLeft, { x: -(600 - MIN_TITLEBAR_VISIBLE_WIDTH), y: 120 });

  // 3. Extreme right drag allows overhanging right edge while retaining >= 50px grab handle
  const farRight = clampWindowMove(1270, 120, 600, 400, 1280, 800);
  assert.deepEqual(farRight, { x: 1280 - MIN_TITLEBAR_VISIBLE_WIDTH, y: 120 });

  // 4. Sliding down beneath the Dock (y=700 makes bottom 1100 > 800-76) is permitted cleanly
  const underDock = clampWindowMove(300, 700, 600, 400, 1280, 800);
  assert.deepEqual(underDock, { x: 300, y: 700 });

  // 5. Extreme bottom drag preserves titlebar handle (viewportHeight - 36)
  const farBottom = clampWindowMove(300, 950, 600, 400, 1280, 800);
  assert.deepEqual(farBottom, { x: 300, y: 800 - MIN_TITLEBAR_BOTTOM_OFFSET });
});

test('computeResizedWindowBounds handles all 8 directions with 480x320 minimum and viewport clamping', () => {
  const bounds = getUsableDesktopBounds(1280, 800, 'bottom', false);
  const orig = { x: 200, y: 120, width: 700, height: 450 };

  const seMin = computeResizedWindowBounds(orig, 'se', -500, -500, bounds);
  assert.deepEqual(seMin, { x: 200, y: 120, width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT });

  const nwClamp = computeResizedWindowBounds(orig, 'nw', -400, -200, bounds);
  assert.deepEqual(nwClamp, {
    x: 0,
    y: 32,
    width: 900,
    height: 538,
  });

  const wMin = computeResizedWindowBounds(orig, 'w', 500, 0, bounds);
  assert.deepEqual(wMin, {
    x: 900 - MIN_WINDOW_WIDTH,
    y: 120,
    width: MIN_WINDOW_WIDTH,
    height: 450,
  });

  const nMin = computeResizedWindowBounds(orig, 'n', 0, 500, bounds);
  assert.deepEqual(nMin, {
    x: 200,
    y: 570 - MIN_WINDOW_HEIGHT,
    width: 700,
    height: MIN_WINDOW_HEIGHT,
  });

  const ne = computeResizedWindowBounds(orig, 'ne', 100, -40, bounds);
  assert.deepEqual(ne, { x: 200, y: 80, width: 800, height: 490 });

  const sw = computeResizedWindowBounds(orig, 'sw', -50, 500, bounds);
  assert.deepEqual(sw, { x: 150, y: 120, width: 750, height: bounds.maxY - 120 });

  const eExpand = computeResizedWindowBounds(orig, 'e', 2000, 0, bounds);
  assert.deepEqual(eExpand, { x: 200, y: 120, width: bounds.maxX - 200, height: 450 });

  const sExpand = computeResizedWindowBounds(orig, 's', 0, 2000, bounds);
  assert.deepEqual(sExpand, { x: 200, y: 120, width: 700, height: bounds.maxY - 120 });
});
