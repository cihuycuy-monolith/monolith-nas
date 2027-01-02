import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowUpFromLine, Columns2, Grid, HardDrive, Home, LogOut, Wifi, WifiOff, X } from 'lucide-react';
import { MonolithAppTile, getAppDisplayName, getVisibleApps } from '../../config/apps';
import { resolveWallpaper } from '../../config/wallpapers';
import { useOnlineStatus } from '../../hooks/usePWAInstall';
import { useI18n } from '../../i18n/I18nContext';
import type {
  AppId,
  InstalledAppItem,
  SafeUser,
  SmartSearchFileHit,
  StorageOverview,
  UploadJob,
} from '../../types/monolith';
import { formatBytes } from '../../utils/format';
import { LaunchpadOverlay } from './LaunchpadOverlay';
import { UploadActivityPopover } from './UploadActivityPopover';
import { NotificationToasts } from './Notifications';
import { useNotices } from '../../utils/activityStore';
import { UserAvatar } from '../UserAvatar';

interface TabletShellProps {
  user: SafeUser;
  systemName: string;
  storageOverview: StorageOverview | null;
  trashCount?: number;
  installedApps?: InstalledAppItem[];
  uploadJobs: UploadJob[];
  onClearCompletedUploads: () => void;
  onCancelUploadJob: (jobId: string) => void;
  primaryApp: AppId | null;
  secondaryApp: AppId | null;
  isLandscape: boolean;
  onSelectPrimary: (appId: AppId | null) => void;
  onSelectSecondary: (appId: AppId | null) => void;
  onOpenFileResult?: (hit: SmartSearchFileHit) => void;
  onAppCreated?: (app: InstalledAppItem) => void;
  onLogout: () => void;
  renderAppById: (appId: AppId) => React.ReactNode;
}

