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
import type {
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
  const [activityExpanded, setActivityExpanded] = useState(false);
  const [expandedFailureJobs, setExpandedFailureJobs] = useState<Record<string, boolean>>({});
  const [telemetry, setTelemetry] = useState<NetworkTelemetry | null>(null);
  const [samples, setSamples] = useState<TrafficSample[]>(() =>
    Array.from({ length: HISTORY_LENGTH }, () => ({ rx: 0, tx: 0 }))
  );

  // Reboot & Shutdown confirmation modals (Master Admin)
  const [powerModal, setPowerModal] = useState<'reboot' | 'shutdown' | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);
  const [powerError, setPowerError] = useState('');
  const [linuxUsername, setLinuxUsername] = useState('');
  const [linuxPassword, setLinuxPassword] = useState('');

  const gradientId = useId();
  const isOnline = useOnlineStatus();

  const activeUploadJobs = uploadJobs.filter((j) => j.status === 'uploading');
  const isUploading = activeUploadJobs.length > 0;
  const activeUploadSpeed = activeUploadJobs.reduce((sum, j) => sum + (j.speedBytesPerSec || 0), 0);
  const activeUploadSpeedRef = useRef(0);
  activeUploadSpeedRef.current = activeUploadSpeed;

  const activeTotalBytes = activeUploadJobs.reduce((sum, j) => sum + j.totalBytes, 0);
  const activeUploadedBytes = activeUploadJobs.reduce((sum, j) => sum + j.uploadedBytes, 0);
  const uploadPercent =
    activeTotalBytes > 0
      ? Math.min(100, Math.round((activeUploadedBytes / activeTotalBytes) * 100))
      : isUploading
        ? 50
        : 0;
  const hasFinishedJobs = uploadJobs.some((j) => j.status !== 'uploading');

  // Auto-expand Disk Activity card if an active upload is running
  useEffect(() => {
    if (isUploading) {
      setActivityExpanded(true);
    }
  }, [isUploading]);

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

  // Drives vs Disk summary computation
  const drivesPayload = storageOverview?.drives;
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

  const handleShutdown = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUser = linuxUsername.trim();
    if (!cleanUser) {
      setPowerError('Linux host username is required.');
      return;
    }
    if (cleanUser === 'root') {
      setPowerError(t('panel.noRootHint'));
      return;
    }
    if (!linuxPassword) {
      setPowerError('Linux host password is required.');
      return;
    }
    setPowerBusy(true);
    setPowerError('');
    try {
      await apiRequest('/api/system/shutdown', {
        method: 'POST',
        body: JSON.stringify({ username: cleanUser, password: linuxPassword }),
      });
      setPowerModal(null);
      setLinuxPassword('');
      onClose();
    } catch (err: unknown) {
      setPowerError((err as Error).message || 'Shutdown verification failed.');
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
                    className="w-full flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs font-medium hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950 transition-colors"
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
                        className="flex items-center justify-between gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-3 py-2 text-xs font-medium hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950 transition-colors"
                      >
                        <span>{t('panel.reboot')}</span>
                        <RotateCcw className="w-3.5 h-3.5 opacity-75" />
                      </button>
                      <button
                        type="button"
                        data-testid="panel-shutdown-btn"
                        onClick={() => {
                          setPowerError('');
                          setLinuxUsername('');
                          setLinuxPassword('');
                          setPowerModal('shutdown');
                        }}
                        className="flex items-center justify-between gap-2 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-3 py-2 text-xs font-medium hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950 transition-colors"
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
                    className="w-full flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs font-medium hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950 transition-colors"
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
                  <span className="inline-block h-[2px] w-3 bg-neutral-900 dark:bg-white" aria-hidden="true" />
                  <span>{t('panel.down')}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span
                    className="inline-block h-0 w-3 border-t-2 border-dashed border-neutral-500 dark:border-neutral-400"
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
                  <stop offset="0%" stopColor="currentColor" stopOpacity="0.18" />
                  <stop offset="100%" stopColor="currentColor" stopOpacity="0.01" />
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
                className="text-neutral-900 dark:text-white"
              />

              <polyline
                fill="none"
                stroke="currentColor"
                strokeWidth={1.75}
                strokeLinejoin="round"
                strokeLinecap="round"
                points={chartStats.rxPoints}
                className="text-neutral-900 dark:text-white"
              />

              <polyline
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeDasharray="4 3"
                strokeLinejoin="round"
                strokeLinecap="round"
                points={chartStats.txPoints}
                className="text-neutral-500 dark:text-neutral-400"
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
                  className="h-full bg-neutral-900 dark:bg-white transition-all"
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
                        item.isFormatted && item.totalBytes > 0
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
                              <span className="text-[11px] font-mono tabular-nums text-neutral-700 dark:text-neutral-300 shrink-0">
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
                                  className="shrink-0 rounded-md bg-neutral-900 dark:bg-white px-2.5 py-1 text-[11px] font-medium text-white dark:text-neutral-950 hover:opacity-90"
                                >
                                  {t('panel.format')}
                                </button>
                              )
                            )}
                          </div>

                          {item.isFormatted ? (
                            <>
                              <div
                                data-testid={`panel-drive-bar-${item.partName || item.diskName}`}
                                className="h-1.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden"
                              >
                                <div
                                  className="h-full bg-neutral-900 dark:bg-white transition-all"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-neutral-500 dark:text-neutral-400">
                                <span>{formatBytes(item.usedBytes)} / {formatBytes(item.totalBytes)}</span>
                                <span>{t('finder.free', { size: formatBytes(item.freeBytes) })}</span>
                              </div>
                            </>
                          ) : (
                            <p className="text-[11px] font-mono tabular-nums text-neutral-600 dark:text-neutral-400">
                              {t('storage.totalCapacity')}: {formatBytes(item.sizeBytes)}
                            </p>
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

        {/* Box 4: Separate Disk Activity Card */}
        <section
          data-testid="panel-activity-card"
          className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-neutral-900/65 overflow-hidden"
        >
          <button
            type="button"
            data-testid="disk-activity-trigger"
            aria-expanded={activityExpanded}
            onClick={() => setActivityExpanded((v) => !v)}
            className="relative w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-neutral-100/80 dark:hover:bg-neutral-800/60 transition-colors overflow-hidden"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900">
                {isUploading ? (
                  <motion.span
                    aria-hidden="true"
                    animate={{ y: [1.5, -1.5, 1.5] }}
                    transition={{ duration: 0.9, repeat: Infinity, ease: 'easeInOut' }}
                    className="inline-flex items-center"
                  >
                    <ArrowUpFromLine className="w-4 h-4 text-neutral-900 dark:text-white" />
                  </motion.span>
                ) : (
                  <Activity className="w-4 h-4 text-neutral-700 dark:text-neutral-300" />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-xs font-semibold truncate">
                  {t('panel.activityOnly')}{isUploading ? ` · ${uploadPercent}%` : ''}
                </p>
                <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                  {uploadJobs.length > 0
                    ? t('panel.transfers', { count: uploadJobs.length })
                    : t('panel.noActivity')}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {uploadJobs.length > 0 && (
                <span className="text-[11px] font-mono tabular-nums text-neutral-500 dark:text-neutral-400">
                  {uploadJobs.length}
                </span>
              )}
              <ChevronDown
                className={`w-4 h-4 text-neutral-500 transition-transform duration-150 ${
                  activityExpanded ? 'rotate-180' : ''
                }`}
              />
            </div>

            {isUploading && (
              <span
                aria-hidden="true"
                className="absolute bottom-0 left-0 h-[2px] bg-neutral-900 dark:bg-white transition-all duration-200"
                style={{ width: `${uploadPercent}%` }}
              />
            )}
          </button>

          <AnimatePresence initial={false}>
            {activityExpanded && (
              <motion.div
                data-testid="upload-activity-popover"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                className="overflow-hidden border-t border-neutral-200 dark:border-neutral-800 bg-white/60 dark:bg-neutral-950/60"
              >
                {hasFinishedJobs && (
                  <div className="flex items-center justify-between border-b border-neutral-200/70 dark:border-neutral-800/70 px-3.5 py-1.5">
                    <span className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                      {t('panel.transfers', { count: uploadJobs.length })}
                    </span>
                    <button
                      type="button"
                      onClick={onClearFinished}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-neutral-600 dark:text-neutral-400 hover:bg-neutral-200/70 dark:hover:bg-neutral-800 hover:text-neutral-950 dark:hover:text-white transition-colors"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>{t('panel.clear')}</span>
                    </button>
                  </div>
                )}

                {uploadJobs.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-6 py-7 text-center">
                    <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">{t('panel.noActivity')}</p>
                  </div>
                ) : (
                  <div className="max-h-[240px] overflow-y-auto no-scrollbar divide-y divide-neutral-200 dark:divide-neutral-800">
                    {uploadJobs.map((job) => {
                      const isDownload = job.direction === 'download';
                      const percent =
                        job.totalBytes > 0
                          ? Math.min(100, Math.round((job.uploadedBytes / job.totalBytes) * 100))
                          : job.totalFiles > 0
                            ? Math.min(100, Math.round(((job.completedFiles + job.failedFiles) / job.totalFiles) * 100))
                            : job.status === 'uploading'
                              ? 50
                              : 100;

                      const showAllFailures = Boolean(expandedFailureJobs[job.id]);
                      const visibleFailures = showAllFailures ? job.failures : job.failures.slice(0, 4);

                      return (
                        <div key={job.id} className="p-3 space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex items-start gap-2">
                              <div className="mt-0.5 shrink-0">
                                {job.status === 'uploading' ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-900 dark:text-white" />
                                ) : job.status === 'completed' ? (
                                  isDownload ? (
                                    <ArrowDownToLine className="w-3.5 h-3.5 text-neutral-900 dark:text-white" />
                                  ) : (
                                    <CheckCircle2 className="w-3.5 h-3.5 text-neutral-900 dark:text-white" />
                                  )
                                ) : job.status === 'failed' || job.status === 'cancelled' ? (
                                  <XCircle className="w-3.5 h-3.5 text-neutral-700 dark:text-neutral-300" />
                                ) : (
                                  <AlertCircle className="w-3.5 h-3.5 text-neutral-700 dark:text-neutral-300" />
                                )}
                              </div>
                              <div className="min-w-0">
                                <p className="text-xs font-semibold truncate">{job.title}</p>
                                <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate flex items-center gap-1">
                                  <Folder className="w-3 h-3 shrink-0" />
                                  <span className="truncate">
                                    {isDownload ? t('panel.downloadedPrefix', { dest: job.destinationLabel }) : job.destinationLabel}
                                  </span>
                                </p>
                              </div>
                            </div>

                            <div className="shrink-0 flex items-center gap-1.5">
                              <span className="text-[11px] font-mono tabular-nums text-neutral-600 dark:text-neutral-400">
                                {job.status === 'uploading'
                                  ? `${percent}%`
                                  : job.status === 'completed'
                                    ? t('panel.done')
                                    : job.status === 'cancelled'
                                      ? t('panel.cancelled')
                                      : job.status === 'failed'
                                        ? t('panel.failed')
                                        : t('panel.nFailed', { count: job.failedFiles })}
                              </span>
                              {job.status === 'uploading' && (
                                <button
                                  type="button"
                                  onClick={() => onCancelJob(job.id)}
                                  aria-label={`${t('panel.cancel')} ${job.title}`}
                                  className="rounded px-1.5 py-0.5 text-[10px] border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                                >
                                  {t('panel.cancel')}
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
                            <motion.div
                              className={`h-full bg-neutral-900 dark:bg-white ${job.status === 'uploading' ? 'animate-pulse' : ''}`}
                              initial={false}
                              animate={{ width: `${percent}%` }}
                              transition={{ duration: 0.2, ease: 'easeOut' }}
                            />
                          </div>

                          <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
                            <span className="truncate flex items-center gap-1">
                              {job.status === 'uploading' ? (
                                <>
                                  {isDownload ? (
                                    <ArrowDownToLine className="w-3 h-3 shrink-0" />
                                  ) : (
                                    <ArrowUpFromLine className="w-3 h-3 shrink-0" />
                                  )}
                                  <span className="truncate">{job.currentFileName || t('panel.preparingFolders')}</span>
                                </>
                              ) : (
                                <span>
                                  {isDownload
                                    ? t('panel.savedToDevice')
                                    : t('panel.filesOf', { done: job.completedFiles, total: job.totalFiles })}
                                </span>
                              )}
                            </span>
                            <span className="shrink-0 font-mono">
                              {isDownload && job.totalBytes === 0
                                ? t('panel.stream')
                                : `${formatBytes(job.uploadedBytes)} / ${formatBytes(job.totalBytes)}`}
                              {job.status === 'uploading' && job.speedBytesPerSec > 0
                                ? ` · ${formatBytes(job.speedBytesPerSec)}/s`
                                : ''}
                            </span>
                          </div>

                          {job.failures.length > 0 && (
                            <div
                              data-testid="upload-failure-list"
                              className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-100/85 dark:bg-neutral-900/90 p-2 space-y-1"
                            >
                              <div className="flex items-center justify-between text-[11px] font-semibold">
                                <span>
                                  {t('panel.failuresCount', { count: job.failures.length })}
                                </span>
                                {job.failures.length > 4 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedFailureJobs((prev) => ({
                                        ...prev,
                                        [job.id]: !prev[job.id],
                                      }))
                                    }
                                    className="inline-flex items-center gap-0.5 text-[10px] font-medium text-neutral-600 dark:text-neutral-400 hover:underline"
                                  >
                                    {showAllFailures ? (
                                      <>
                                        <span>{t('panel.showLess')}</span>
                                        <ChevronUp className="w-3 h-3" />
                                      </>
                                    ) : (
                                      <>
                                        <span>{t('panel.showAll', { count: job.failures.length })}</span>
                                        <ChevronDown className="w-3 h-3" />
                                      </>
                                    )}
                                  </button>
                                )}
                              </div>
                              <ul className="space-y-1">
                                {visibleFailures.map((f, idx) => (
                                  <li key={`${f.path}-${idx}`} className="text-[11px] leading-snug">
                                    <span className="font-mono font-medium break-all">{f.path || f.name}</span>
                                    <span className="text-neutral-600 dark:text-neutral-400"> — {f.reason}</span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </section>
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
                  className="rounded-lg bg-neutral-900 dark:bg-white px-4 py-1.5 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-50"
                >
                  {powerBusy ? t('panel.rebooting') : t('panel.rebootConfirm')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Shutdown Confirmation Modal (Requires Non-Root Linux Host Account) */}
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
              className="w-full max-w-sm rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl"
            >
              <form onSubmit={handleShutdown} className="space-y-4">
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

                <div className="space-y-3">
                  <div>
                    <label htmlFor="shutdown-linux-user" className="block text-xs font-medium mb-1">
                      {t('panel.linuxUsername')}
                    </label>
                    <input
                      id="shutdown-linux-user"
                      data-testid="shutdown-linux-username"
                      type="text"
                      autoFocus
                      required
                      value={linuxUsername}
                      onChange={(e) => setLinuxUsername(e.target.value)}
                      placeholder={t('panel.linuxUsernamePlaceholder')}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                    />
                    <p className="text-[11px] text-neutral-500 mt-1">{t('panel.noRootHint')}</p>
                  </div>

                  <div>
                    <label htmlFor="shutdown-linux-pass" className="block text-xs font-medium mb-1">
                      {t('panel.linuxPassword')}
                    </label>
                    <input
                      id="shutdown-linux-pass"
                      data-testid="shutdown-linux-password"
                      type="password"
                      required
                      value={linuxPassword}
                      onChange={(e) => setLinuxPassword(e.target.value)}
                      placeholder={t('panel.linuxPasswordPlaceholder')}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                    />
                  </div>
                </div>

                {powerError && (
                  <div
                    role="alert"
                    data-testid="shutdown-error-alert"
                    className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-950 px-3 py-2 text-xs"
                  >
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
                    type="submit"
                    disabled={powerBusy}
                    data-testid="shutdown-submit-btn"
                    className="rounded-lg bg-neutral-900 dark:bg-white px-4 py-1.5 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-50"
                  >
                    {powerBusy ? t('panel.shuttingDown') : t('panel.shutdownConfirm')}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}
    </>
  );
});
SystemControlPanel.displayName = 'SystemControlPanel';
