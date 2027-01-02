import { useCallback, useEffect, useRef, useState } from 'react';
import { AuthGate } from './components/AuthGate';
import { ActivityApp } from './components/apps/ActivityApp';
import { AppCenterApp } from './components/apps/AppCenterApp';
import { BackupApp } from './components/apps/BackupApp';
import { FinderApp } from './components/apps/FinderApp';
import { MusicApp } from './components/apps/MusicApp';
import { PhotosApp } from './components/apps/PhotosApp';
import { SettingsApp } from './components/apps/SettingsApp';
import { VideosApp } from './components/apps/VideosApp';
import { WebAppFrame } from './components/apps/WebAppFrame';
import { DesktopShell } from './components/shells/DesktopShell';
import { MobileShell } from './components/shells/MobileShell';
import { TabletShell } from './components/shells/TabletShell';
import { getAppById, getAppDisplayName, isDynamicAppId } from './config/apps';
import { useDeviceMode } from './hooks/useDeviceMode';
import { useServerActivity } from './hooks/useServerActivity';
import { publishNotice, requestJobsPoll } from './utils/activityStore';
import { formatBytes } from './utils/format';
import { OfflineIndicator } from './hooks/usePWAInstall';
import { I18nProvider } from './i18n/I18nContext';
import { normalizeLanguageCode, translate } from './i18n/translations';
import {
  DEFAULT_DOCK_APP_IDS,
  type AppId,
  type DownloadActivityPayload,
  type FileEntry,
  type InstalledAppItem,
  type SafeUser,
  type SmartSearchFileHit,
  type StorageFormatTarget,
  type StorageOverview,
  type SystemLanguageCode,
  type UploadEnqueuePayload,
  type UploadFailureItem,
  type UploadJob,
  type UserPreferences,
  type WindowState,
} from './types/monolith';
import {
  apiRequest,
  ensureUploadDirectories,
  setApiCsrfToken,
  uploadSingleFileWithProgress,
} from './utils/api';
import {
  clampWindowSpawn,
  getUsableDesktopBounds,
  normalizeWindowZOrder,
  type WindowRect,
} from './utils/windowLayout';

interface AuthStatusResponse {
  setupRequired: boolean;
  authenticated: boolean;
  user: SafeUser | null;
  csrfToken: string | null;
  systemName: string;
  language?: string;
  version?: string;
  installerDownloadAvailable?: boolean;
}

