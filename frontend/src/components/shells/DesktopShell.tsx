import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Maximize2,
  Minimize2,
  Minus,
  PanelRight,
  X,
} from 'lucide-react';
import {
  MonolithAppTile,
  getAppById,
  getAppDisplayName,
  getVisibleApps,
  isDynamicAppId,
} from '../../config/apps';
import { resolveWallpaper } from '../../config/wallpapers';
import { useI18n } from '../../i18n/I18nContext';
import {
  DEFAULT_DOCK_APP_IDS,
  type AppId,
  type InstalledAppItem,
  type SafeUser,
  type SmartSearchFileHit,
  type StorageFormatTarget,
  type StorageOverview,
  type UploadJob,
  type WindowState,
} from '../../types/monolith';
import { LaunchpadOverlay } from './LaunchpadOverlay';
import { SystemControlPanel } from './SystemControlPanel';
import {
  type ResizeDirection,
  type WindowRect,
  clampWindowMove,
  computeResizedWindowBounds,
  getUsableDesktopBounds,
} from '../../utils/windowLayout';

interface DesktopShellProps {
  user: SafeUser;
  systemName: string;
  storageOverview: StorageOverview | null;
  trashCount?: number;
  installedApps?: InstalledAppItem[];
  uploadJobs: UploadJob[];
  onClearCompletedUploads: () => void;
  onCancelUploadJob: (jobId: string) => void;
  windows: WindowState[];
  activeWindowId: string | null;
  onOpenApp: (
    appId: AppId,
    launchContext?: WindowState['launchContext'],
    options?: { forceNewWindow?: boolean }
  ) => void;
  onAddToDock?: (appId: AppId) => void;
  onRemoveFromDock?: (appId: AppId) => void;
  onOpenFileResult?: (hit: SmartSearchFileHit) => void;
  onAppCreated?: (app: InstalledAppItem) => void;
  onFormatDrive?: (target: StorageFormatTarget) => void;
  onFocusWindow: (id: string) => void;
  onCloseWindow: (id: string) => void;
  onMinimizeWindow: (id: string) => void;
  onMaximizeWindow: (id: string) => void;
  onMoveWindow: (id: string, x: number, y: number) => void;
  onUpdateWindowBounds: (id: string, rect: WindowRect) => void;
  onLogout: () => void;
  renderApp: (win: WindowState) => React.ReactNode;
}

type MenuKey = 'monolith' | null;

