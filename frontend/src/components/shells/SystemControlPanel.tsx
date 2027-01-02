import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Activity,
  AlertCircle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Folder,
  HardDrive,
  Loader2,
  LogOut,
  Power,
  RotateCcw,
  Trash2,
  User as UserIcon,
  Wifi,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import { useOnlineStatus } from '../../hooks/usePWAInstall';
import { useI18n } from '../../i18n/I18nContext';
import { NotificationList } from './Notifications';
import type { DrivesOverviewPayload, 
  NetworkTelemetry,
  SafeUser,
  StorageFormatTarget,
  StorageOverview,
  UploadJob,
} from '../../types/monolith';
import { apiRequest } from '../../utils/api';
import { formatBytes } from '../../utils/format';
import { UserAvatar } from '../UserAvatar';

interface SystemControlPanelProps {
  user: SafeUser;
  storageOverview: StorageOverview | null;
  uploadJobs: UploadJob[];
  onClose: () => void;
  onOpenAccountPreferences: () => void;
  onFormatDrive?: (target: StorageFormatTarget) => void;
  onLogout: () => void;
  onClearFinished: () => void;
  onCancelJob: (jobId: string) => void;
}

interface TrafficSample {
  rx: number;
  tx: number;
}

const HISTORY_LENGTH = 24;

function formatRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let idx = 0;
  let val = bytesPerSec;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : val >= 100 ? 0 : val >= 10 ? 1 : 2;
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

function getScaleLabel(maxBytesPerSec: number): string {
  if (maxBytesPerSec >= 1024 * 1024 * 1024) return 'GB/s';
  if (maxBytesPerSec >= 1024 * 1024) return 'MB/s';
  if (maxBytesPerSec >= 1024) return 'KB/s';
  return 'B/s';
}

function buildPolylinePoints(values: number[], width: number, height: number, maxValue: number): string {
  const safeMax = Math.max(1024, maxValue);
  const padTop = 6;
  const padBottom = 6;
  const usableHeight = Math.max(1, height - padTop - padBottom);
  const stepX = values.length > 1 ? width / (values.length - 1) : width;

  return values
    .map((v, i) => {
      const x = Math.round(i * stepX * 10) / 10;
      const ratio = Math.min(1, Math.max(0, v / safeMax));
      const y = Math.round((height - padBottom - ratio * usableHeight) * 10) / 10;
      return `${x},${y}`;
    })
    .join(' ');
}