export const TabletShell: React.FC<TabletShellProps> = ({
  user,
  systemName,
  storageOverview,
  trashCount = 0,
  installedApps = [],
  uploadJobs,
  onClearCompletedUploads,
  onCancelUploadJob,
  primaryApp,
  secondaryApp,
  isLandscape,
  onSelectPrimary,
  onSelectSecondary,
  onOpenFileResult,
  onAppCreated,
  onLogout,
  renderAppById,
}) => {
  const { language, t } = useI18n();
  const [launchpadOpen, setLaunchpadOpen] = useState(false);
  const [pickingSplit, setPickingSplit] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [clock, setClock] = useState(() => new Date());
  const isOnline = useOnlineStatus();
  const visibleApps = getVisibleApps(user.role, installedApps);
  const wallpaper = resolveWallpaper(user.preferences.wallpaper);

  const running = useNotices().filter((n) => n.state === 'running');
  const isUploading = running.length > 0;
  const measured = running.filter((n) => n.percent !== null);
  const uploadPercent = measured.length > 0 ? Math.round(measured.reduce((sum, n) => sum + (n.percent ?? 0), 0) / measured.length) : 40;

  useEffect(() => {
    const timer = setInterval(() => setClock(new Date()), 15000);
    return () => clearInterval(timer);
  }, []);

  const primaryLabel = primaryApp ? getAppDisplayName(primaryApp, t, installedApps) : '';
  const secondaryLabel = secondaryApp ? getAppDisplayName(secondaryApp, t, installedApps) : '';

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-neutral-100 dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
      {/* Wallpaper behind home screen */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ background: wallpaper.cssBackground }} />
      {wallpaper.src && (
        <img
          src={wallpaper.src}
          alt=""
          referrerPolicy="no-referrer"
          className="pointer-events-none absolute inset-0 h-full w-full object-cover"
        />
      )}

      {/* Tablet Status Bar */}
      <header className="relative z-30 flex h-8 shrink-0 items-center justify-between px-4 bg-white/75 dark:bg-neutral-950/75 monolith-glass border-b border-black/10 dark:border-white/10 text-xs tabular-nums">
        <div className="flex items-center gap-3 font-medium">
          <span>
            {clock.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })}
          </span>
          <span className="text-neutral-500 dark:text-neutral-400">
            {clock.toLocaleDateString(language, { weekday: 'short', month: 'short', day: 'numeric' })}
          </span>
        </div>

        <div className="font-semibold tracking-tight">{systemName}</div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            data-testid="disk-activity-trigger"
            aria-expanded={activityOpen}
            aria-label={isUploading ? `Disk activity: uploading ${uploadPercent}%` : 'Disk activity'}
            onClick={() => setActivityOpen((v) => !v)}
            className="relative flex items-center gap-1.5 rounded px-2 py-0.5 text-neutral-700 dark:text-neutral-300 hover:bg-black/5 dark:hover:bg-white/10 overflow-hidden"
          >
            {isUploading ? (
              <motion.span
                aria-hidden="true"
                animate={{ y: [1.5, -1.5, 1.5] }}
                transition={{ duration: 0.9, repeat: Infinity, ease: 'easeInOut' }}
              >
                <ArrowUpFromLine className="w-3.5 h-3.5 text-neutral-900 dark:text-white" />
              </motion.span>
            ) : (
              <HardDrive className="w-3.5 h-3.5" />
            )}
            <span>
              {storageOverview ? t('finder.free', { size: formatBytes(storageOverview.freeBytes) }) : t('panel.diskActivity')}
            </span>
            {isUploading && (
              <span className="font-mono text-[11px] font-semibold text-neutral-900 dark:text-white">
                · {uploadPercent}%
              </span>
            )}
            {isUploading && (
              <span
                aria-hidden="true"
                className="monolith-accent absolute bottom-0 left-0 h-[2px] transition-all duration-200"
                style={{ width: `${uploadPercent}%` }}
              />
            )}
          </button>
          {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
          <button
            type="button"
            onClick={onLogout}
            aria-label={t('panel.signOut')}
            className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      <NotificationToasts hidden={activityOpen} onOpen={() => setActivityOpen(true)} />

      <AnimatePresence>
        {activityOpen && (
          <div className="fixed inset-0 z-50" onClick={() => setActivityOpen(false)}>
            <div className="absolute right-4 top-9">
              <UploadActivityPopover
                jobs={uploadJobs}
                onClose={() => setActivityOpen(false)}
                onClearFinished={onClearCompletedUploads}
                onCancelJob={onCancelUploadJob}
              />
            </div>
          </div>
        )}
      </AnimatePresence>

      {/* Main Tablet Viewport */}
      {primaryApp ? (
        <div className="relative z-20 flex-1 min-h-0 flex gap-2 p-2.5 bg-neutral-200/40 dark:bg-black/40 monolith-glass">
          {/* Primary Pane */}
          <section className="flex-1 min-w-0 flex flex-col overflow-hidden rounded-2xl border border-neutral-300 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl">
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-neutral-200 dark:border-neutral-800 px-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onSelectPrimary(null);
                    onSelectSecondary(null);
                  }}
                  aria-label={t('shell.homeScreen')}
                  className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <Home className="w-4 h-4" />
                </button>
                <span className="text-sm font-semibold">{primaryLabel}</span>
              </div>

              <div className="flex items-center gap-2">
                {isLandscape && !secondaryApp && (
                  <button
                    type="button"
                    onClick={() => setPickingSplit(true)}
                    className="monolith-btn inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <Columns2 className="w-3.5 h-3.5" />
                    {t('shell.splitView')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLaunchpadOpen(true)}
                  aria-label={t('shell.switchApp')}
                  className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <Grid className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">{renderAppById(primaryApp)}</div>
          </section>

          {/* Secondary Split View Pane */}
          {isLandscape && secondaryApp && (
            <section className="flex-1 min-w-0 flex flex-col overflow-hidden rounded-2xl border border-neutral-300 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl">
              <div className="flex h-12 shrink-0 items-center justify-between border-b border-neutral-200 dark:border-neutral-800 px-3">
                <span className="text-sm font-semibold">{secondaryLabel}</span>
                <button
                  type="button"
                  onClick={() => onSelectSecondary(null)}
                  aria-label={`Close ${secondaryLabel} split pane`}
                  className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex-1 min-h-0 overflow-hidden">{renderAppById(secondaryApp)}</div>
            </section>
          )}
        </div>
      ) : (
        /* Tablet Home Screen */
        <main className="relative z-10 flex-1 overflow-y-auto px-8 pt-10 pb-28 flex flex-col items-center justify-between">
          <div className="w-full max-w-3xl">
            <div className="mb-8 flex items-end justify-between text-white drop-shadow">
              <div className="flex items-center gap-3">
                <UserAvatar
                  displayName={user.displayName}
                  username={user.username}
                  avatarUrl={user.avatarUrl}
                  size="md"
                />
                <div>
                  <p className="text-xs font-medium opacity-80">{user.displayName}</p>
                  <h1 className="text-2xl font-semibold tracking-tight">{systemName} {t('app.workspace')}</h1>
                </div>
              </div>
              {storageOverview && (
                <div className="text-right text-xs tabular-nums opacity-90">
                  <p>{t('shell.used', { percent: storageOverview.usagePercent })}</p>
                  <p>{t('shell.total', { size: formatBytes(storageOverview.totalBytes) })}</p>
                </div>
              )}
            </div>

            <div className="grid grid-cols-4 sm:grid-cols-5 gap-6">
              {visibleApps.map((app) => {
                const appLabel = getAppDisplayName(app.id, t, installedApps);
                return (
                  <button
                    key={app.id}
                    type="button"
                    onClick={() => onSelectPrimary(app.id)}
                    className="flex flex-col items-center gap-2.5 rounded-2xl p-3 hover:bg-white/15 dark:hover:bg-black/25 transition-transform active:scale-95"
                  >
                    <MonolithAppTile app={app} size="lg" trashFull={app.id === 'trash' && trashCount > 0} />
                    <span className="rounded px-2 py-0.5 text-xs font-medium text-white bg-black/30">
                      {appLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </main>
      )}

      {/* Tablet Bottom Dock */}
      {!primaryApp && (
        <nav
          aria-label="Tablet Dock"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 rounded-2xl border border-black/10 dark:border-white/15 bg-white/75 dark:bg-neutral-900/75 monolith-glass p-2 shadow-2xl"
        >
          {visibleApps.slice(0, 6).map((app) => (
            <button
              key={app.id}
              type="button"
              aria-label={getAppDisplayName(app.id, t, installedApps)}
              onClick={() => onSelectPrimary(app.id)}
              className="p-1.5 rounded-xl active:scale-95 transition-transform"
            >
              <MonolithAppTile app={app} size="md" trashFull={app.id === 'trash' && trashCount > 0} />
            </button>
          ))}
          <div className="h-8 w-px bg-black/15 dark:bg-white/15 mx-1" />
          <button
            type="button"
            aria-label={t('shell.appLauncher')}
            onClick={() => setLaunchpadOpen(true)}
            className="flex w-12 h-12 items-center justify-center rounded-[14px]"
          >
            <img src="/icons/app_launcher.png" alt="" draggable={false} className="w-12 h-12 scale-110 object-contain" />
          </button>
        </nav>
      )}

      {/* Split View Picker */}
      {pickingSplit && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm p-6"
          onClick={() => setPickingSplit(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-6 shadow-2xl"
          >
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold">{t('shell.openSplitView')}</h2>
              <button type="button" onClick={() => setPickingSplit(false)} className="p-2 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-3 gap-3">
              {visibleApps
                .filter((a) => a.id !== primaryApp)
                .map((app) => (
                  <button
                    key={app.id}
                    type="button"
                    onClick={() => {
                      onSelectSecondary(app.id);
                      setPickingSplit(false);
                    }}
                    className="monolith-btn flex flex-col items-center gap-2 rounded-xl border border-neutral-200 dark:border-neutral-800 p-3 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <MonolithAppTile app={app} size="sm" />
                    <span className="text-xs font-medium">{getAppDisplayName(app.id, t, installedApps)}</span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      <AnimatePresence>
        {launchpadOpen && (
          <LaunchpadOverlay
            user={user}
            trashCount={trashCount}
            installedApps={installedApps}
            onLaunch={(appId) => {
              onSelectPrimary(appId);
              setLaunchpadOpen(false);
            }}
            onOpenFileResult={onOpenFileResult}
            onAppCreated={onAppCreated}
            onClose={() => setLaunchpadOpen(false)}
          />
        )}
      </AnimatePresence>
    </div>
  );
};