export const DesktopShell: React.FC<DesktopShellProps> = ({
  user,
  systemName,
  storageOverview,
  trashCount = 0,
  installedApps = [],
  uploadJobs,
  onClearCompletedUploads,
  onCancelUploadJob,
  windows,
  activeWindowId,
  onOpenApp,
  onAddToDock,
  onRemoveFromDock,
  onOpenFileResult,
  onAppCreated,
  onFormatDrive,
  onFocusWindow,
  onCloseWindow,
  onMinimizeWindow,
  onMaximizeWindow,
  onMoveWindow,
  onUpdateWindowBounds,
  onLogout,
  renderApp,
}) => {
  const { language, t } = useI18n();
  const [openMenu, setOpenMenu] = useState<MenuKey>(null);
  const [controlPanelOpen, setControlPanelOpen] = useState(false);
  const [launchpadOpen, setLaunchpadOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [dockItemContextMenu, setDockItemContextMenu] = useState<{
    appId: AppId;
    x: number;
    y: number;
  } | null>(null);
  const [dockDropHighlight, setDockDropHighlight] = useState(false);
  const [dockHoveredIdx, setDockHoveredIdx] = useState<number | null>(null);
  const [hoveredPopupAppId, setHoveredPopupAppId] = useState<AppId | null>(null);
  const [clock, setClock] = useState(() => new Date());
  const controlTriggerRef = useRef<HTMLButtonElement>(null);
  const controlPanelRef = useRef<HTMLElement>(null);
  const dockNavRef = useRef<HTMLElement>(null);
  const dockPopupTimerRef = useRef<number | null>(null);

  const cancelDockPopupClose = () => {
    if (dockPopupTimerRef.current !== null) {
      window.clearTimeout(dockPopupTimerRef.current);
      dockPopupTimerRef.current = null;
    }
  };

  const scheduleDockPopupClose = () => {
    cancelDockPopupClose();
    dockPopupTimerRef.current = window.setTimeout(() => {
      setHoveredPopupAppId(null);
      dockPopupTimerRef.current = null;
    }, 140);
  };

  useEffect(() => {
    return () => {
      if (dockPopupTimerRef.current !== null) {
        window.clearTimeout(dockPopupTimerRef.current);
      }
    };
  }, []);

  const activeUploadJobs = uploadJobs.filter((j) => j.status === 'uploading');
  const isUploading = activeUploadJobs.length > 0;
  const activeTotalBytes = activeUploadJobs.reduce((sum, j) => sum + j.totalBytes, 0);
  const activeUploadedBytes = activeUploadJobs.reduce((sum, j) => sum + j.uploadedBytes, 0);
  const uploadPercent =
    activeTotalBytes > 0
      ? Math.min(100, Math.round((activeUploadedBytes / activeTotalBytes) * 100))
      : isUploading
        ? 50
        : 0;
  const hasRecentFailures = uploadJobs.some((j) => j.failures.length > 0);

  const activeWin = windows.find((w) => w.id === activeWindowId && !w.minimized) || null;
  const activeAppLabel = activeWin
    ? getAppDisplayName(activeWin.appId, t, installedApps)
    : t('app.workspace');
  const wallpaper = resolveWallpaper(user.preferences.wallpaper);
  const visibleApps = useMemo(
    () => getVisibleApps(user.role, installedApps),
    [user.role, installedApps]
  );

  // Strict Mutual Exclusion: Dock displays ONLY visible apps present in user's dockAppIds
  const activeDockIds = user.preferences.dockAppIds ?? DEFAULT_DOCK_APP_IDS;
  const dockApps = useMemo(() => {
    const byId = new Map(visibleApps.map((app) => [app.id, app]));
    const resolved = [];
    for (const id of activeDockIds) {
      const match = byId.get(id as AppId);
      if (match) resolved.push(match);
    }
    // Aplikasi yang sedang terbuka tetapi tidak di-pin ikut tampil selama jendelanya ada;
    // di App Launcher ia tetap tercantum.
    for (const win of windows) {
      const match = byId.get(win.appId);
      if (match && !resolved.includes(match)) resolved.push(match);
    }
    return resolved;
  }, [visibleApps, activeDockIds, windows]);

  const dockPosition = user.preferences.dockPosition || 'bottom';
  const dockAutoHide = user.preferences.dockAutoHide;

  useEffect(() => {
    const timer = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setLaunchpadOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setOpenMenu(null);
        setContextMenu(null);
        setDockItemContextMenu(null);
        setControlPanelOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!controlPanelOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        controlPanelRef.current?.contains(target) ||
        controlTriggerRef.current?.contains(target) ||
        (target instanceof Element && target.closest('[data-control-panel-portal="true"]'))
      ) {
        return;
      }
      setControlPanelOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [controlPanelOpen]);

  // Drag & 8-way resize refs
  const dragState = useRef<{
    type: 'move' | 'resize';
    direction?: ResizeDirection;
    winId: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
  } | null>(null);

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const ds = dragState.current;
      if (!ds) return;
      const dx = e.clientX - ds.startX;
      const dy = e.clientY - ds.startY;
      if (ds.type === 'move') {
        // Fluid macOS-style window dragging: free to slide behind Dock & overhang left/right
        const clamped = clampWindowMove(
          ds.origX + dx,
          ds.origY + dy,
          ds.origW,
          ds.origH,
          window.innerWidth,
          window.innerHeight
        );
        onMoveWindow(ds.winId, clamped.x, clamped.y);
      } else if (ds.direction) {
        const bounds = getUsableDesktopBounds(window.innerWidth, window.innerHeight, dockPosition, dockAutoHide);
        const nextRect = computeResizedWindowBounds(
          { x: ds.origX, y: ds.origY, width: ds.origW, height: ds.origH },
          ds.direction,
          dx,
          dy,
          bounds
        );
        onUpdateWindowBounds(ds.winId, nextRect);
      }
    };
    const onPointerUp = () => {
      dragState.current = null;
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [dockAutoHide, dockPosition, onMoveWindow, onUpdateWindowBounds]);

  const wallpaperTime = clock.toLocaleTimeString(language, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const wallpaperDate = clock.toLocaleDateString(language, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  const renderMenuDropdown = () => {
    if (!openMenu) return null;
    const itemCls =
      'w-full text-left px-3 py-1.5 text-xs rounded-md hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950 transition-colors flex items-center justify-between gap-4';

    return (
      <div
        className="fixed inset-0 z-[1000]"
        onClick={() => setOpenMenu(null)}
      >
        <div
          data-testid="monolith-brand-menu"
          onClick={(e) => e.stopPropagation()}
          className="absolute top-8 left-2 min-w-[200px] rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white/95 dark:bg-neutral-900/95 monolith-glass p-1.5 shadow-2xl text-neutral-900 dark:text-neutral-100"
        >
          <button
            type="button"
            className={itemCls}
            onClick={() => {
              onOpenApp('settings', { settingsSection: 'about', requestNonce: Date.now() });
              setOpenMenu(null);
            }}
          >
            <span>{t('shell.aboutNas', { name: 'MonolithOS' })}</span>
          </button>
        </div>
      </div>
    );
  };

  const dockIsVertical = dockPosition === 'left' || dockPosition === 'right';
  const dockContainerPosition =
    dockPosition === 'left'
      ? `left-2 top-1/2 -translate-y-1/2 flex-col ${dockAutoHide && !launchpadOpen ? 'opacity-20 hover:opacity-100 -translate-x-10 hover:translate-x-0' : ''}`
      : dockPosition === 'right'
        ? `right-2 top-1/2 -translate-y-1/2 flex-col ${dockAutoHide && !launchpadOpen ? 'opacity-20 hover:opacity-100 translate-x-10 hover:translate-x-0' : ''}`
        : `bottom-2.5 left-1/2 -translate-x-1/2 flex-row ${dockAutoHide && !launchpadOpen ? 'opacity-20 hover:opacity-100 translate-y-11 hover:translate-y-0' : ''}`;

  const isLightWallpaper = wallpaper.tone === 'light';

  return (
    <div
      className="relative isolate h-screen w-screen overflow-hidden select-none bg-neutral-100 dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100"
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest('[data-window]') || (e.target as HTMLElement).closest('nav[data-testid="desktop-dock"]')) {
          return;
        }
        e.preventDefault();
        setDockItemContextMenu(null);
        setContextMenu({ x: Math.min(e.clientX, window.innerWidth - 200), y: Math.min(e.clientY, window.innerHeight - 180) });
      }}
      onClick={() => {
        if (contextMenu) setContextMenu(null);
        if (dockItemContextMenu) setDockItemContextMenu(null);
      }}
    >
      {/* Wallpaper */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{ background: wallpaper.cssBackground }}
      />
      {wallpaper.src && (
        <img
          src={wallpaper.src}
          alt=""
          referrerPolicy="no-referrer"
          className={`pointer-events-none absolute inset-0 h-full w-full ${
            user.preferences.wallpaperFit === 'contain'
              ? 'object-contain'
              : user.preferences.wallpaperFit === 'center'
                ? 'object-none'
                : 'object-cover'
          }`}
        />
      )}

      {/* Centered Architectural Wallpaper Clock & Date */}
      <div
        data-testid="desktop-wallpaper-clock"
        aria-label="Current system date and time"
        className="pointer-events-none fixed inset-0 z-[5] flex items-center justify-center pb-14 px-6"
      >
        <div
          className={`flex flex-col items-center text-center select-none ${
            isLightWallpaper
              ? 'text-neutral-950/90 drop-shadow-[0_2px_18px_rgba(255,255,255,0.75)]'
              : 'text-white/95 drop-shadow-[0_4px_28px_rgba(0,0,0,0.55)]'
          }`}
        >
          <time
            dateTime={clock.toISOString()}
            className="text-[clamp(3.75rem,8.5vw,6.75rem)] font-light leading-none tracking-[-0.04em] tabular-nums"
          >
            {wallpaperTime}
          </time>
          <div
            aria-hidden="true"
            className={`my-3 h-px w-14 ${isLightWallpaper ? 'bg-neutral-950/25' : 'bg-white/30'}`}
          />
          <p
            className={`text-sm sm:text-base font-medium tracking-[0.03em] ${
              isLightWallpaper ? 'text-neutral-800/85' : 'text-white/80'
            }`}
          >
            {wallpaperDate}
          </p>
        </div>
      </div>

      {/* Top Menu Bar (Layer 2: z-[100]) */}
      <header className="relative z-[100] flex h-8 w-full items-center justify-between border-b border-black/10 dark:border-white/10 bg-white/75 dark:bg-neutral-950/75 monolith-glass px-3 text-xs select-none">
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="monolith-brand-trigger"
            onClick={() => {
              setControlPanelOpen(false);
              setOpenMenu(openMenu === 'monolith' ? null : 'monolith');
            }}
            className="flex items-center gap-1.5 rounded px-2 py-1 font-semibold tracking-tight hover:bg-black/5 dark:hover:bg-white/10 whitespace-nowrap shrink-0"
          >
            <span className="inline-block h-2.5 w-2.5 rounded-[2px] bg-neutral-900 dark:bg-white" aria-hidden="true" />
            <span>{systemName}</span>
          </button>

          <span data-testid="desktop-active-app-label" className="px-2 font-semibold text-neutral-900 dark:text-white whitespace-nowrap shrink-0">
            {activeAppLabel}
          </span>
        </div>

        <div className="flex items-center">
          <button
            ref={controlTriggerRef}
            type="button"
            data-testid="control-panel-trigger"
            aria-expanded={controlPanelOpen}
            aria-label={isUploading ? `Control Panel: uploading ${uploadPercent}%` : 'Control Panel'}
            onClick={() => {
              setOpenMenu(null);
              setControlPanelOpen((v) => !v);
            }}
            className={`relative flex items-center justify-center rounded px-2 py-1 text-neutral-800 dark:text-neutral-200 hover:bg-black/5 dark:hover:bg-white/10 shrink-0 overflow-hidden transition-colors ${
              controlPanelOpen ? 'bg-black/10 dark:bg-white/15' : ''
            }`}
          >
            <PanelRight className={`w-4 h-4 ${isUploading ? 'animate-pulse text-neutral-950 dark:text-white' : ''}`} />
            {!isUploading && hasRecentFailures && (
              <span aria-hidden="true" className="ml-1 h-1.5 w-1.5 rounded-full bg-neutral-900 dark:bg-white" />
            )}
            {isUploading && (
              <span
                aria-hidden="true"
                className="absolute bottom-0 left-0 h-[2px] bg-neutral-900 dark:bg-white transition-all duration-200"
                style={{ width: `${uploadPercent}%` }}
              />
            )}
          </button>
        </div>
      </header>

      {renderMenuDropdown()}

      {/* Floating Right Control Sidebar-Box */}
      <AnimatePresence>
        {controlPanelOpen && (
          <SystemControlPanel
            ref={controlPanelRef}
            user={user}
            storageOverview={storageOverview}
            uploadJobs={uploadJobs}
            onClose={() => setControlPanelOpen(false)}
            onOpenAccountPreferences={() => {
              onOpenApp('settings', { settingsSection: 'users', requestNonce: Date.now() });
            }}
            onFormatDrive={onFormatDrive}
            onLogout={onLogout}
            onClearFinished={onClearCompletedUploads}
            onCancelJob={onCancelUploadJob}
          />
        )}
      </AnimatePresence>

      {/* Layer 1 (z-[10]): Application Windows — isolated stacking context so windows stay strictly below Top Bar & Dock */}
      <div data-testid="desktop-windows-layer" className="fixed inset-0 z-[10] pointer-events-none">
        {windows.map((win) => {
          const isFocused = !win.minimized && win.id === activeWindowId;
          const localizedTitle = getAppDisplayName(win.appId, t, installedApps);
          const def = visibleApps.find((a) => a.id === win.appId) || getAppById(win.appId, installedApps);
          const posStyle: React.CSSProperties = win.maximized
            ? {
                top: 32,
                left: dockPosition === 'left' && !dockAutoHide ? 76 : 0,
                right: dockPosition === 'right' && !dockAutoHide ? 76 : 0,
                bottom: dockPosition === 'bottom' && !dockAutoHide ? 76 : 0,
                zIndex: win.zIndex,
              }
            : {
                top: win.y,
                left: win.x,
                width: win.width,
                height: win.height,
                zIndex: win.zIndex,
              };

          return (
            <motion.section
              key={win.id}
              data-window={win.appId}
              data-window-id={win.id}
              data-minimized={win.minimized ? 'true' : 'false'}
              aria-label={localizedTitle}
              aria-hidden={win.minimized}
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.14 }}
              onPointerDown={() => {
                if (!win.minimized) onFocusWindow(win.id);
              }}
              style={{
                ...posStyle,
                display: win.minimized ? 'none' : 'flex',
                pointerEvents: win.minimized ? 'none' : 'auto',
              }}
              className={`fixed flex-col overflow-hidden rounded-2xl border transition-shadow ${
                isFocused
                  ? 'border-neutral-300/90 dark:border-neutral-700/90 shadow-[0_24px_70px_rgba(0,0,0,0.38)]'
                  : 'border-neutral-300/60 dark:border-neutral-800/70 shadow-lg opacity-[0.97]'
              } bg-white/95 dark:bg-neutral-900/95 monolith-glass`}
            >
              {/* Window Title Bar */}
              <div
                data-window-titlebar={win.id}
                onPointerDown={(e) => {
                  if (win.maximized || (e.target as HTMLElement).closest('button')) return;
                  onFocusWindow(win.id);
                  dragState.current = {
                    type: 'move',
                    winId: win.id,
                    startX: e.clientX,
                    startY: e.clientY,
                    origX: win.x,
                    origY: win.y,
                    origW: win.width,
                    origH: win.height,
                  };
                }}
                onDoubleClick={() => onMaximizeWindow(win.id)}
                className="flex h-10 shrink-0 items-center justify-between border-b border-neutral-200/80 dark:border-neutral-800/80 bg-neutral-100/70 dark:bg-neutral-950/60 px-3.5 cursor-default"
              >
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label={`Close ${localizedTitle}`}
                    onClick={() => onCloseWindow(win.id)}
                    className="group flex h-3.5 w-3.5 items-center justify-center rounded-full bg-neutral-400/70 dark:bg-neutral-600 hover:bg-neutral-900 dark:hover:bg-white text-white dark:text-neutral-950 transition-colors"
                  >
                    <X className="w-2.5 h-2.5 opacity-0 group-hover:opacity-100" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Minimize ${localizedTitle}`}
                    onClick={() => onMinimizeWindow(win.id)}
                    className="group flex h-3.5 w-3.5 items-center justify-center rounded-full bg-neutral-300 dark:bg-neutral-700 hover:bg-neutral-600 dark:hover:bg-neutral-400 text-neutral-900 dark:text-neutral-950 transition-colors"
                  >
                    <Minus className="w-2.5 h-2.5 opacity-0 group-hover:opacity-100" />
                  </button>
                  <button
                    type="button"
                    aria-label={win.maximized ? `Restore ${localizedTitle}` : `Maximize ${localizedTitle}`}
                    onClick={() => onMaximizeWindow(win.id)}
                    className="group flex h-3.5 w-3.5 items-center justify-center rounded-full bg-neutral-300 dark:bg-neutral-700 hover:bg-neutral-600 dark:hover:bg-neutral-400 text-neutral-900 dark:text-neutral-950 transition-colors"
                  >
                    {win.maximized ? (
                      <Minimize2 className="w-2 h-2 opacity-0 group-hover:opacity-100" />
                    ) : (
                      <Maximize2 className="w-2 h-2 opacity-0 group-hover:opacity-100" />
                    )}
                  </button>
                </div>

                <div className="flex items-center gap-2 text-xs font-semibold text-neutral-800 dark:text-neutral-200 truncate">
                  {def && (def.iconUrl && !def.isDynamic
                    ? <img src={def.iconUrl} alt="" className="w-4 h-4 shrink-0 object-contain" />
                    : <def.icon className="w-3.5 h-3.5 opacity-70 shrink-0" />)}
                  <span className="truncate">{localizedTitle}</span>
                </div>

                <div className="w-14 shrink-0" aria-hidden="true" />
              </div>

              {/* Window Content */}
              <div className="relative z-0 flex-1 min-h-0 overflow-hidden select-text">{renderApp(win)}</div>

              {/* 8-Way Resize Handles (Edges + Corners) */}
              {!win.maximized &&
                (
                  [
                    { dir: 'n', cls: 'top-0 left-3 right-3 h-1.5 cursor-ns-resize z-20' },
                    { dir: 's', cls: 'bottom-0 left-3 right-3 h-1.5 cursor-ns-resize z-20' },
                    { dir: 'w', cls: 'left-0 top-3 bottom-3 w-1.5 cursor-ew-resize z-20' },
                    { dir: 'e', cls: 'right-0 top-3 bottom-3 w-1.5 cursor-ew-resize z-20' },
                    { dir: 'nw', cls: 'top-0 left-0 h-3.5 w-3.5 cursor-nwse-resize z-30' },
                    { dir: 'ne', cls: 'top-0 right-0 h-3.5 w-3.5 cursor-nesw-resize z-30' },
                    { dir: 'sw', cls: 'bottom-0 left-0 h-3.5 w-3.5 cursor-nesw-resize z-30' },
                    { dir: 'se', cls: 'bottom-0 right-0 h-3.5 w-3.5 cursor-nwse-resize z-30' },
                  ] as const
                ).map(({ dir, cls }) => (
                  <div
                    key={dir}
                    aria-hidden="true"
                    data-resize-handle={dir}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      onFocusWindow(win.id);
                      dragState.current = {
                        type: 'resize',
                        direction: dir,
                        winId: win.id,
                        startX: e.clientX,
                        startY: e.clientY,
                        origX: win.x,
                        origY: win.y,
                        origW: win.width,
                        origH: win.height,
                      };
                    }}
                    className={`absolute select-none ${cls}`}
                  />
                ))}
            </motion.section>
          );
        })}
      </div>

      {/* Right-click Desktop Context Menu (Layer 3: z-[1000]) */}
      {contextMenu && (
        <div
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-[1000] w-48 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white/95 dark:bg-neutral-900/95 monolith-glass p-1.5 shadow-2xl text-xs"
        >
          <button
            type="button"
            onClick={() => {
              onOpenApp('finder');
              setContextMenu(null);
            }}
            className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
          >
            {t('shell.openFileManager')}
          </button>
          <button
            type="button"
            onClick={() => {
              setLaunchpadOpen(true);
              setContextMenu(null);
            }}
            className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
          >
            {t('shell.appLauncher')}
          </button>
          {user.role === 'master_admin' && (
            <button
              type="button"
              onClick={() => {
                onOpenApp('settings', { settingsSection: 'appearance', requestNonce: Date.now() });
                setContextMenu(null);
              }}
              className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
            >
              {t('shell.changeWallpaper')}
            </button>
          )}
        </div>
      )}

      {/* Dock Icon Right-Click Context Menu */}
      {dockItemContextMenu && (
        <div
          data-testid={`dock-context-menu-${dockItemContextMenu.appId}`}
          style={{ left: dockItemContextMenu.x, top: dockItemContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-[1100] w-48 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white/95 dark:bg-neutral-900/95 monolith-glass p-1.5 shadow-2xl text-xs"
        >
          <button
            type="button"
            onClick={() => {
              onOpenApp(dockItemContextMenu.appId);
              setDockItemContextMenu(null);
            }}
            className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
          >
            {t('dock.open')}
          </button>
          {dockItemContextMenu.appId !== 'trash' && !isDynamicAppId(dockItemContextMenu.appId) && (
            <button
              type="button"
              onClick={() => {
                onOpenApp(dockItemContextMenu.appId, undefined, { forceNewWindow: true });
                setDockItemContextMenu(null);
              }}
              className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
            >
              {t('dock.newWindow')}
            </button>
          )}
          {onAddToDock && !activeDockIds.includes(dockItemContextMenu.appId) && (
            <button
              type="button"
              data-testid={`dock-pin-${dockItemContextMenu.appId}`}
              onClick={() => {
                onAddToDock(dockItemContextMenu.appId);
                setDockItemContextMenu(null);
              }}
              className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
            >
              {t('dock.addToDock')}
            </button>
          )}
          {onRemoveFromDock && activeDockIds.includes(dockItemContextMenu.appId) && (
            <button
              type="button"
              data-testid={`dock-remove-${dockItemContextMenu.appId}`}
              onClick={() => {
                onRemoveFromDock(dockItemContextMenu.appId);
                setDockItemContextMenu(null);
              }}
              className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
            >
              {t('dock.removeFromDock')}
            </button>
          )}
        </div>
      )}

      {/* Dock (Layer 2: z-[100], elevated to z-[1050] while Launchpad is open for drag-drop to Dock) */}
      <nav
        ref={dockNavRef}
        data-testid="desktop-dock"
        aria-label="Application Dock"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('application/x-monolith-app')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setDockDropHighlight(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDockDropHighlight(false);
          }
        }}
        onDrop={(e) => {
          const droppedAppId = e.dataTransfer.getData('application/x-monolith-app');
          setDockDropHighlight(false);
          if (droppedAppId && onAddToDock) {
            e.preventDefault();
            onAddToDock(droppedAppId as AppId);
          }
        }}
        className={`fixed ${
          launchpadOpen ? 'z-[1050]' : 'z-[100]'
        } flex items-center gap-1.5 rounded-2xl border ${
          dockDropHighlight
            ? 'border-neutral-900 dark:border-white ring-2 ring-neutral-900/50 dark:ring-white/50'
            : 'border-black/10 dark:border-white/15'
        } bg-white/70 dark:bg-neutral-900/75 monolith-glass p-1.5 shadow-2xl transition-all duration-200 select-none ${dockContainerPosition}`}
      >
        {(() => {
          const launchpadDist = dockHoveredIdx === null ? 99 : Math.abs(dockHoveredIdx - 0);
          const launchpadScale =
            user.preferences.reducedMotion || dockIsVertical
              ? 1
              : launchpadDist === 0
                ? 1.18
                : launchpadDist === 1
                  ? 1.08
                  : 1;
          return (
            <button
              type="button"
              data-testid="dock-launchpad"
              onMouseEnter={() => {
                cancelDockPopupClose();
                setHoveredPopupAppId(null);
                setDockHoveredIdx(0);
              }}
              onMouseLeave={() => setDockHoveredIdx(null)}
              onClick={() => setLaunchpadOpen((v) => !v)}
              style={{ transform: `scale(${launchpadScale})` }}
              aria-label={t('shell.appLauncher')}
              title={t('shell.appLauncher')}
              className="group relative flex flex-col items-center p-1 transition-transform duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 dark:focus-visible:ring-white rounded-xl"
            >
              <img src="/icons/app_launcher.png" alt="" draggable={false} className="w-10 h-10 scale-110 object-contain" />
              <span className="mt-1 h-1 w-1 opacity-0" aria-hidden="true" />
            </button>
          );
        })()}

        {dockApps.length > 0 && (
          <div className={`${dockIsVertical ? 'w-7 h-px my-0.5' : 'h-7 w-px mx-0.5'} bg-black/15 dark:bg-white/15`} />
        )}

        {dockApps.map((app, idx) => {
          const appLabel = getAppDisplayName(app.id, t, installedApps);
          const appWindows = app.id === 'trash' ? [] : windows.filter((w) => w.appId === app.id);
          const isOpen = appWindows.length > 0;
          const isFocused = activeWin?.appId === app.id;
          const waveIdx = idx + 1;
          const dist = dockHoveredIdx === null ? 99 : Math.abs(dockHoveredIdx - waveIdx);
          const scale =
            user.preferences.reducedMotion || dockIsVertical
              ? 1
              : dist === 0
                ? 1.18
                : dist === 1
                  ? 1.08
                  : 1;
          const showSwitcher = hoveredPopupAppId === app.id && appWindows.length >= 2;

          const popupPositionClass =
            dockPosition === 'left'
              ? 'left-full ml-3 top-1/2 -translate-y-1/2'
              : dockPosition === 'right'
                ? 'right-full mr-3 top-1/2 -translate-y-1/2'
                : 'bottom-full mb-3 left-1/2 -translate-x-1/2';

          return (
            <div
              key={app.id}
              className="relative flex flex-col items-center"
              onMouseEnter={() => {
                cancelDockPopupClose();
                setDockHoveredIdx(waveIdx);
                setHoveredPopupAppId(app.id);
              }}
              onMouseLeave={() => {
                setDockHoveredIdx(null);
                scheduleDockPopupClose();
              }}
            >
              {showSwitcher && (
                <div
                  data-testid={`dock-window-switcher-${app.id}`}
                  role="menu"
                  onMouseEnter={cancelDockPopupClose}
                  onMouseLeave={scheduleDockPopupClose}
                  className={`absolute z-[1000] min-w-[190px] max-w-[250px] rounded-xl border border-neutral-200/90 dark:border-neutral-800 bg-white/95 dark:bg-neutral-900/95 monolith-glass p-1.5 shadow-2xl text-neutral-900 dark:text-neutral-100 ${popupPositionClass}`}
                >
                  <div className="space-y-0.5">
                    {appWindows.map((win, winIdx) => {
                      const entryName = win.launchContext?.mediaEntry?.name;
                      const label = entryName
                        ? `${appLabel} · ${entryName}`
                        : win.launchContext?.view === 'trash'
                          ? t('finder.trash')
                          : `${appLabel} ${winIdx + 1}`;
                      const isCurrent = activeWindowId === win.id && !win.minimized;
                      return (
                        <div
                          key={win.id}
                          className={`group/item flex items-center gap-1 rounded-lg transition-colors ${
                            isCurrent
                              ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
                              : 'hover:bg-neutral-100 dark:hover:bg-neutral-800'
                          }`}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              onFocusWindow(win.id);
                              setHoveredPopupAppId(null);
                            }}
                            className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs font-medium"
                          >
                            <span className="truncate">{label}</span>
                            {win.minimized && (
                              <span className="shrink-0 text-[10px] opacity-65">•</span>
                            )}
                          </button>
                          <button
                            type="button"
                            aria-label={`Close ${label}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onCloseWindow(win.id);
                            }}
                            className={`mr-1 p-1 rounded opacity-60 hover:opacity-100 transition-opacity ${
                              isCurrent
                                ? 'hover:bg-white/20 dark:hover:bg-black/15'
                                : 'hover:bg-neutral-200 dark:hover:bg-neutral-700'
                            }`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <button
                type="button"
                aria-label={appLabel}
                title={appLabel}
                data-testid={`dock-app-${app.id}`}
                draggable={Boolean(onRemoveFromDock) && activeDockIds.includes(app.id)}
                onDragStart={(e) => {
                  e.dataTransfer.setData('application/x-monolith-dock-remove', app.id);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragEnd={(e) => {
                  if (!onRemoveFromDock || !dockNavRef.current) return;
                  if (e.clientX === 0 && e.clientY === 0) return;
                  const rect = dockNavRef.current.getBoundingClientRect();
                  const outsideX = Math.max(rect.left - e.clientX, 0, e.clientX - rect.right);
                  const outsideY = Math.max(rect.top - e.clientY, 0, e.clientY - rect.bottom);
                  if (Math.hypot(outsideX, outsideY) > 48) {
                    onRemoveFromDock(app.id);
                  }
                }}
                onClick={() => {
                  setDockItemContextMenu(null);
                  if (launchpadOpen) setLaunchpadOpen(false);
                  onOpenApp(app.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setContextMenu(null);
                  setHoveredPopupAppId(null);
                  setDockItemContextMenu({
                    appId: app.id,
                    x: Math.min(e.clientX, window.innerWidth - 200),
                    y: Math.max(36, Math.min(e.clientY - 96, window.innerHeight - 140)),
                  });
                }}
                style={{ transform: `scale(${scale})` }}
                className="group relative flex flex-col items-center p-1 transition-transform duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 dark:focus-visible:ring-white rounded-xl"
              >
                <MonolithAppTile
                  app={app}
                  size="sm"
                  active={isFocused}
                  trashFull={app.id === 'trash' && trashCount > 0}
                />
                <span
                  className={`mt-1 h-1 w-1 rounded-full transition-opacity ${
                    isOpen ? 'bg-neutral-900 dark:bg-white opacity-100' : 'opacity-0'
                  }`}
                  aria-hidden="true"
                />
              </button>
            </div>
          );
        })}
      </nav>

      <AnimatePresence>
        {launchpadOpen && (
          <LaunchpadOverlay
            user={user}
            trashCount={trashCount}
            installedApps={installedApps}
            dockAppIds={activeDockIds}
            onLaunch={(appId) => onOpenApp(appId)}
            onAddToDock={onAddToDock}
            onOpenFileResult={onOpenFileResult}
            onAppCreated={onAppCreated}
            onClose={() => setLaunchpadOpen(false)}
          />
        )}
      </AnimatePresence>
    </div>
  );
};