export const SystemControlPanel = React.forwardRef<HTMLElement, SystemControlPanelProps>(({
  user,
  storageOverview,
  uploadJobs,
  onClose,
  onOpenAccountPreferences,
  onFormatDrive,
  onLogout,
  onClearFinished,
  onCancelJob,
}, ref) => {
  const { t } = useI18n();
  const isAdmin = user.role === 'master_admin';

  const [userExpanded, setUserExpanded] = useState(false);
  const [drivesExpanded, setDrivesExpanded] = useState(false);
  const [telemetry, setTelemetry] = useState<NetworkTelemetry | null>(null);
  const [samples, setSamples] = useState<TrafficSample[]>(() =>
    Array.from({ length: HISTORY_LENGTH }, () => ({ rx: 0, tx: 0 }))
  );

  // Reboot & Shutdown confirmation modals (Master Admin)
  const [powerModal, setPowerModal] = useState<'reboot' | 'shutdown' | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);
  const [powerError, setPowerError] = useState('');

  const gradientId = useId();
  const isOnline = useOnlineStatus();

  const activeUploadJobs = uploadJobs.filter((j) => j.status === 'uploading');
  const isUploading = activeUploadJobs.length > 0;
  const activeUploadSpeed = activeUploadJobs.reduce((sum, j) => sum + (j.speedBytesPerSec || 0), 0);
  const activeUploadSpeedRef = useRef(0);
  activeUploadSpeedRef.current = activeUploadSpeed;

  // Poll live network telemetry while control panel is open
  useEffect(() => {
    let active = true;

    const poll = async () => {
      try {
        const snap = await apiRequest<NetworkTelemetry>('/api/system/network');
        if (!active) return;
        setTelemetry(snap);
        const effectiveTx = Math.max(snap.txBytesPerSec, Math.round(activeUploadSpeedRef.current));
        const effectiveRx = snap.rxBytesPerSec;
        setSamples((prev) => [...prev.slice(-(HISTORY_LENGTH - 1)), { rx: effectiveRx, tx: effectiveTx }]);
      } catch {
        // Ignore transient offline error
      }
    };

    poll();
    const timer = window.setInterval(poll, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const chartStats = useMemo(() => {
    const rxValues = samples.map((s) => s.rx);
    const txValues = samples.map((s) => s.tx);
    const peak = Math.max(1024, ...rxValues, ...txValues);
    const rxPoints = buildPolylinePoints(rxValues, 300, 76, peak);
    const txPoints = buildPolylinePoints(txValues, 300, 76, peak);
    const rxAreaPoints = `0,76 ${rxPoints} 300,76`;
    const latest = samples[samples.length - 1] || { rx: 0, tx: 0 };
    return {
      peak,
      unitLabel: getScaleLabel(peak),
      rxPoints,
      txPoints,
      rxAreaPoints,
      latestRx: latest.rx,
      latestTx: latest.tx,
    };
  }, [samples]);

  // Disk yang baru dipasang atau dicabut muncul sendiri selagi panel terbuka.
  const [liveDrives, setLiveDrives] = useState<DrivesOverviewPayload | null>(null);
  useEffect(() => {
    if (!isAdmin) return;
    const load = () => {
      apiRequest<DrivesOverviewPayload>('/api/storage/drives').then(setLiveDrives).catch(() => {});
    };
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [isAdmin]);

  // Drives vs Disk summary computation
  const drivesPayload = liveDrives ?? storageOverview?.drives;
  const adminUsedBytes = drivesPayload ? drivesPayload.formattedUsedBytes : (storageOverview?.usedBytes ?? 0);
  const adminTotalBytes = drivesPayload ? drivesPayload.formattedTotalBytes : (storageOverview?.totalBytes ?? 0);
  const adminPct = adminTotalBytes > 0 ? Math.min(100, Math.round((adminUsedBytes / adminTotalBytes) * 1000) / 10) : 0;

  const stdUsed = storageOverview?.currentUser.usedBytes ?? 0;
  const stdQuota = storageOverview?.currentUser.quotaBytes ?? 0;
  const stdHasQuota = stdQuota > 0;
  const stdTotal = stdHasQuota ? stdQuota : (storageOverview?.totalBytes ?? 0);
  const stdPct = stdTotal > 0 ? Math.min(100, Math.round(((stdHasQuota ? stdUsed : (storageOverview?.usedBytes ?? 0)) / stdTotal) * 1000) / 10) : 0;

  const handleReboot = async () => {
    setPowerBusy(true);
    setPowerError('');
    try {
      await apiRequest('/api/system/reboot', { method: 'POST', body: JSON.stringify({}) });
      setPowerModal(null);
      onClose();
    } catch (err: unknown) {
      setPowerError((err as Error).message || 'Host reboot failed.');
    } finally {
      setPowerBusy(false);
    }
  };

  const handleShutdown = async () => {
    setPowerBusy(true);
    setPowerError('');
    try {
      await apiRequest('/api/system/shutdown', { method: 'POST', body: JSON.stringify({}) });
      setPowerModal(null);
      onClose();
    } catch (err: unknown) {
      setPowerError((err as Error).message || 'Shutdown failed.');
    } finally {
      setPowerBusy(false);
    }
  };

  return (
    <>
      <motion.aside
        ref={ref}
        role="dialog"
        aria-label="System Control Panel"
        data-testid="system-control-panel"
        initial={{ opacity: 0, y: -8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -8, scale: 0.98 }}
        transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
        onClick={(e) => e.stopPropagation()}
        className="fixed right-3 top-10 z-[100] w-[364px] max-w-[calc(100vw-24px)] max-h-[calc(100vh-110px)] overflow-y-auto no-scrollbar rounded-2xl border border-neutral-200/90 dark:border-neutral-800/90 bg-white/[0.97] dark:bg-neutral-950/[0.97] monolith-glass p-2.5 shadow-2xl space-y-2.5 text-neutral-900 dark:text-neutral-100"
      >
        {/* Box 1: User Account Card (Expandable) */}
        <section className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-neutral-900/65 overflow-hidden">
          <button
            type="button"
            data-testid="panel-user-toggle"
            aria-expanded={userExpanded}
            onClick={() => setUserExpanded((v) => !v)}
            className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-neutral-100/80 dark:hover:bg-neutral-800/60 transition-colors"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <UserAvatar
                displayName={user.displayName}
                username={user.username}
                avatarUrl={user.avatarUrl}
                size="sm"
              />
              <div className="min-w-0">
                <p className="text-xs font-semibold truncate">{user.displayName}</p>
                <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                  {user.username} · {isAdmin ? t('panel.adminRole') : t('panel.standardRole')}
                </p>
              </div>
            </div>
            <ChevronDown
              className={`w-4 h-4 shrink-0 text-neutral-500 transition-transform duration-150 ${
                userExpanded ? 'rotate-180' : ''
              }`}
            />
          </button>

          <AnimatePresence initial={false}>
            {userExpanded && (
              <motion.div
                data-testid="panel-user-actions"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                className="overflow-hidden border-t border-neutral-200 dark:border-neutral-800"
              >
                <div className="p-1.5 space-y-1">
                  <button
                    type="button"
                    onClick={() => {
                      onOpenAccountPreferences();
                      onClose();
                    }}
                    className="monolith-menu-item w-full flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs font-medium transition-colors"
                  >
                    <span>{t('panel.accountPrefs')}</span>
                    <UserIcon className="w-3.5 h-3.5 opacity-75" />
                  </button>

                  {isAdmin && (
                    <div className="grid grid-cols-2 gap-1 pt-0.5">
                      <button
                        type="button"
                        data-testid="panel-reboot-btn"
                        onClick={() => {
                          setPowerError('');
                          setPowerModal('reboot');
                        }}
                        className="monolith-menu-item flex items-center justify-between gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-3 py-2 text-xs font-medium transition-colors"
                      >
                        <span>{t('panel.reboot')}</span>
                        <RotateCcw className="w-3.5 h-3.5 opacity-75" />
                      </button>
                      <button
                        type="button"
                        data-testid="panel-shutdown-btn"
                        onClick={() => {
                          setPowerError('');
                          setPowerModal('shutdown');
                        }}
                        className="monolith-menu-item flex items-center justify-between gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-3 py-2 text-xs font-medium transition-colors"
                      >
                        <span>{t('panel.shutdown')}</span>
                        <Power className="w-3.5 h-3.5 opacity-75" />
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onLogout();
                    }}
                    className="monolith-menu-item w-full flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs font-medium transition-colors"
                  >
                    <span>{t('panel.signOut')}</span>
                    <LogOut className="w-3.5 h-3.5 opacity-75" />
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </section>

        {/* Box 2: Network Status & Real-time Upload/Download Line Chart */}
        <section
          data-testid="panel-network-box"
          className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-neutral-900/65 p-3 space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {isOnline && telemetry?.connected !== false ? (
                <Wifi className="w-3.5 h-3.5 shrink-0 text-neutral-900 dark:text-white" />
              ) : (
                <WifiOff className="w-3.5 h-3.5 shrink-0 text-neutral-500" />
              )}
              <span className="text-xs font-semibold truncate">{t('panel.networkStatus')}</span>
            </div>
            <span className="text-[11px] font-mono tabular-nums text-neutral-500 dark:text-neutral-400 truncate">
              {isOnline
                ? telemetry
                  ? `${telemetry.interfaceName} · ${telemetry.ipv4}`
                  : t('panel.lanConnected')
                : t('panel.offline')}
            </span>
          </div>

          <div className="rounded-lg border border-neutral-200/80 dark:border-neutral-800 bg-white/85 dark:bg-neutral-950/85 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-[10px] tabular-nums">
              <div className="flex items-center gap-2.5 text-neutral-600 dark:text-neutral-400">
                <span className="inline-flex items-center gap-1">
                  <span className="monolith-accent inline-block h-[2px] w-3" aria-hidden="true" />
                  <span>{t('panel.down')}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span
                    className="inline-block h-0 w-3 border-t-2 border-dashed border-[var(--color-accent)] opacity-60"
                    aria-hidden="true"
                  />
                  <span>{t('panel.up')}</span>
                </span>
              </div>

              <div
                data-testid="network-chart-units"
                className="flex items-center gap-2 font-mono text-[10px] text-neutral-700 dark:text-neutral-300"
              >
                <span>↓ {formatRate(chartStats.latestRx)}</span>
                <span>↑ {formatRate(chartStats.latestTx)}</span>
                <span className="text-neutral-400 dark:text-neutral-500">({chartStats.unitLabel})</span>
              </div>
            </div>

            <svg
              viewBox="0 0 300 76"
              className="h-[76px] w-full overflow-visible"
              role="img"
              aria-label="Realtime network upload and download throughput graph"
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" style={{ stopColor: 'var(--color-accent)' }} stopOpacity="0.18" />
                  <stop offset="100%" style={{ stopColor: 'var(--color-accent)' }} stopOpacity="0.01" />
                </linearGradient>
              </defs>

              {[19, 38, 57].map((y) => (
                <line
                  key={y}
                  x1={0}
                  y1={y}
                  x2={300}
                  y2={y}
                  stroke="currentColor"
                  strokeOpacity={0.08}
                  strokeDasharray="2 3"
                  strokeWidth={1}
                />
              ))}

              <polygon
                points={chartStats.rxAreaPoints}
                fill={`url(#${gradientId})`}
                className="text-[var(--color-accent)]"
              />

              <polyline
                fill="none"
                stroke="currentColor"
                strokeWidth={1.75}
                strokeLinejoin="round"
                strokeLinecap="round"
                points={chartStats.rxPoints}
                className="text-[var(--color-accent)]"
              />

              <polyline
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeDasharray="4 3"
                strokeLinejoin="round"
                strokeLinecap="round"
                points={chartStats.txPoints}
                className="text-[var(--color-accent)] opacity-60"
              />
            </svg>
          </div>
        </section>

        {/* Box 3: Drives (Master Admin) OR Disk (Standard User) */}
        <section
          data-testid={isAdmin ? 'panel-drives-card' : 'panel-disk-card'}
          className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-neutral-900/65 overflow-hidden"
        >
          <button
            type="button"
            data-testid={isAdmin ? 'panel-drives-trigger' : 'panel-disk-trigger'}
            aria-expanded={drivesExpanded}
            onClick={() => setDrivesExpanded((v) => !v)}
            className="w-full px-3.5 py-2.5 text-left hover:bg-neutral-100/80 dark:hover:bg-neutral-800/60 transition-colors space-y-2"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900">
                  <HardDrive className="w-4 h-4 text-neutral-700 dark:text-neutral-300" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold truncate">
                    {isAdmin ? t('panel.drives') : t('panel.disk')}
                  </p>
                  <p className="text-[11px] font-mono tabular-nums text-neutral-500 dark:text-neutral-400 truncate">
                    {storageOverview
                      ? isAdmin
                        ? `${formatBytes(adminUsedBytes)} / ${formatBytes(adminTotalBytes)}`
                        : stdHasQuota
                          ? `${formatBytes(stdUsed)} / ${formatBytes(stdQuota)}`
                          : `${formatBytes(storageOverview.usedBytes)} / ${formatBytes(storageOverview.totalBytes)}`
                      : t('panel.checkingStorage')}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {storageOverview && (
                  <span className="text-[11px] font-mono tabular-nums text-neutral-600 dark:text-neutral-300">
                    {isAdmin ? `${adminPct}%` : `${stdPct}%`}
                  </span>
                )}
                <ChevronDown
                  className={`w-4 h-4 text-neutral-500 transition-transform duration-150 ${
                    drivesExpanded ? 'rotate-180' : ''
                  }`}
                />
              </div>
            </div>

            {storageOverview && (
              <div
                data-testid="panel-drives-aggregate-bar"
                className="h-1.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden"
              >
                <div
                  className="monolith-accent h-full transition-all"
                  style={{ width: `${Math.min(100, isAdmin ? adminPct : stdPct)}%` }}
                />
              </div>
            )}
          </button>

          <AnimatePresence initial={false}>
            {drivesExpanded && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                className="overflow-hidden border-t border-neutral-200 dark:border-neutral-800 bg-white/60 dark:bg-neutral-950/60"
              >
                {isAdmin ? (
                  <div className="p-2.5 space-y-2 max-h-[240px] overflow-y-auto no-scrollbar">
                    {(drivesPayload?.items || []).map((item) => {
                      const pct =
                        item.mounted && item.totalBytes > 0
                          ? Math.min(100, Math.round((item.usedBytes / item.totalBytes) * 1000) / 10)
                          : 0;
                      return (
                        <div
                          key={item.id}
                          data-testid={`panel-drive-item-${item.partName || item.diskName}`}
                          className="rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white/85 dark:bg-neutral-900/75 p-2.5 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-semibold truncate">{item.label}</span>
                                <span className="rounded bg-neutral-100 dark:bg-neutral-800 px-1.5 py-0.5 text-[9px] font-mono uppercase text-neutral-600 dark:text-neutral-300 shrink-0">
                                  {item.isFormatted ? item.fsType : t('panel.unformatted')}
                                </span>
                              </div>
                              <p className="text-[10px] font-mono text-neutral-500 dark:text-neutral-400 truncate mt-0.5">
                                {item.partPath || item.diskPath}
                                {item.model ? ` · ${item.model}` : ''}
                              </p>
                            </div>

                            {item.isFormatted ? (
                              item.mounted && <span className="text-[11px] font-mono tabular-nums text-neutral-700 dark:text-neutral-300 shrink-0">
                                {pct}%
                              </span>
                            ) : (
                              !item.isSystemDisk &&
                              !item.isSystemPartition && (
                                <button
                                  type="button"
                                  data-testid={`panel-drive-format-${item.partName || item.diskName}`}
                                  onClick={() => {
                                    onFormatDrive?.({
                                      kind: item.kind,
                                      diskName: item.diskName,
                                      diskPath: item.diskPath,
                                      partName: item.partName,
                                      partPath: item.partPath,
                                      label: item.label,
                                      requestNonce: Date.now(),
                                    });
                                    onClose();
                                  }}
                                  className="monolith-accent shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium hover:opacity-90"
                                >
                                  {t('panel.format')}
                                </button>
                              )
                            )}
                          </div>

                          {item.isFormatted && item.mounted ? (
                            <>
                              <div
                                data-testid={`panel-drive-bar-${item.partName || item.diskName}`}
                                className="h-1.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden"
                              >
                                <div
                                  className="monolith-accent h-full transition-all"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-neutral-500 dark:text-neutral-400">
                                <span>{formatBytes(item.usedBytes)} / {formatBytes(item.totalBytes)}</span>
                                <span>{t('finder.free', { size: formatBytes(item.freeBytes) })}</span>
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="h-1.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800" />
                              <p className="text-[11px] font-mono tabular-nums text-neutral-600 dark:text-neutral-400">
                                {t('storage.totalCapacity')}: {formatBytes(item.sizeBytes)}
                              </p>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="p-3 grid grid-cols-3 gap-2 text-[11px] tabular-nums">
                    <div>
                      <p className="text-neutral-500">{t('storage.usedSpace')}</p>
                      <p className="font-mono font-semibold mt-0.5">{formatBytes(stdUsed)}</p>
                    </div>
                    <div>
                      <p className="text-neutral-500">{t('storage.allocated')}</p>
                      <p className="font-mono font-semibold mt-0.5">
                        {stdHasQuota ? formatBytes(stdQuota) : t('storage.unlimited')}
                      </p>
                    </div>
                    <div>
                      <p className="text-neutral-500">{t('storage.available')}</p>
                      <p className="font-mono font-semibold mt-0.5">
                        {stdHasQuota
                          ? formatBytes(Math.max(0, stdQuota - stdUsed))
                          : formatBytes(storageOverview?.freeBytes ?? 0)}
                      </p>
                    </div>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </section>

        <NotificationList />
      </motion.aside>

      {/* Reboot Confirmation Modal */}
      {powerModal === 'reboot' &&
        createPortal(
          <div
            role="dialog"
            aria-label={t('panel.rebootTitle')}
            data-testid="reboot-confirm-modal"
            data-control-panel-portal="true"
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => !powerBusy && setPowerModal(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-4"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">{t('panel.rebootTitle')}</h3>
                <button
                  type="button"
                  disabled={powerBusy}
                  onClick={() => setPowerModal(null)}
                  className="p-1 text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-xs text-neutral-600 dark:text-neutral-400 leading-relaxed">
                {t('panel.rebootDesc')}
              </p>
              {powerError && (
                <div role="alert" className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-950 px-3 py-2 text-xs">
                  {powerError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={powerBusy}
                  onClick={() => setPowerModal(null)}
                  className="rounded-lg px-3 py-1.5 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  {t('settings.cancel')}
                </button>
                <button
                  type="button"
                  disabled={powerBusy}
                  onClick={handleReboot}
                  className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-50"
                >
                  {powerBusy ? t('panel.rebooting') : t('panel.rebootConfirm')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Shutdown Confirmation Modal */}
      {powerModal === 'shutdown' &&
        createPortal(
          <div
            role="dialog"
            aria-label={t('panel.shutdownTitle')}
            data-testid="shutdown-confirm-modal"
            data-control-panel-portal="true"
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => !powerBusy && setPowerModal(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-4"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">{t('panel.shutdownTitle')}</h3>
                <button
                  type="button"
                  disabled={powerBusy}
                  onClick={() => setPowerModal(null)}
                  className="p-1 text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-xs text-neutral-600 dark:text-neutral-400 leading-relaxed">
                {t('panel.shutdownDesc')}
              </p>
              {powerError && (
                <div role="alert" className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-950 px-3 py-2 text-xs">
                  {powerError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={powerBusy}
                  onClick={() => setPowerModal(null)}
                  className="rounded-lg px-3 py-1.5 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  {t('settings.cancel')}
                </button>
                <button
                  type="button"
                  disabled={powerBusy}
                  data-testid="shutdown-submit-btn"
                  onClick={handleShutdown}
                  className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-50"
                >
                  {powerBusy ? t('panel.shuttingDown') : t('panel.shutdownConfirm')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
});
SystemControlPanel.displayName = 'SystemControlPanel';
