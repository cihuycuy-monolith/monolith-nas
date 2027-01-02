import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowUpFromLine, ChevronLeft, FolderOpen, HardDrive, Home, Image, Settings } from 'lucide-react';
import { MonolithAppTile, getAppDisplayName, getVisibleApps } from '../../config/apps';
import { resolveWallpaper } from '../../config/wallpapers';
import { PWAInstallButton } from '../../hooks/usePWAInstall';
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

interface MobileShellProps {
  user: SafeUser;
  systemName: string;
  storageOverview: StorageOverview | null;
  trashCount?: number;
  installedApps?: InstalledAppItem[];
  uploadJobs: UploadJob[];
  onClearCompletedUploads: () => void;
  onCancelUploadJob: (jobId: string) => void;
  activeApp: AppId | null;
  onSelectApp: (appId: AppId | null) => void;
  onOpenFileResult?: (hit: SmartSearchFileHit) => void;
  onAppCreated?: (app: InstalledAppItem) => void;
  onLogout: () => void;
  renderAppById: (appId: AppId) => React.ReactNode;
}

export const MobileShell: React.FC<MobileShellProps> = ({
  user,
  systemName,
  storageOverview,
  trashCount = 0,
  installedApps = [],
  uploadJobs,
  onClearCompletedUploads,
  onCancelUploadJob,
  activeApp,
  onSelectApp,
  onOpenFileResult,
  onAppCreated,
  onLogout,
  renderAppById,
}) => {
  const { language, t } = useI18n();
  const [launchpadOpen, setLaunchpadOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [clock, setClock] = useState(() => new Date());
  const visibleApps = getVisibleApps(user.role, installedApps);
  const wallpaper = resolveWallpaper(user.preferences.wallpaper);
  const activeLabel = activeApp ? getAppDisplayName(activeApp, t, installedApps) : '';

  const running = useNotices().filter((n) => n.state === 'running');
  const isUploading = running.length > 0;
  const measured = running.filter((n) => n.percent !== null);
  const uploadPercent = measured.length > 0 ? Math.round(measured.reduce((sum, n) => sum + (n.percent ?? 0), 0) / measured.length) : 40;

  useEffect(() => {
    const timer = setInterval(() => setClock(new Date()), 15000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-neutral-100 dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
      {/* Wallpaper for Home Screen */}
      {!activeApp && (
        <>
          <div aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ background: wallpaper.cssBackground }} />
          {wallpaper.src && (
            <img
              src={wallpaper.src}
              alt=""
              referrerPolicy="no-referrer"
              className="pointer-events-none absolute inset-0 h-full w-full object-cover"
            />
          )}
        </>
      )}

      {/* Top Mobile Header (keeps sticky footprint compact <= 15% with bottom bar) */}
      {activeApp ? (
        <header className="sticky top-0 z-30 flex h-[52px] shrink-0 items-center justify-between border-b border-neutral-200 dark:border-neutral-800 bg-white/95 dark:bg-neutral-950/95 monolith-glass px-3 pt-safe">
          <button
            type="button"
            onClick={() => onSelectApp(null)}
            className="flex min-h-[44px] min-w-[44px] items-center gap-1 text-sm font-medium text-neutral-900 dark:text-white"
          >
            <ChevronLeft className="w-5 h-5" />
            <span>{t('shell.homeScreen')}</span>
          </button>
          <h1 className="text-sm font-semibold truncate">{activeLabel}</h1>
          <div className="flex items-center">
            <button
              type="button"
              data-testid="disk-activity-trigger"
              aria-expanded={activityOpen}
              aria-label={isUploading ? `Disk activity: uploading ${uploadPercent}%` : 'Disk activity'}
              onClick={() => setActivityOpen((v) => !v)}
              className="relative flex min-h-[44px] items-center gap-1 px-2 text-xs font-mono text-neutral-700 dark:text-neutral-200"
            >
              {isUploading ? (
                <motion.span
                  aria-hidden="true"
                  animate={{ y: [1.5, -1.5, 1.5] }}
                  transition={{ duration: 0.9, repeat: Infinity, ease: 'easeInOut' }}
                >
                  <ArrowUpFromLine className="w-4 h-4" />
                </motion.span>
              ) : (
                <HardDrive className="w-4 h-4" />
              )}
              {isUploading && <span>{uploadPercent}%</span>}
            </button>
            <button
              type="button"
              aria-label={t('shell.appLauncher')}
              onClick={() => setLaunchpadOpen(true)}
              className="flex min-h-[44px] min-w-[44px] items-center justify-center text-neutral-600 dark:text-neutral-300"
            >
              <img src="/icons/app_launcher.png" alt="" draggable={false} className="w-6 h-6 object-contain" />
            </button>
          </div>
        </header>
      ) : (
        <header className="relative z-20 flex h-10 shrink-0 items-center justify-between px-5 pt-safe text-xs font-medium text-white drop-shadow tabular-nums">
          <span>{clock.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })}</span>
          <span className="font-semibold tracking-wider">{systemName}</span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              data-testid="disk-activity-trigger"
              aria-expanded={activityOpen}
              aria-label={isUploading ? `Disk activity: uploading ${uploadPercent}%` : 'Disk activity'}
              onClick={() => setActivityOpen((v) => !v)}
              className="inline-flex items-center gap-1"
            >
              {isUploading ? (
                <motion.span
                  aria-hidden="true"
                  animate={{ y: [1.5, -1.5, 1.5] }}
                  transition={{ duration: 0.9, repeat: Infinity, ease: 'easeInOut' }}
                >
                  <ArrowUpFromLine className="w-3.5 h-3.5" />
                </motion.span>
              ) : (
                <HardDrive className="w-3.5 h-3.5" />
              )}
              {isUploading && <span className="font-mono text-[11px]">{uploadPercent}%</span>}
            </button>
            <button type="button" onClick={onLogout} className="underline-offset-2 hover:underline">
              {t('panel.signOut')}
            </button>
          </div>
        </header>
      )}

      <NotificationToasts hidden={activityOpen} onOpen={() => setActivityOpen(true)} />

      <AnimatePresence>
        {activityOpen && (
          <div className="fixed inset-0 z-50" onClick={() => setActivityOpen(false)}>
            <div className="absolute right-3 top-12">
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

      {/* Main Mobile Content */}
      {activeApp ? (
        <main className="flex-1 min-h-0 overflow-hidden bg-white dark:bg-neutral-950 pb-14">
          {renderAppById(activeApp)}
        </main>
      ) : (
        <main className="relative z-10 flex-1 overflow-y-auto px-5 pt-5 pb-24">
          {/* Compact Storage Summary Card */}
          <div className="mb-6 rounded-2xl border border-white/15 bg-black/45 monolith-glass p-4 text-white shadow-lg">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2 text-xs font-medium opacity-90">
                <UserAvatar
                  displayName={user.displayName}
                  username={user.username}
                  avatarUrl={user.avatarUrl}
                  size="xs"
                />
                <span>{user.displayName}</span>
              </div>
              <span className="text-xs font-mono tabular-nums opacity-90">
                {storageOverview ? t('shell.used', { percent: storageOverview.usagePercent }) : t('shell.ready')}
              </span>
            </div>
            {storageOverview && (
              <>
                <div className="h-1.5 w-full rounded-full bg-white/20 overflow-hidden">
                  <div
                    className="h-full rounded-full monolith-accent"
                    style={{ width: `${Math.min(100, storageOverview.usagePercent)}%` }}
                  />
                </div>
                <p className="mt-2 text-[11px] opacity-80 tabular-nums">
                  {t('shell.availableOf', {
                    free: formatBytes(storageOverview.freeBytes),
                    total: formatBytes(storageOverview.totalBytes),
                  })}
                </p>
              </>
            )}
            <div className="mt-3">
              <PWAInstallButton compact />
            </div>
          </div>

          {/* 4-column App Grid */}
          <div className="grid grid-cols-4 gap-x-3 gap-y-5">
            {visibleApps.map((app) => (
              <button
                key={app.id}
                type="button"
                onClick={() => onSelectApp(app.id)}
                className="flex flex-col items-center gap-1.5 active:scale-95 transition-transform"
              >
                <MonolithAppTile app={app} size="md" trashFull={app.id === 'trash' && trashCount > 0} />
                <span className="w-full line-clamp-2 text-center rounded px-1 py-0.5 text-[11px] leading-tight font-medium text-white bg-black/35">
                  {getAppDisplayName(app.id, t, installedApps)}
                </span>
              </button>
            ))}
          </div>
        </main>
      )}

      {/* Fixed Bottom Tab Bar */}
      <nav
        aria-label="Mobile Navigation"
        className="fixed bottom-0 left-0 right-0 z-40 grid h-14 grid-cols-4 items-center border-t border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-neutral-950/90 monolith-glass pb-safe"
      >
        {[
          { id: null as AppId | null, label: t('shell.homeScreen'), icon: Home },
          { id: 'finder' as AppId, label: t('shell.files'), icon: FolderOpen },
          { id: 'photos' as AppId, label: t('shell.photos'), icon: Image },
          { id: 'settings' as AppId, label: t('shell.settings'), icon: Settings },
        ].map((tab, i) => {
          const Icon = tab.icon;
          const active = activeApp === tab.id;
          return (
            <button
              key={tab.id ?? `home-${i}`}
              type="button"
              onClick={() => onSelectApp(tab.id)}
              className={`flex min-h-[44px] flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors ${
                active
                  ? 'text-neutral-950 dark:text-white'
                  : 'text-neutral-500 dark:text-neutral-400'
              }`}
            >
              <Icon className="w-5 h-5" strokeWidth={active ? 2.2 : 1.75} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      <AnimatePresence>
        {launchpadOpen && (
          <LaunchpadOverlay
            user={user}
            trashCount={trashCount}
            installedApps={installedApps}
            onLaunch={(appId) => {
              onSelectApp(appId);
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
