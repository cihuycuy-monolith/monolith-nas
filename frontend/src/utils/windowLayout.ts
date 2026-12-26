export type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const MIN_WINDOW_WIDTH = 480;
export const MIN_WINDOW_HEIGHT = 320;
export const TOP_BAR_HEIGHT = 32;
export const DOCK_RESERVED_MARGIN = 76;
export const MIN_TITLEBAR_VISIBLE_WIDTH = 50;
export const MIN_TITLEBAR_BOTTOM_OFFSET = 36;

export function getUsableDesktopBounds(
  viewportWidth: number,
  viewportHeight: number,
  dockPosition: 'bottom' | 'left' | 'right' = 'bottom',
  dockAutoHide = false
): DesktopBounds {
  const safeWidth = Math.max(MIN_WINDOW_WIDTH, Math.round(viewportWidth));
  const safeHeight = Math.max(TOP_BAR_HEIGHT + MIN_WINDOW_HEIGHT, Math.round(viewportHeight));

  const minX = !dockAutoHide && dockPosition === 'left' ? DOCK_RESERVED_MARGIN : 0;
  const minY = TOP_BAR_HEIGHT;
  const rightInset = !dockAutoHide && dockPosition === 'right' ? DOCK_RESERVED_MARGIN : 0;
  const bottomInset = !dockAutoHide && dockPosition === 'bottom' ? DOCK_RESERVED_MARGIN : 0;

  const maxX = Math.max(minX + MIN_WINDOW_WIDTH, safeWidth - rightInset);
  const maxY = Math.max(minY + MIN_WINDOW_HEIGHT, safeHeight - bottomInset);

  return { minX, minY, maxX, maxY };
}

/**
 * Normalizes window z-indexes sequentially (10, 11, 12, ...) inside Layer 1
 * while preserving the original array order and moving `focusedId` to the top.
 */
export function normalizeWindowZOrder<T extends { id: string; zIndex: number }>(
  windows: T[],
  focusedId?: string | null
): T[] {
  if (windows.length === 0) return windows;

  const ordered = [...windows].sort((a, b) => {
    if (focusedId) {
      if (a.id === focusedId && b.id !== focusedId) return 1;
      if (b.id === focusedId && a.id !== focusedId) return -1;
    }
    return a.zIndex - b.zIndex;
  });

  const zById = new Map<string, number>();
  ordered.forEach((win, idx) => {
    zById.set(win.id, 10 + idx);
  });

  return windows.map((win) => {
    const nextZ = zById.get(win.id) ?? 10;
    return win.zIndex === nextZ ? win : { ...win, zIndex: nextZ };
  });
}

/**
 * Clamps initial window spawn placement inside usable desktop bounds (respecting Dock margins).
 */
export function clampWindowSpawn(
  x: number,
  y: number,
  width: number,
  height: number,
  bounds: DesktopBounds
): { x: number; y: number } {
  const usableW = Math.max(MIN_WINDOW_WIDTH, bounds.maxX - bounds.minX);
  const usableH = Math.max(MIN_WINDOW_HEIGHT, bounds.maxY - bounds.minY);
  const effW = Math.min(Math.max(MIN_WINDOW_WIDTH, width), usableW);
  const effH = Math.min(Math.max(MIN_WINDOW_HEIGHT, height), usableH);

  const clampedX = Math.min(Math.max(bounds.minX, Math.round(x)), Math.max(bounds.minX, bounds.maxX - effW));
  const clampedY = Math.min(Math.max(bounds.minY, Math.round(y)), Math.max(bounds.minY, bounds.maxY - effH));

  return { x: clampedX, y: clampedY };
}

/**
 * Fluid macOS-style window dragging:
 * - Strictly clamps top edge below Top Bar (y >= TOP_BAR_HEIGHT).
 * - Allows sliding freely underneath the Dock and partially past left/right/bottom screen edges
 *   while preserving at least MIN_TITLEBAR_VISIBLE_WIDTH (50px) horizontally and MIN_TITLEBAR_BOTTOM_OFFSET (36px) vertically.
 */
export function clampWindowMove(
  x: number,
  y: number,
  width: number,
  _height: number,
  viewportWidth: number,
  viewportHeight: number
): { x: number; y: number } {
  const safeViewportW = Math.max(MIN_WINDOW_WIDTH, Math.round(viewportWidth));
  const safeViewportH = Math.max(TOP_BAR_HEIGHT + MIN_TITLEBAR_BOTTOM_OFFSET, Math.round(viewportHeight));
  const effW = Math.max(MIN_WINDOW_WIDTH, Math.round(width));

  const minX = -(effW - MIN_TITLEBAR_VISIBLE_WIDTH);
  const maxX = safeViewportW - MIN_TITLEBAR_VISIBLE_WIDTH;
  const minY = TOP_BAR_HEIGHT;
  const maxY = Math.max(TOP_BAR_HEIGHT, safeViewportH - MIN_TITLEBAR_BOTTOM_OFFSET);

  const clampedX = Math.min(Math.max(minX, Math.round(x)), maxX);
  const clampedY = Math.min(Math.max(minY, Math.round(y)), maxY);

  return { x: clampedX, y: clampedY };
}

export function computeResizedWindowBounds(
  origRect: WindowRect,
  direction: ResizeDirection,
  dx: number,
  dy: number,
  bounds: DesktopBounds
): WindowRect {
  const origLeft = origRect.x;
  const origTop = origRect.y;
  const origRight = origRect.x + Math.max(MIN_WINDOW_WIDTH, origRect.width);
  const origBottom = origRect.y + Math.max(MIN_WINDOW_HEIGHT, origRect.height);

  let nextLeft = origLeft;
  let nextTop = origTop;
  let nextRight = origRight;
  let nextBottom = origBottom;

  if (direction.includes('w')) {
    const maxLeft = origRight - MIN_WINDOW_WIDTH;
    nextLeft = Math.min(Math.max(bounds.minX, Math.round(origLeft + dx)), maxLeft);
  }
  if (direction.includes('e')) {
    const minRight = origLeft + MIN_WINDOW_WIDTH;
    nextRight = Math.max(Math.min(bounds.maxX, Math.round(origRight + dx)), minRight);
  }
  if (direction.includes('n')) {
    const maxTop = origBottom - MIN_WINDOW_HEIGHT;
    nextTop = Math.min(Math.max(bounds.minY, Math.round(origTop + dy)), maxTop);
  }
  if (direction.includes('s')) {
    const minBottom = origTop + MIN_WINDOW_HEIGHT;
    nextBottom = Math.max(Math.min(bounds.maxY, Math.round(origBottom + dy)), minBottom);
  }

  return {
    x: nextLeft,
    y: nextTop,
    width: Math.max(MIN_WINDOW_WIDTH, nextRight - nextLeft),
    height: Math.max(MIN_WINDOW_HEIGHT, nextBottom - nextTop),
  };
}