export default function App() {
  const [bootLoading, setBootLoading] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [installerDownloadAvailable, setInstallerDownloadAvailable] = useState(false);
  const [appVersion, setAppVersion] = useState('1.3.3');
  const [user, setUser] = useState<SafeUser | null>(null);
  const [systemName, setSystemName] = useState('MONOLITH');
  const [language, setLanguage] = useState<SystemLanguageCode>('en-US');
  const [storageOverview, setStorageOverview] = useState<StorageOverview | null>(null);
  const [trashCount, setTrashCount] = useState(0);
  const [installedApps, setInstalledApps] = useState<InstalledAppItem[]>([]);

  // Global background upload state (survives closing File Manager or switching apps)
  const [uploadJobs, setUploadJobs] = useState<UploadJob[]>([]);
  const [uploadRevision, setUploadRevision] = useState(0);
  const jobControlsRef = useRef<Map<string, { cancelled: boolean; activeAborts: Set<() => void> }>>(new Map());
  const userRef = useRef<SafeUser | null>(null);
  userRef.current = user;
  const languageRef = useRef<SystemLanguageCode>(language);
  languageRef.current = language;
  const installedAppsRef = useRef<InstalledAppItem[]>([]);
  installedAppsRef.current = installedApps;

  // Desktop window state (Layer 1 z-index stays normalized in 10..N)
  const [windows, setWindows] = useState<WindowState[]>([]);
  const [activeWindowId, setActiveWindowId] = useState<string | null>(null);

  // Tablet & Mobile state
  const [tabletPrimary, setTabletPrimary] = useState<AppId | null>(null);
  const [tabletSecondary, setTabletSecondary] = useState<AppId | null>(null);
  const [mobileApp, setMobileApp] = useState<AppId | null>(null);
  const [finderLaunchOverride, setFinderLaunchOverride] = useState<WindowState['launchContext'] | undefined>(undefined);
  const [photosLaunchOverride, setPhotosLaunchOverride] = useState<WindowState['launchContext'] | undefined>(undefined);
  const [videosLaunchOverride, setVideosLaunchOverride] = useState<WindowState['launchContext'] | undefined>(undefined);
  const [musicLaunchOverride, setMusicLaunchOverride] = useState<WindowState['launchContext'] | undefined>(undefined);

  const device = useDeviceMode('auto');

  const refreshStorage = useCallback(async () => {
    const [overviewRes, trashRes] = await Promise.allSettled([
      apiRequest<StorageOverview>('/api/storage/overview'),
      apiRequest<{ items: Array<{ id: string }> }>('/api/files/trash'),
    ]);
    if (overviewRes.status === 'fulfilled') {
      setStorageOverview(overviewRes.value);
    }
    if (trashRes.status === 'fulfilled') {
      setTrashCount(trashRes.value.items?.length || 0);
    }
  }, []);

  const refreshInstalledApps = useCallback(async () => {
    try {
      const res = await apiRequest<{ apps: InstalledAppItem[] }>('/api/apps/installed');
      const apps = res.apps || [];
      setInstalledApps(apps);
      const validIds = new Set(apps.map((item) => item.id));
      setWindows((prev) =>
        prev.filter((w) => !isDynamicAppId(w.appId) || validIds.has(w.appId))
      );
      setTabletPrimary((cur) => (cur && isDynamicAppId(cur) && !validIds.has(cur) ? null : cur));
      setTabletSecondary((cur) => (cur && isDynamicAppId(cur) && !validIds.has(cur) ? null : cur));
      setMobileApp((cur) => (cur && isDynamicAppId(cur) && !validIds.has(cur) ? null : cur));
    } catch {
      // ignore transient poll failure
    }
  }, []);

  const clearCompletedUploads = useCallback(() => {
    setUploadJobs((prev) => prev.filter((job) => job.status === 'uploading'));
  }, []);

  const cancelUploadJob = useCallback((jobId: string) => {
    const control = jobControlsRef.current.get(jobId);
    if (control) {
      control.cancelled = true;
      for (const abortFn of control.activeAborts) {
        try {
          abortFn();
        } catch {
          // ignore
        }
      }
      control.activeAborts.clear();
    }
    setUploadJobs((prev) =>
      prev.map((j) =>
        j.id === jobId && j.status === 'uploading'
          ? {
              ...j,
              status: 'cancelled',
              finishedAt: Date.now(),
              failures: [
                ...j.failures,
                { path: j.currentFileName || j.title, name: j.title, reason: 'Upload cancelled by user.' },
              ],
            }
          : j
      )
    );
  }, []);

  useEffect(() => {
    for (const job of uploadJobs) {
      const download = job.direction === 'download';
      const running = job.status === 'uploading';
      publishNotice({
        id: job.id,
        kind: download ? 'download' : 'upload',
        title: translate(languageRef.current, download ? 'notif.download' : 'notif.upload'),
        subtitle: `${job.title} → ${job.destinationLabel}`,
        percent: !running ? 100 : job.totalBytes > 0 ? Math.min(100, Math.round((job.uploadedBytes / job.totalBytes) * 100)) : null,
        detail:
          download && job.totalBytes === 0
            ? undefined
            : `${formatBytes(job.uploadedBytes)} / ${formatBytes(job.totalBytes)}${running && job.speedBytesPerSec > 0 ? ` · ${formatBytes(job.speedBytesPerSec)}/s` : ''}`,
        state: running ? 'running' : job.status === 'completed' ? 'done' : 'failed',
        failures: job.failures,
        onCancel: running ? () => cancelUploadJob(job.id) : undefined,
      });
    }
  }, [uploadJobs, cancelUploadJob]);

  const resolvePersonalRootLabel = () => {
    const cur = userRef.current;
    if (cur?.role === 'standard' && cur.displayName) return cur.displayName;
    return translate(languageRef.current, 'finder.home');
  };

  const recordDownloadActivity = useCallback((payload: DownloadActivityPayload) => {
    const size = Math.max(0, payload.sizeBytes || 0);
    const rootPrefix =
      payload.scope === 'personal'
        ? resolvePersonalRootLabel()
        : `Disk (${payload.diskLabel || payload.diskId || 'Partition'})`;
    const destLabel = payload.relPath ? `${rootPrefix}/${payload.relPath}` : rootPrefix;
    const job: UploadJob = {
      id: `download-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      direction: 'download',
      title: payload.name,
      destinationLabel: destLabel,
      scope: payload.scope,
      diskId: payload.diskId,
      targetRelPath: payload.relPath,
      status: 'completed',
      totalFiles: 1,
      completedFiles: 1,
      failedFiles: 0,
      totalBytes: size,
      uploadedBytes: size,
      currentFileName: payload.name,
      speedBytesPerSec: 0,
      failures: [],
      startedAt: Date.now(),
      finishedAt: Date.now(),
    };
    setUploadJobs((prev) => [job, ...prev]);
  }, []);

  const enqueueUpload = useCallback(
    (payload: UploadEnqueuePayload) => {
      const preFailures = payload.preFailures ? [...payload.preFailures] : [];
      if (payload.items.length === 0 && payload.dirs.length === 0 && preFailures.length === 0) {
        return;
      }

      const jobId = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const totalBytes = payload.items.reduce((sum, entry) => sum + entry.file.size, 0);
      const totalFiles = payload.items.length + preFailures.length;
      const rootPrefix =
        payload.scope === 'personal'
          ? resolvePersonalRootLabel()
          : `Disk (${payload.diskLabel || payload.diskId || 'Partition'})`;
      const destLabel = payload.targetRelPath ? `${rootPrefix}/${payload.targetRelPath}` : rootPrefix;

      const defaultTitle =
        payload.label ||
        (payload.items.length === 1 && payload.dirs.length === 0
          ? payload.items[0].file.name
          : `${payload.items.length} file${payload.items.length === 1 ? '' : 's'}`);

      const startedAt = Date.now();
      const initialJob: UploadJob = {
        id: jobId,
        title: defaultTitle,
        destinationLabel: destLabel,
        scope: payload.scope,
        diskId: payload.diskId,
        targetRelPath: payload.targetRelPath,
        status: payload.items.length === 0 && payload.dirs.length === 0 ? 'failed' : 'uploading',
        totalFiles,
        completedFiles: 0,
        failedFiles: preFailures.length,
        totalBytes,
        uploadedBytes: 0,
        currentFileName: payload.items[0]?.file.name || (payload.dirs[0] ? `Creating folders...` : ''),
        speedBytesPerSec: 0,
        failures: preFailures,
        startedAt,
      };

      setUploadJobs((prev) => [initialJob, ...prev]);

      if (payload.items.length === 0 && payload.dirs.length === 0) {
        return;
      }

      const control = { cancelled: false, activeAborts: new Set<() => void>() };
      jobControlsRef.current.set(jobId, control);

      const updateJob = (updater: (job: UploadJob) => UploadJob) => {
        setUploadJobs((prev) => prev.map((j) => (j.id === jobId ? updater(j) : j)));
      };

      void (async () => {
        const loadedPerFile = new Array<number>(payload.items.length).fill(0);
        const failures: UploadFailureItem[] = [...preFailures];
        let completedFiles = 0;
        let failedFiles = preFailures.length;
        let currentFileName = initialJob.currentFileName;
        let lastUiFlush = 0;

        const flushProgress = (force = false) => {
          const now = Date.now();
          if (!force && now - lastUiFlush < 100) return;
          lastUiFlush = now;
          const uploadedBytes = loadedPerFile.reduce((sum, n) => sum + n, 0);
          const elapsedSec = Math.max(0.25, (now - startedAt) / 1000);
          const speedBytesPerSec = uploadedBytes / elapsedSec;

          updateJob((j) =>
            j.status !== 'uploading'
              ? j
              : {
                  ...j,
                  completedFiles,
                  failedFiles,
                  uploadedBytes,
                  currentFileName,
                  speedBytesPerSec,
                  failures: [...failures],
                }
          );
        };

        // Step 1: Ensure nested & empty folder directories exist first
        if (payload.dirs.length > 0 && !control.cancelled) {
          const chunkSize = 300;
          for (let i = 0; i < payload.dirs.length; i += chunkSize) {
            if (control.cancelled) break;
            const chunk = payload.dirs.slice(i, i + chunkSize);
            try {
              const dirRes = await ensureUploadDirectories({
                scope: payload.scope,
                diskId: payload.diskId,
                parentPath: payload.targetRelPath,
                dirs: chunk,
              });
              for (const dirErr of dirRes.failed) {
                failures.push({
                  path: dirErr.path,
                  name: dirErr.path.split('/').pop() || dirErr.path,
                  reason: dirErr.reason,
                });
              }
            } catch (err: unknown) {
              const reason = (err as Error).message || 'Failed to create destination folder hierarchy.';
              if (payload.items.length === 0) {
                failures.push({
                  path: chunk[0] || defaultTitle,
                  name: defaultTitle,
                  reason,
                });
                failedFiles += 1;
              } else {
                for (const item of payload.items) {
                  failures.push({
                    path: item.relativePath,
                    name: item.file.name,
                    reason,
                  });
                }
                failedFiles += payload.items.length;
              }
              updateJob((j) => ({
                ...j,
                status: 'failed',
                failedFiles,
                failures: [...failures],
                finishedAt: Date.now(),
              }));
              jobControlsRef.current.delete(jobId);
              setUploadRevision((r) => r + 1);
              return;
            }
          }
          flushProgress(true);
        }

        // Step 2: Stream each file with concurrency = 2 (each failure isolated & clearly reported)
        const qs = new URLSearchParams({
          scope: payload.scope,
          path: payload.targetRelPath,
        });
        if (payload.scope === 'disk' && payload.diskId) {
          qs.set('diskId', payload.diskId);
        }
        if (payload.conflict) qs.set('conflict', payload.conflict);
        const uploadUrl = `/api/files/upload?${qs.toString()}`;

        let cursor = 0;
        const workerCount = Math.min(2, Math.max(1, payload.items.length));

        const runWorker = async () => {
          while (!control.cancelled) {
            const idx = cursor++;
            if (idx >= payload.items.length) break;
            const entry = payload.items[idx];
            currentFileName = entry.relativePath;
            flushProgress();

            let abortHandle: (() => void) | null = null;
            try {
              const res = await uploadSingleFileWithProgress({
                url: uploadUrl,
                file: entry.file,
                relativePath: entry.relativePath,
                onBytesProgress: (loaded) => {
                  loadedPerFile[idx] = loaded;
                  flushProgress();
                },
                onRegisterAbort: (fn) => {
                  abortHandle = fn;
                  control.activeAborts.add(fn);
                },
              });

              if (res.warning) {
                failures.push({
                  path: entry.relativePath,
                  name: entry.file.name,
                  reason: res.warning,
                });
                failedFiles += 1;
              } else {
                loadedPerFile[idx] = entry.file.size;
                completedFiles += 1;
              }
            } catch (err: unknown) {
              loadedPerFile[idx] = 0;
              if (!control.cancelled) {
                failures.push({
                  path: entry.relativePath,
                  name: entry.file.name,
                  reason: (err as Error).message || 'Upload failed.',
                });
                failedFiles += 1;
              }
            } finally {
              if (abortHandle) {
                control.activeAborts.delete(abortHandle);
              }
              flushProgress(true);
              if (completedFiles % 10 === 0 && completedFiles > 0) {
                setUploadRevision((r) => r + 1);
              }
            }
          }
        };

        if (payload.items.length > 0 && !control.cancelled) {
          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        }

        const totalUploaded = loadedPerFile.reduce((sum, n) => sum + n, 0);
        const finalStatus: UploadJob['status'] = control.cancelled
          ? 'cancelled'
          : failures.length === 0
            ? 'completed'
            : completedFiles === 0 && payload.dirs.length === 0
              ? 'failed'
              : completedFiles === 0 && payload.items.length > 0
                ? 'failed'
                : 'completed_with_errors';

        updateJob((j) => ({
          ...j,
          status: j.status === 'cancelled' ? 'cancelled' : finalStatus,
          completedFiles,
          failedFiles,
          uploadedBytes: totalUploaded,
          failures: [...failures],
          currentFileName: '',
          finishedAt: Date.now(),
        }));

        jobControlsRef.current.delete(jobId);
        setUploadRevision((r) => r + 1);
        refreshStorage();
      })();
    },
    [refreshStorage]
  );

  useEffect(() => {
    apiRequest<AuthStatusResponse>('/api/auth/status')
      .then((res) => {
        setSetupRequired(res.setupRequired);
        setInstallerDownloadAvailable(Boolean(res.installerDownloadAvailable));
        if (res.version) setAppVersion(res.version);
        setSystemName(res.systemName || 'MONOLITH');
        if (res.language) setLanguage(normalizeLanguageCode(res.language));
        if (res.authenticated && res.user) {
          setApiCsrfToken(res.csrfToken);
          setUser(res.user);
        }
      })
      .finally(() => setBootLoading(false));
  }, []);

  // Theme & reduced motion synchronization
  useEffect(() => {
    const pref = user?.preferences.theme || 'dark';
    const applyTheme = () => {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const isDark = pref === 'dark' || (pref === 'system' && prefersDark);
      document.documentElement.classList.toggle('dark', isDark);
    };
    applyTheme();

    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener?.('change', applyTheme);
    document.documentElement.classList.toggle('reduce-motion', Boolean(user?.preferences.reducedMotion));

    return () => {
      mq.removeEventListener?.('change', applyTheme);
    };
  }, [user?.preferences.theme, user?.preferences.reducedMotion]);

  useEffect(() => {
    if (user) {
      refreshStorage();
      refreshInstalledApps();
      apiRequest<{ system: Record<string, string> }>('/api/settings')
        .then((res) => {
          if (res.system?.language) setLanguage(normalizeLanguageCode(res.system.language));
          if (res.system?.systemName) setSystemName(res.system.systemName);
        })
        .catch(() => {
          // ignore transient fetch failure
        });
    } else {
      setInstalledApps([]);
    }
  }, [user, refreshStorage, refreshInstalledApps]);

  const handleAuthenticated = (payload: {
    user: SafeUser;
    csrfToken: string;
    systemName: string;
    language?: string;
  }) => {
    setApiCsrfToken(payload.csrfToken);
    setUser(payload.user);
    setSystemName(payload.systemName || 'MONOLITH');
    if (payload.language) setLanguage(normalizeLanguageCode(payload.language));
    setSetupRequired(false);
  };

  const handleLogout = async () => {
    for (const control of jobControlsRef.current.values()) {
      control.cancelled = true;
      for (const abortFn of control.activeAborts) {
        try {
          abortFn();
        } catch {
          // ignore
        }
      }
    }
    jobControlsRef.current.clear();
    setUploadJobs([]);

    try {
      await apiRequest('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    } catch {
      // ignore
    }
    setApiCsrfToken(null);
    setUser(null);
    setWindows([]);
    setActiveWindowId(null);
    setTabletPrimary(null);
    setTabletSecondary(null);
    setMobileApp(null);
    setFinderLaunchOverride(undefined);
    setSettingsLaunchOverride(undefined);
    setPhotosLaunchOverride(undefined);
    setVideosLaunchOverride(undefined);
    setMusicLaunchOverride(undefined);
  };

  const handleUpdatePreferences = useCallback(async (prefs: UserPreferences) => {
    const res = await apiRequest<{ preferences: UserPreferences }>('/api/settings/user', {
      method: 'PATCH',
      body: JSON.stringify(prefs),
    });
    setUser((prev) => (prev ? { ...prev, preferences: res.preferences } : prev));
  }, []);

  const handleAddToDock = useCallback(
    (appId: AppId) => {
      const current = userRef.current;
      if (!current || appId === 'trash') return;
      const baseList = Array.isArray(current.preferences.dockAppIds)
        ? current.preferences.dockAppIds
        : [...DEFAULT_DOCK_APP_IDS];
      if (baseList.includes(appId)) return;
      const nextDock = [...baseList, appId];
      const nextPrefs: UserPreferences = {
        ...current.preferences,
        dockAppIds: nextDock,
      };
      setUser((prev) => (prev ? { ...prev, preferences: nextPrefs } : prev));
      void handleUpdatePreferences(nextPrefs);
    },
    [handleUpdatePreferences]
  );

  const handleRemoveFromDock = useCallback(
    (appId: AppId) => {
      const current = userRef.current;
      if (!current || appId === 'trash') return;
      const baseList = Array.isArray(current.preferences.dockAppIds)
        ? current.preferences.dockAppIds
        : [...DEFAULT_DOCK_APP_IDS];
      const nextDock = baseList.filter((id) => id !== appId);
      const nextPrefs: UserPreferences = {
        ...current.preferences,
        dockAppIds: nextDock,
      };
      setUser((prev) => (prev ? { ...prev, preferences: nextPrefs } : prev));
      void handleUpdatePreferences(nextPrefs);
    },
    [handleUpdatePreferences]
  );

  const openDesktopApp = useCallback(
    (
      appId: AppId,
      launchContext?: WindowState['launchContext'],
      options?: { forceNewWindow?: boolean }
    ) => {
      if (
        (appId === 'activity' || appId === 'backup' || appId === 'app_center') &&
        userRef.current?.role !== 'master_admin'
      ) {
        return;
      }
      // Trash opens directly inside File Manager — no separate Trash/Recycle Bin window
      const targetAppId: AppId = appId === 'trash' ? 'finder' : appId;
      const effectiveContext =
        appId === 'trash'
          ? { view: 'trash' as const, requestNonce: Date.now() }
          : launchContext;

      if (!options?.forceNewWindow) {
        const wantsViewer = effectiveContext?.mediaMode === 'viewer';
        const candidates = windows
          .filter((w) => {
            if (w.appId !== targetAppId) return false;
            const winIsViewer = w.launchContext?.mediaMode === 'viewer';
            return wantsViewer ? winIsViewer : !winIsViewer;
          })
          .sort((a, b) => b.zIndex - a.zIndex);
        const existing = candidates[0];

        if (existing && !effectiveContext) {
          setWindows((prev) =>
            normalizeWindowZOrder(
              prev.map((w) => (w.id === existing.id ? { ...w, minimized: false } : w)),
              existing.id
            )
          );
          setActiveWindowId(existing.id);
          return;
        }

        if (existing && effectiveContext) {
          setWindows((prev) =>
            normalizeWindowZOrder(
              prev.map((w) =>
                w.id === existing.id ? { ...w, minimized: false, launchContext: effectiveContext } : w
              ),
              existing.id
            )
          );
          setActiveWindowId(existing.id);
          return;
        }
      }

      const def = getAppById(targetAppId, installedAppsRef.current);
      const usableBounds = getUsableDesktopBounds(
        window.innerWidth,
        window.innerHeight,
        userRef.current?.preferences.dockPosition || 'bottom',
        Boolean(userRef.current?.preferences.dockAutoHide)
      );
      const offset = (windows.length % 6) * 26;
      const maxW = Math.max(480, usableBounds.maxX - usableBounds.minX);
      const maxH = Math.max(320, usableBounds.maxY - usableBounds.minY);
      const width = Math.min(def.defaultSize.width, maxW);
      const height = Math.min(def.defaultSize.height, maxH);
      const rawX = Math.round((window.innerWidth - width) / 2) + offset - 30;
      const rawY = Math.round((window.innerHeight - height) / 2) + offset - 30;
      const { x, y } = clampWindowSpawn(rawX, rawY, width, height, usableBounds);
      const id = `${targetAppId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const newWin: WindowState = {
        id,
        appId: targetAppId,
        title: getAppDisplayName(
          targetAppId,
          (key, vars) => translate(languageRef.current, key, vars),
          installedAppsRef.current
        ),
        x,
        y,
        width,
        height,
        minimized: false,
        maximized: false,
        zIndex: 10 + windows.length,
        launchContext: effectiveContext,
      };
      setWindows((prev) => normalizeWindowZOrder([...prev, newWin], id));
      setActiveWindowId(id);
    },
    [windows]
  );

  const clearMediaLaunchOverride = useCallback((appId: AppId | null) => {
    if (appId === null || appId === 'photos') setPhotosLaunchOverride(undefined);
    if (appId === null || appId === 'videos') setVideosLaunchOverride(undefined);
    if (appId === null || appId === 'music') setMusicLaunchOverride(undefined);
  }, []);

  const handleTabletSelectPrimary = useCallback((appId: AppId | null) => {
    if (
      (appId === 'activity' || appId === 'backup' || appId === 'app_center') &&
      userRef.current?.role !== 'master_admin'
    ) {
      return;
    }
    clearMediaLaunchOverride(appId);
    if (appId === 'trash') {
      setFinderLaunchOverride({ view: 'trash', requestNonce: Date.now() });
      setTabletPrimary('finder');
      return;
    }
    if (appId === 'finder') {
      setFinderLaunchOverride({ view: 'files', scope: 'personal', path: '', requestNonce: Date.now() });
    }
    setTabletPrimary(appId);
  }, [clearMediaLaunchOverride]);

  const handleTabletSelectSecondary = useCallback((appId: AppId | null) => {
    if (
      (appId === 'activity' || appId === 'backup' || appId === 'app_center') &&
      userRef.current?.role !== 'master_admin'
    ) {
      return;
    }
    clearMediaLaunchOverride(appId);
    if (appId === 'trash') {
      setFinderLaunchOverride({ view: 'trash', requestNonce: Date.now() });
      setTabletSecondary('finder');
      return;
    }
    setTabletSecondary(appId);
  }, [clearMediaLaunchOverride]);

  const handleMobileSelectApp = useCallback((appId: AppId | null) => {
    if (
      (appId === 'activity' || appId === 'backup' || appId === 'app_center') &&
      userRef.current?.role !== 'master_admin'
    ) {
      return;
    }
    clearMediaLaunchOverride(appId);
    if (appId === 'trash') {
      setFinderLaunchOverride({ view: 'trash', requestNonce: Date.now() });
      setMobileApp('finder');
      return;
    }
    if (appId === 'finder') {
      setFinderLaunchOverride({ view: 'files', scope: 'personal', path: '', requestNonce: Date.now() });
    }
    setMobileApp(appId);
  }, [clearMediaLaunchOverride]);

  const focusWindow = useCallback((id: string) => {
    setWindows((prev) =>
      normalizeWindowZOrder(
        prev.map((w) => (w.id === id ? { ...w, minimized: false } : w)),
        id
      )
    );
    setActiveWindowId(id);
  }, []);

  const closeWindow = useCallback((id: string) => {
    setWindows((prev) => prev.filter((w) => w.id !== id));
    setActiveWindowId((cur) => (cur === id ? null : cur));
  }, []);

  const minimizeWindow = useCallback((id: string) => {
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, minimized: true } : w)));
    setActiveWindowId((cur) => (cur === id ? null : cur));
  }, []);

  const maximizeWindow = useCallback((id: string) => {
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, maximized: !w.maximized } : w)));
  }, []);

  const moveWindow = useCallback((id: string, x: number, y: number) => {
    setWindows((prev) => prev.map((w) => (w.id === id ? { ...w, x, y } : w)));
  }, []);

  const updateWindowBounds = useCallback((id: string, rect: WindowRect) => {
    setWindows((prev) =>
      prev.map((w) => (w.id === id ? { ...w, x: rect.x, y: rect.y, width: rect.width, height: rect.height } : w))
    );
  }, []);

  const [settingsLaunchOverride, setSettingsLaunchOverride] = useState<WindowState['launchContext'] | undefined>(undefined);

  const openDiskInFileManager = useCallback(
    (diskId: string) => {
      const ctx: WindowState['launchContext'] = {
        view: 'files',
        scope: 'disk',
        diskId,
        path: '',
        requestNonce: Date.now(),
      };
      if (device.mode === 'desktop') {
        openDesktopApp('finder', ctx);
      } else if (device.mode === 'tablet') {
        setFinderLaunchOverride(ctx);
        setTabletPrimary('finder');
      } else {
        setFinderLaunchOverride(ctx);
        setMobileApp('finder');
      }
    },
    [device.mode, openDesktopApp]
  );

  const openStorageManager = useCallback(() => {
    const ctx: WindowState['launchContext'] = {
      settingsSection: 'storage',
      requestNonce: Date.now(),
    };
    if (device.mode === 'desktop') {
      openDesktopApp('settings', ctx);
    } else if (device.mode === 'tablet') {
      setSettingsLaunchOverride(ctx);
      setTabletPrimary('settings');
    } else {
      setSettingsLaunchOverride(ctx);
      setMobileApp('settings');
    }
  }, [device.mode, openDesktopApp]);

  const openFormatDriveInSettings = useCallback(
    (target: StorageFormatTarget) => {
      const ctx: WindowState['launchContext'] = {
        settingsSection: 'storage',
        formatTarget: target,
        requestNonce: Date.now(),
      };
      if (device.mode === 'desktop') {
        openDesktopApp('settings', ctx);
      } else if (device.mode === 'tablet') {
        setSettingsLaunchOverride(ctx);
        setTabletPrimary('settings');
      } else {
        setSettingsLaunchOverride(ctx);
        setMobileApp('settings');
      }
    },
    [device.mode, openDesktopApp]
  );

  const openMediaFileFromFinder = useCallback(
    (entry: FileEntry, siblingMedia: FileEntry[]) => {
      const targetApp: AppId =
        entry.category === 'image'
          ? 'photos'
          : entry.category === 'video'
            ? 'videos'
            : 'music';
      const ctx: WindowState['launchContext'] = {
        mediaMode: 'viewer',
        mediaEntry: entry,
        mediaPlaylist: siblingMedia,
        requestNonce: Date.now(),
      };

      if (device.mode === 'desktop') {
        openDesktopApp(targetApp, ctx);
      } else if (device.mode === 'tablet') {
        if (targetApp === 'photos') setPhotosLaunchOverride(ctx);
        else if (targetApp === 'videos') setVideosLaunchOverride(ctx);
        else setMusicLaunchOverride(ctx);
        setTabletPrimary(targetApp);
      } else {
        if (targetApp === 'photos') setPhotosLaunchOverride(ctx);
        else if (targetApp === 'videos') setVideosLaunchOverride(ctx);
        else setMusicLaunchOverride(ctx);
        setMobileApp(targetApp);
      }
    },
    [device.mode, openDesktopApp]
  );

  const handleFinderDataChanged = useCallback(() => {
    refreshStorage();
    setUploadRevision((r) => r + 1);
  }, [refreshStorage]);

  const handleOpenNewFinderWindow = useCallback(() => {
    openDesktopApp(
      'finder',
      { view: 'files', scope: 'personal', path: '', requestNonce: Date.now() },
      { forceNewWindow: true }
    );
  }, [openDesktopApp]);

  const handleOpenFileResult = useCallback(
    (hit: SmartSearchFileHit) => {
      const ctx: WindowState['launchContext'] = {
        view: 'files',
        scope: hit.scope,
        diskId: hit.diskId,
        path: hit.parentRelPath,
        highlightRelPath: hit.relPath,
        requestNonce: Date.now(),
      };
      if (device.mode === 'desktop') {
        openDesktopApp('finder', ctx);
      } else if (device.mode === 'tablet') {
        setFinderLaunchOverride(ctx);
        setTabletPrimary('finder');
      } else {
        setFinderLaunchOverride(ctx);
        setMobileApp('finder');
      }
    },
    [device.mode, openDesktopApp]
  );

  const openAppAcrossModes = useCallback(
    (targetId: AppId) => {
      if (device.mode === 'desktop') {
        openDesktopApp(targetId);
      } else if (device.mode === 'tablet') {
        handleTabletSelectPrimary(targetId);
      } else {
        handleMobileSelectApp(targetId);
      }
    },
    [device.mode, openDesktopApp, handleTabletSelectPrimary, handleMobileSelectApp]
  );

  useServerActivity(Boolean(user), user?.role === 'master_admin', language, () => {
    window.dispatchEvent(new CustomEvent('monolith-files-changed'));
    void refreshStorage();
  });

  const renderAppContent = (appId: AppId, launchContext?: WindowState['launchContext'], windowId?: string) => {
    if (!user) return null;
    switch (appId) {
      case 'finder':
      case 'trash':
        return (
          <FinderApp
            user={user}
            windowId={windowId}
            initialContext={appId === 'trash' ? { view: 'trash', requestNonce: Date.now() } : (launchContext || finderLaunchOverride)}
            trashCount={trashCount}
            onTrashCountChange={setTrashCount}
            onDataChanged={handleFinderDataChanged}
            onStartUpload={enqueueUpload}
            onRecordDownload={recordDownloadActivity}
            onOpenStorageManager={user.role === 'master_admin' ? openStorageManager : undefined}
            onOpenMediaFile={openMediaFileFromFinder}
            onOpenNewWindow={device.mode === 'desktop' ? handleOpenNewFinderWindow : undefined}
            onUpdatePreferences={handleUpdatePreferences}
            uploadRevision={uploadRevision}
          />
        );
      case 'photos':
        return (
          <PhotosApp
            launchContext={launchContext || photosLaunchOverride}
            currentUserId={user.id}
            onUpdatePreferences={handleUpdatePreferences}
            onRecordDownload={recordDownloadActivity}
          />
        );
      case 'videos':
        return <VideosApp launchContext={launchContext || videosLaunchOverride} />;
      case 'music':
        return <MusicApp launchContext={launchContext || musicLaunchOverride} />;
      case 'app_center':
        return user.role === 'master_admin' ? (
          <AppCenterApp
            user={user}
            installedApps={installedApps}
            onAppsChanged={refreshInstalledApps}
            onOpenInstalledApp={openAppAcrossModes}
          />
        ) : null;
      case 'backup':
        return user.role === 'master_admin' ? <BackupApp /> : null;
      case 'activity':
        return user.role === 'master_admin' ? <ActivityApp /> : null;
      case 'settings': {
        const effSettingsCtx = launchContext || settingsLaunchOverride;
        return (
          <SettingsApp
            user={user}
            systemName={systemName}
            language={language}
            storageOverview={storageOverview}
            initialSection={effSettingsCtx?.settingsSection}
            sectionNonce={effSettingsCtx?.requestNonce}
            formatTarget={effSettingsCtx?.formatTarget || null}
            onUpdatePreferences={handleUpdatePreferences}
            onUpdateSystemName={setSystemName}
            onLanguageChanged={(nextLang) => setLanguage(normalizeLanguageCode(nextLang))}
            onUserUpdated={setUser}
            onOpenDiskInFileManager={user.role === 'master_admin' ? openDiskInFileManager : undefined}
            onStorageMutated={refreshStorage}
            installedApps={installedApps}
            onAppsChanged={refreshInstalledApps}
            onOpenInstalledApp={openAppAcrossModes}
          />
        );
      }
      default: {
        if (isDynamicAppId(appId)) {
          const match = installedApps.find((item) => item.id === appId);
          if (!match) {
            return (
              <div className="flex h-full items-center justify-center p-6 text-xs text-neutral-500">
                Application unavailable.
              </div>
            );
          }
          return (
            <WebAppFrame
              app={match}
              isAdmin={user.role === 'master_admin'}
              onAppUpdated={refreshInstalledApps}
            />
          );
        }
        return null;
      }
    }
  };

  if (bootLoading) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-neutral-950 text-neutral-300 text-xs tracking-wider">
        MONOLITH OS
      </div>
    );
  }

  return (
    <I18nProvider language={language}>
      {!user ? (
        <>
          <AuthGate
            mode={setupRequired ? 'setup' : 'login'}
            systemName={systemName}
            installerVersion={appVersion}
            installerDownloadAvailable={installerDownloadAvailable}
            onAuthenticated={handleAuthenticated}
          />
          <OfflineIndicator />
        </>
      ) : (
        <>
          {device.mode === 'desktop' && (
            <DesktopShell
              user={user}
              systemName={systemName}
              storageOverview={storageOverview}
              trashCount={trashCount}
              installedApps={installedApps}
              uploadJobs={uploadJobs}
              onClearCompletedUploads={clearCompletedUploads}
              onCancelUploadJob={cancelUploadJob}
              windows={windows}
              activeWindowId={activeWindowId}
              onOpenApp={openDesktopApp}
              onAddToDock={handleAddToDock}
              onRemoveFromDock={handleRemoveFromDock}
              onOpenFileResult={handleOpenFileResult}
              onAppCreated={() => {
                void refreshInstalledApps();
              }}
              onFormatDrive={user.role === 'master_admin' ? openFormatDriveInSettings : undefined}
              onFocusWindow={focusWindow}
              onCloseWindow={closeWindow}
              onMinimizeWindow={minimizeWindow}
              onMaximizeWindow={maximizeWindow}
              onMoveWindow={moveWindow}
              onUpdateWindowBounds={updateWindowBounds}
              onLogout={handleLogout}
              renderApp={(win) => renderAppContent(win.appId, win.launchContext, win.id)}
            />
          )}

          {device.mode === 'tablet' && (
            <TabletShell
              user={user}
              systemName={systemName}
              storageOverview={storageOverview}
              trashCount={trashCount}
              installedApps={installedApps}
              uploadJobs={uploadJobs}
              onClearCompletedUploads={clearCompletedUploads}
              onCancelUploadJob={cancelUploadJob}
              primaryApp={tabletPrimary}
              secondaryApp={tabletSecondary}
              isLandscape={device.isLandscape}
              onSelectPrimary={handleTabletSelectPrimary}
              onSelectSecondary={handleTabletSelectSecondary}
              onOpenFileResult={handleOpenFileResult}
              onAppCreated={() => {
                void refreshInstalledApps();
              }}
              onLogout={handleLogout}
              renderAppById={(appId) => renderAppContent(appId)}
            />
          )}

          {device.mode === 'mobile' && (
            <MobileShell
              user={user}
              systemName={systemName}
              storageOverview={storageOverview}
              trashCount={trashCount}
              installedApps={installedApps}
              uploadJobs={uploadJobs}
              onClearCompletedUploads={clearCompletedUploads}
              onCancelUploadJob={cancelUploadJob}
              activeApp={mobileApp}
              onSelectApp={handleMobileSelectApp}
              onOpenFileResult={handleOpenFileResult}
              onAppCreated={() => {
                void refreshInstalledApps();
              }}
              onLogout={handleLogout}
              renderAppById={(appId) => renderAppContent(appId)}
            />
          )}

          <OfflineIndicator />
        </>
      )}
    </I18nProvider>
  );
}
