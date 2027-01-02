import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Battery,
  BatteryCharging,
  CheckCircle2,
  Cpu,
  HardDrive,
  MemoryStick,
  Search,
  Users,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type {
  ActivityAccountRow,
  ActivityLog,
  AnalyticsRange,
  HardwareTelemetrySnapshot,
  SystemAnalyticsData,
} from '../../types/monolith';
import { apiRequest } from '../../utils/api';
import { formatBytes, formatRate, formatUptime } from '../../utils/format';
import { UserAvatar } from '../UserAvatar';

type ActivityTabId = 'hardware' | 'analytics' | 'session';
type SessionCategoryFilter = 'all' | 'auth' | 'file' | 'user';

interface LiveSamplePoint {
  epochMs: number;
  cpu: number;
  ram: number;
  rx: number;
  tx: number;
  watts: number;
  battery: number | null;
}

const MAX_LIVE_SAMPLES = 30;

// Smooth monotone cubic path: curved like a spline, but never overshoots the samples.
function buildSeriesPath(values: number[], width: number, height: number, maxVal: number): string {
  if (values.length === 0) return '';
  const safeMax = Math.max(1, maxVal);
  const padTop = 5;
  const padBottom = 4;
  const usableHeight = Math.max(8, height - padTop - padBottom);
  const round = (n: number) => Math.round(n * 10) / 10;
  const ys = values.map((v) => height - padBottom - Math.min(1, Math.max(0, v / safeMax)) * usableHeight);
  if (ys.length === 1) return `M0,${round(ys[0])} L${width},${round(ys[0])}`;

  const stepX = width / (ys.length - 1);
  const slopes = ys.slice(1).map((y, i) => (y - ys[i]) / stepX);
  const tangents = ys.map((_, i) => {
    if (i === 0) return slopes[0];
    if (i === ys.length - 1) return slopes[i - 1];
    const a = slopes[i - 1];
    const b = slopes[i];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });

  let path = `M0,${round(ys[0])}`;
  for (let i = 0; i < ys.length - 1; i += 1) {
    const x = i * stepX;
    const third = stepX / 3;
    path += ` C${round(x + third)},${round(ys[i] + tangents[i] * third)}`;
    path += ` ${round(x + stepX - third)},${round(ys[i + 1] - tangents[i + 1] * third)}`;
    path += ` ${round(x + stepX)},${round(ys[i + 1])}`;
  }
  return path;
}

function formatDurationShort(sec: number | null): string {
  if (sec === null || sec < 0) return '—';
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

interface MiniAreaChartProps {
  values: number[];
  secondaryValues?: number[];
  maxVal?: number;
  height?: number;
  ariaLabel: string;
}

const MiniAreaChart: React.FC<MiniAreaChartProps> = ({
  values,
  secondaryValues,
  maxVal,
  height = 76,
  ariaLabel,
}) => {
  const gradId = useId();
  const width = 320;
  const computedMax = useMemo(() => {
    if (maxVal && maxVal > 0) return maxVal;
    const all = secondaryValues ? [...values, ...secondaryValues] : values;
    return Math.max(10, ...all, 1);
  }, [maxVal, values, secondaryValues]);

  const linePath = buildSeriesPath(values, width, height, computedMax);
  const areaPath = linePath ? `${linePath} L${width},${height} L0,${height} Z` : '';
  const secondaryPath = secondaryValues ? buildSeriesPath(secondaryValues, width, height, computedMax) : '';

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="w-full block overflow-visible"
      style={{ height }}
      role="img"
      aria-label={ariaLabel}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style={{ stopColor: 'var(--color-accent)' }} stopOpacity="0.18" />
          <stop offset="100%" style={{ stopColor: 'var(--color-accent)' }} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75].map((ratio) => {
        const y = Math.round(height * ratio);
        return (
          <line
            key={ratio}
            x1={0}
            y1={y}
            x2={width}
            y2={y}
            stroke="currentColor"
            strokeOpacity={0.08}
            strokeDasharray="2 3"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        );
      })}
      {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
      {linePath && (
        <path
          d={linePath}
          fill="none"
          style={{ stroke: 'var(--color-accent)' }}
          strokeWidth={1.75}
          vectorEffect="non-scaling-stroke"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
      {secondaryPath && (
        <path
          d={secondaryPath}
          fill="none"
          style={{ stroke: 'var(--color-accent)' }}
          strokeOpacity={0.6}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          strokeDasharray="4 3"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
};

interface BatteryBarChartProps {
  values: Array<number | null>;
  slots: number;
  height?: number;
  ariaLabel: string;
}

// Battery graph in the style of macOS Sierra: thin, evenly spaced, round-topped bars.
const BatteryBarChart: React.FC<BatteryBarChartProps> = ({ values, slots, height = 76, ariaLabel }) => {
  // Long histories are averaged into `slots` bars; short ones fill from the right.
  const bars: Array<number | null> =
    values.length > slots
      ? Array.from({ length: slots }, (_, i) => {
          const chunk = values
            .slice(Math.floor((i * values.length) / slots), Math.floor(((i + 1) * values.length) / slots))
            .filter((v): v is number => v !== null);
          return chunk.length > 0 ? chunk.reduce((a, b) => a + b, 0) / chunk.length : null;
        })
      : [...Array<null>(slots - values.length).fill(null), ...values];

  return (
    <div role="img" aria-label={ariaLabel} dir="ltr" className="flex gap-2 py-2">
      <div className="relative flex-1 min-w-0" style={{ height }}>
        {[0, 50, 100].map((level) => (
          <div
            key={level}
            className="absolute inset-x-0 border-t border-neutral-200 dark:border-neutral-800"
            style={{ bottom: `${level}%` }}
          />
        ))}
        <div className="absolute inset-0 flex">
          {bars.map((value, i) => (
            <div key={i} className="flex h-full flex-1 items-end justify-center">
              {value !== null && (
                <div
                  data-testid="battery-bar"
                  className="w-3/5 max-w-1.5 rounded-t-full"
                  style={{
                    height: `${Math.min(100, Math.max(0, value))}%`,
                    backgroundColor: 'var(--color-accent)',
                  }}
                />
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="relative w-8 shrink-0 text-[10px] tabular-nums text-neutral-400" style={{ height }}>
        {[0, 50, 100].map((level) => (
          <span key={level} className="absolute left-0 translate-y-1/2 leading-none" style={{ bottom: `${level}%` }}>
            {level}%
          </span>
        ))}
      </div>
    </div>
  );
};

interface AvatarWithActiveDotProps {
  displayName?: string;
  username: string;
  avatarUrl?: string | null;
  isOnline?: boolean;
}

const AvatarWithActiveDot: React.FC<AvatarWithActiveDotProps> = ({
  displayName,
  username,
  avatarUrl,
  isOnline,
}) => (
  <span className="relative inline-flex shrink-0">
    <UserAvatar displayName={displayName} username={username} avatarUrl={avatarUrl} size="sm" />
    {isOnline && (
      <span
        data-testid={`session-active-dot-${username}`}
        title="Active"
        className="absolute -bottom-0.5 -left-0.5 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-accent dark:ring-neutral-950"
      />
    )}
  </span>
);

export const ActivityApp: React.FC = () => {
  const { t, language, formatRelativeTime } = useI18n();

  const [activeTab, setActiveTab] = useState<ActivityTabId>('hardware');

  // Tab 1: System Hardware state
  const [hardware, setHardware] = useState<HardwareTelemetrySnapshot | null>(null);
  const [liveHistory, setLiveHistory] = useState<LiveSamplePoint[]>([]);

  // Tab 2: System Analytics state
  const [analyticsRange, setAnalyticsRange] = useState<AnalyticsRange>('24h');
  const [analytics, setAnalytics] = useState<SystemAnalyticsData | null>(null);

  // Tab 3: Active Session state
  const [accounts, setAccounts] = useState<ActivityAccountRow[]>([]);
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [sessionCategory, setSessionCategory] = useState<SessionCategoryFilter>('all');
  const [sessionSearch, setSessionSearch] = useState('');

  const loadHardware = useCallback(async () => {
    try {
      const snap = await apiRequest<HardwareTelemetrySnapshot>('/api/activity/hardware');
      setHardware(snap);
      setLiveHistory((prev) => [
        ...prev.slice(-(MAX_LIVE_SAMPLES - 1)),
        {
          epochMs: snap.epochMs,
          cpu: snap.cpu.usagePercent,
          ram: snap.memory.usagePercent,
          rx: snap.network.rxBytesPerSec,
          tx: snap.network.txBytesPerSec,
          watts: snap.power.watts,
          battery: snap.battery.present ? snap.battery.percent : null,
        },
      ]);
    } catch {
      // keep previous snapshot on transient error
    }
  }, []);

  const loadAnalytics = useCallback(async () => {
    const res = await apiRequest<SystemAnalyticsData>(
      `/api/activity/analytics?range=${encodeURIComponent(analyticsRange)}`
    );
    setAnalytics(res);
  }, [analyticsRange]);

  const loadSessions = useCallback(async () => {
    const qs = new URLSearchParams({
      category: sessionCategory,
      ...(sessionSearch.trim() ? { search: sessionSearch.trim() } : {}),
    });
    const res = await apiRequest<{ logs: ActivityLog[]; accounts: ActivityAccountRow[] }>(
      `/api/activity/list?${qs.toString()}`
    );
    setLogs(res.logs || []);
    setAccounts(res.accounts || []);
  }, [sessionCategory, sessionSearch]);

  // Live hardware polling while System Hardware tab is active
  useEffect(() => {
    if (activeTab !== 'hardware') return;
    void loadHardware();
    const timer = window.setInterval(() => {
      void loadHardware();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [activeTab, loadHardware]);

  // Load Analytics when System Analytics tab or range changes
  useEffect(() => {
    if (activeTab !== 'analytics') return;
    void loadAnalytics();
  }, [activeTab, loadAnalytics]);

  // Load Active Sessions + Integrated Logs when Active Session tab, search, or category changes
  useEffect(() => {
    if (activeTab !== 'session') return;
    const handle = window.setTimeout(() => {
      void loadSessions();
    }, 120);
    return () => window.clearTimeout(handle);
  }, [activeTab, loadSessions]);

  const formatTimestamp = (iso: string | null | undefined) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString(language, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  };

  const tabs: Array<{ id: ActivityTabId; label: string }> = [
    { id: 'hardware', label: t('activity.tabHardware') },
    { id: 'analytics', label: t('activity.tabAnalytics') },
    { id: 'session', label: t('activity.tabSession') },
  ];

  const liveRxSeries = liveHistory.map((p) => p.rx);
  const liveTxSeries = liveHistory.map((p) => p.tx);
  const liveWattSeries = liveHistory.map((p) => p.watts);
  const liveBatterySeries = liveHistory.map((p) => p.battery);

  return (
    <div className="flex h-full w-full flex-col bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
      {/* Top Tab Bar: System Hardware | System Analytics | Active Session */}
      <div className="flex items-center justify-between gap-2 border-b border-neutral-200 dark:border-neutral-800 px-3 sm:px-5 py-2.5 sm:py-3">
        <div
          role="tablist"
          aria-label={t('app.activity')}
          className="flex items-center gap-0.5 sm:gap-1 p-1 rounded-xl bg-neutral-100 dark:bg-neutral-900 overflow-x-auto min-w-0"
        >
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              data-testid={`activity-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`rounded-lg px-2 sm:px-3 py-1.5 text-[11px] sm:text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                activeTab === tab.id
                  ? 'bg-white dark:bg-neutral-800 text-neutral-950 dark:text-white shadow-sm'
                  : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Content Area */}
      <div className="flex-1 min-h-0 overflow-y-auto monolith-scrollbar p-5">
        {/* TAB 1: SYSTEM HARDWARE */}
        {activeTab === 'hardware' && (
          <div data-testid="system-hardware-view" className="space-y-4">
            {!hardware ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="h-44 rounded-2xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
                ))}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* CPU Card */}
                  <section
                    data-testid="hw-cpu-card"
                    className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-neutral-900/50 p-4 space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                          <Cpu className="w-3.5 h-3.5" />
                          <span>{t('activity.cpuUsage')}</span>
                        </div>
                        <p className="text-2xl font-semibold tracking-tight tabular-nums mt-1">
                          {hardware.cpu.usagePercent.toFixed(1)}%
                        </p>
                      </div>
                      <div className="text-right text-[11px] text-neutral-500 dark:text-neutral-400 font-mono tabular-nums">
                        <p>{hardware.cpu.cores} {t('settings.cores')}</p>
                        {hardware.cpu.tempC !== null && <p>{hardware.cpu.tempC.toFixed(1)} °C</p>}
                      </div>
                    </div>

                    <div className="h-1.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
                      <div
                        className="monolith-accent h-full transition-all duration-300"
                        style={{ width: `${Math.min(100, hardware.cpu.usagePercent)}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                      <span className="truncate">{hardware.cpu.model}</span>
                      <span className="font-mono tabular-nums shrink-0">
                        {t('activity.loadAvg')}: {hardware.cpu.loadAvg.join(' · ')}
                      </span>
                    </div>
                  </section>

                  {/* RAM Card */}
                  <section
                    data-testid="hw-ram-card"
                    className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-neutral-900/50 p-4 space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                          <MemoryStick className="w-3.5 h-3.5" />
                          <span>{t('activity.ramUsage')}</span>
                        </div>
                        <p className="text-2xl font-semibold tracking-tight tabular-nums mt-1">
                          {hardware.memory.usagePercent.toFixed(1)}%
                        </p>
                      </div>
                      <div className="text-right text-[11px] text-neutral-500 dark:text-neutral-400 font-mono tabular-nums">
                        <p>{formatBytes(hardware.memory.usedBytes)}</p>
                        <p>/ {formatBytes(hardware.memory.totalBytes)}</p>
                      </div>
                    </div>

                    <div className="h-1.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
                      <div
                        className="monolith-accent h-full transition-all duration-300"
                        style={{ width: `${Math.min(100, hardware.memory.usagePercent)}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
                      <span>{t('activity.availableMem')}: {formatBytes(hardware.memory.availableBytes)}</span>
                      <span>{t('activity.uptime')}: {formatUptime(hardware.uptimeSeconds)}</span>
                    </div>
                  </section>

                  {/* Network Card */}
                  <section
                    data-testid="hw-network-card"
                    className={`rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-neutral-900/50 p-4 space-y-3 ${
                      !hardware.battery.present ? 'md:col-span-2' : ''
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                          {hardware.network.connected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
                          <span>{t('activity.networkUsage')}</span>
                        </div>
                        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 mt-1 font-mono tabular-nums">
                          <span className="text-lg font-semibold">↓ {formatRate(hardware.network.rxBytesPerSec)}</span>
                          <span className="text-lg font-semibold text-neutral-500 dark:text-neutral-400">
                            ↑ {formatRate(hardware.network.txBytesPerSec)}
                          </span>
                        </div>
                      </div>
                      <div className="text-right text-[11px] font-mono tabular-nums text-neutral-500 dark:text-neutral-400">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-neutral-300 dark:border-neutral-700 px-2 py-0.5 text-[10px] font-sans font-medium">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              hardware.network.connected ? 'bg-accent' : 'bg-red-500'
                            }`}
                          />
                          {hardware.network.connected ? t('activity.connected') : t('panel.offline')}
                        </span>
                        <p className="mt-1">{hardware.network.interfaceName} · {hardware.network.ipv4}</p>
                      </div>
                    </div>

                    <MiniAreaChart
                      values={liveRxSeries}
                      secondaryValues={liveTxSeries}
                      maxVal={Math.max(1024, ...liveRxSeries, ...liveTxSeries)}
                      height={72}
                      ariaLabel={t('activity.networkUsage')}
                    />

                    <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500 dark:text-neutral-400 font-mono tabular-nums">
                      <span>{t('activity.totalDown')}: {formatBytes(hardware.network.totalRxBytes)}</span>
                      <span>{t('activity.totalUp')}: {formatBytes(hardware.network.totalTxBytes)}</span>
                    </div>
                  </section>

                  {/* Conditional Battery Card — ONLY rendered when hardware has a battery */}
                  {hardware.battery.present && (
                    <section
                      data-testid="hw-battery-card"
                      className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-neutral-900/50 p-4 space-y-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                            {hardware.battery.status.toLowerCase() === 'charging' ? (
                              <BatteryCharging className="w-3.5 h-3.5" />
                            ) : (
                              <Battery className="w-3.5 h-3.5" />
                            )}
                            <span>{t('activity.batteryUsage')}</span>
                          </div>
                          <p className="text-2xl font-semibold tracking-tight tabular-nums mt-1">
                            {hardware.battery.percent !== null ? `${hardware.battery.percent}%` : '—'}
                          </p>
                        </div>
                        <div className="text-right text-[11px] text-neutral-500 dark:text-neutral-400">
                          <p className="font-medium">{hardware.battery.status}</p>
                          {hardware.battery.powerWatts !== null && (
                            <p className="font-mono tabular-nums">{hardware.battery.powerWatts.toFixed(1)} W</p>
                          )}
                        </div>
                      </div>

                      <div className="h-1.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
                        <div
                          className="monolith-accent h-full transition-all duration-300"
                          style={{ width: `${Math.min(100, hardware.battery.percent || 0)}%` }}
                        />
                      </div>

                      <BatteryBarChart
                        values={liveBatterySeries}
                        slots={MAX_LIVE_SAMPLES}
                        height={72}
                        ariaLabel={t('activity.batteryUsage')}
                      />

                      <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500 dark:text-neutral-400">
                        <span>{hardware.battery.name || 'Battery'}</span>
                        {hardware.battery.health && <span>{hardware.battery.health}</span>}
                      </div>
                    </section>
                  )}
                </div>

                {/* Live Electrical Power Draw Card (below resource monitors) */}
                <section
                  data-testid="hw-power-card"
                  className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/60 p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                        <Zap className="w-3.5 h-3.5" />
                        <span>{t('activity.livePower')}</span>
                      </div>
                      <div className="flex items-baseline gap-2.5 mt-1">
                        <p className="text-2xl font-semibold tracking-tight tabular-nums font-mono">
                          {hardware.power.watts.toFixed(1)} W
                        </p>
                        <span className="rounded-md border border-neutral-300 dark:border-neutral-700 px-2 py-0.5 text-[10px] font-medium text-neutral-600 dark:text-neutral-400">
                          {hardware.power.source === 'estimated'
                            ? t('activity.powerEstimated')
                            : t('activity.powerSensor')}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-neutral-500 dark:text-neutral-400">
                      <span>
                        {t('activity.avg')}:{' '}
                        {liveWattSeries.length > 0
                          ? (liveWattSeries.reduce((a, b) => a + b, 0) / liveWattSeries.length).toFixed(1)
                          : hardware.power.watts.toFixed(1)}{' '}
                        W
                      </span>
                      <span>
                        {t('activity.peak')}:{' '}
                        {liveWattSeries.length > 0
                          ? Math.max(...liveWattSeries).toFixed(1)
                          : hardware.power.watts.toFixed(1)}{' '}
                        W
                      </span>
                    </div>
                  </div>

                  <MiniAreaChart
                    values={liveWattSeries}
                    maxVal={Math.max(100, ...liveWattSeries)}
                    height={68}
                    ariaLabel={t('activity.livePower')}
                  />
                </section>
              </>
            )}
          </div>
        )}

        {/* TAB 2: SYSTEM ANALYTICS */}
        {activeTab === 'analytics' && (
          <div data-testid="system-analytics-view" className="space-y-5">
            {/* Range Selector + Monitoring Start Date */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-neutral-500 dark:text-neutral-400">
                {analytics?.summary.monitoringSince
                  ? t('activity.monitoringSince', {
                      date: formatTimestamp(analytics.summary.monitoringSince),
                    })
                  : t('activity.loadingAnalytics')}
              </div>

              <div className="flex items-center gap-1 p-1 rounded-xl bg-neutral-100 dark:bg-neutral-900">
                {(['1h', '24h', '7d', '30d', 'all'] as AnalyticsRange[]).map((rng) => (
                  <button
                    key={rng}
                    type="button"
                    data-testid={`analytics-range-${rng}`}
                    onClick={() => setAnalyticsRange(rng)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                      analyticsRange === rng
                        ? 'bg-white dark:bg-neutral-800 text-neutral-950 dark:text-white shadow-sm'
                        : 'text-neutral-600 dark:text-neutral-400'
                    }`}
                  >
                    {rng === 'all' ? t('activity.rangeAll') : rng.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            {!analytics ? (
              <div className="space-y-3">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="h-32 rounded-2xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
                ))}
              </div>
            ) : (
              <>
                {/* Plain-Language Overview Card */}
                <section
                  data-testid="analytics-plain-summary"
                  className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-neutral-900/60 p-4 space-y-3"
                >
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    <Activity className="w-4 h-4" />
                    <span>{t('activity.analyticsOverviewTitle')}</span>
                  </div>
                  <p className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-300">
                    {t('activity.analyticsOverviewDesc', {
                      cpuAvg: analytics.summary.avgCpuPercent.toFixed(1),
                      ramAvg: analytics.summary.avgRamPercent.toFixed(1),
                      powerAvg: analytics.summary.avgPowerWatts.toFixed(1),
                      netCount: analytics.summary.networkIncidentsCount,
                      outageCount:
                        analytics.summary.powerOutageCount + analytics.summary.batteryOutageCount,
                    })}
                  </p>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
                    <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-3">
                      <p className="text-[11px] text-neutral-500">{t('activity.cpuUsage')}</p>
                      <p className="text-sm font-semibold tabular-nums mt-0.5">
                        {analytics.summary.avgCpuPercent.toFixed(1)}%{' '}
                        <span className="text-[11px] font-normal text-neutral-500">
                          ({t('activity.peak')} {analytics.summary.peakCpuPercent.toFixed(1)}%)
                        </span>
                      </p>
                    </div>
                    <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-3">
                      <p className="text-[11px] text-neutral-500">{t('activity.ramUsage')}</p>
                      <p className="text-sm font-semibold tabular-nums mt-0.5">
                        {analytics.summary.avgRamPercent.toFixed(1)}%{' '}
                        <span className="text-[11px] font-normal text-neutral-500">
                          ({t('activity.peak')} {analytics.summary.peakRamPercent.toFixed(1)}%)
                        </span>
                      </p>
                    </div>
                    <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-3">
                      <p className="text-[11px] text-neutral-500">{t('activity.powerConsumption')}</p>
                      <p className="text-sm font-semibold tabular-nums font-mono mt-0.5">
                        {analytics.summary.avgPowerWatts.toFixed(1)} W{' '}
                        <span className="text-[11px] font-normal text-neutral-500">
                          · {analytics.summary.totalEstimatedKwh.toFixed(3)} kWh
                        </span>
                      </p>
                    </div>
                    <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-3">
                      <p className="text-[11px] text-neutral-500">{t('activity.incidentsRecorded')}</p>
                      <p className="text-sm font-semibold tabular-nums mt-0.5">
                        {analytics.summary.networkIncidentsCount} {t('activity.netTag')} ·{' '}
                        {analytics.summary.powerOutageCount + analytics.summary.batteryOutageCount}{' '}
                        {t('activity.powerTag')}
                      </p>
                    </div>
                  </div>
                </section>

                {/* Resource History Charts */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <section className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold flex items-center gap-1.5">
                        <Cpu className="w-3.5 h-3.5 text-neutral-500" />
                        {t('activity.cpuHistory')}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] text-neutral-500">
                        {t('activity.avg')} {analytics.summary.avgCpuPercent.toFixed(1)}% · {t('activity.peak')}{' '}
                        {analytics.summary.peakCpuPercent.toFixed(1)}%
                      </span>
                    </div>
                    <MiniAreaChart
                      values={analytics.series.map((s) => s.cpuPercent)}
                      maxVal={100}
                      height={84}
                      ariaLabel={t('activity.cpuHistory')}
                    />
                  </section>

                  <section className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold flex items-center gap-1.5">
                        <MemoryStick className="w-3.5 h-3.5 text-neutral-500" />
                        {t('activity.ramHistory')}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] text-neutral-500">
                        {t('activity.avg')} {analytics.summary.avgRamPercent.toFixed(1)}% · {t('activity.peak')}{' '}
                        {analytics.summary.peakRamPercent.toFixed(1)}%
                      </span>
                    </div>
                    <MiniAreaChart
                      values={analytics.series.map((s) => s.ramPercent)}
                      maxVal={100}
                      height={84}
                      ariaLabel={t('activity.ramHistory')}
                    />
                  </section>

                  <section className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold flex items-center gap-1.5">
                        <Wifi className="w-3.5 h-3.5 text-neutral-500" />
                        {t('activity.networkHistory')}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] text-neutral-500">
                        ↓ {formatRate(analytics.summary.avgNetRxBps)} · ↑{' '}
                        {formatRate(analytics.summary.avgNetTxBps)}
                      </span>
                    </div>
                    <MiniAreaChart
                      values={analytics.series.map((s) => s.netRxBps)}
                      secondaryValues={analytics.series.map((s) => s.netTxBps)}
                      maxVal={Math.max(
                        1024,
                        ...analytics.series.map((s) => Math.max(s.netRxBps, s.netTxBps))
                      )}
                      height={84}
                      ariaLabel={t('activity.networkHistory')}
                    />
                  </section>

                  <section className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold flex items-center gap-1.5">
                        <Zap className="w-3.5 h-3.5 text-neutral-500" />
                        {t('activity.powerHistory')}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] text-neutral-500">
                        {t('activity.avg')} {analytics.summary.avgPowerWatts.toFixed(1)} W · {t('activity.peak')}{' '}
                        {analytics.summary.peakPowerWatts.toFixed(1)} W
                      </span>
                    </div>
                    <MiniAreaChart
                      values={analytics.series.map((s) => s.powerWatts)}
                      maxVal={Math.max(100, ...analytics.series.map((s) => s.powerWatts))}
                      height={84}
                      ariaLabel={t('activity.powerHistory')}
                    />
                  </section>

                  {analytics.summary.hasBatteryHistory && (
                    <section
                      data-testid="analytics-battery-chart"
                      className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5 md:col-span-2"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold flex items-center gap-1.5">
                          <Battery className="w-3.5 h-3.5 text-neutral-500" />
                          {t('activity.batteryHistory')}
                        </span>
                        <span className="font-mono tabular-nums text-[11px] text-neutral-500">
                          {analytics.summary.latestBatteryPercent !== null
                            ? `${analytics.summary.latestBatteryPercent}%`
                            : '—'}
                        </span>
                      </div>
                      <BatteryBarChart
                        values={analytics.series.map((s) => s.batteryPercent ?? null)}
                        slots={48}
                        height={84}
                        ariaLabel={t('activity.batteryHistory')}
                      />
                    </section>
                  )}
                </div>

                {/* Network & Power Incident Journal */}
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-neutral-500">{t('activity.incidentLogTitle')}</h3>
                    <span className="text-[11px] text-neutral-400">
                      {t('activity.samplesCount', { count: analytics.summary.totalSamples })}
                    </span>
                  </div>

                  <div
                    data-testid="analytics-incidents-list"
                    className="rounded-2xl border border-neutral-200 dark:border-neutral-800 overflow-hidden"
                  >
                    {analytics.events.length === 0 ? (
                      <div className="p-6 flex items-center justify-center gap-2 text-xs text-neutral-500">
                        <CheckCircle2 className="w-4 h-4 text-accent shrink-0" />
                        <span>{t('activity.noIncidents')}</span>
                      </div>
                    ) : (
                      <div className="divide-y divide-neutral-200 dark:divide-neutral-800">
                        {analytics.events.map((ev) => {
                          const eventLabel =
                            ev.eventType === 'network_down'
                              ? t('activity.eventNetworkDown')
                              : ev.eventType === 'battery_depleted'
                                ? t('activity.eventBatteryDepleted')
                                : t('activity.eventPowerLoss');
                          return (
                            <div
                              key={ev.id}
                              data-testid={`incident-row-${ev.eventType}`}
                              className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-4 text-xs"
                            >
                              <div className="flex items-start gap-3 min-w-0">
                                <div className="mt-0.5 shrink-0">
                                  {ev.eventType === 'network_down' ? (
                                    <WifiOff className="w-4 h-4 text-neutral-600 dark:text-neutral-300" />
                                  ) : ev.eventType === 'battery_depleted' ? (
                                    <Battery className="w-4 h-4 text-neutral-600 dark:text-neutral-300" />
                                  ) : (
                                    <AlertTriangle className="w-4 h-4 text-neutral-600 dark:text-neutral-300" />
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-semibold">{eventLabel}</span>
                                    <span
                                      className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                                        ev.status === 'open'
                                          ? 'monolith-accent'
                                          : 'border border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300'
                                      }`}
                                    >
                                      {ev.status === 'open' ? t('activity.statusOngoing') : t('activity.statusRecovered')}
                                    </span>
                                  </div>
                                  <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mt-0.5">
                                    {ev.details}
                                  </p>
                                </div>
                              </div>

                              <div className="text-left sm:text-right text-[11px] font-mono tabular-nums text-neutral-500 dark:text-neutral-400 shrink-0">
                                <p>
                                  {formatTimestamp(ev.startedAt)} →{' '}
                                  {ev.endedAt ? formatTimestamp(ev.endedAt) : t('activity.statusOngoing')}
                                </p>
                                {ev.durationSec !== null && (
                                  <p className="mt-0.5">
                                    {t('activity.duration')}: {formatDurationShort(ev.durationSec)}
                                  </p>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </section>
              </>
            )}
          </div>
        )}

        {/* TAB 3: ACTIVE SESSION (Unified Table + Search + Integrated Auth/Files/Users Parameters) */}
        {activeTab === 'session' && (
          <div data-testid="active-session-view" className="space-y-5">
            {/* Search & Integrated Parameter Filters */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="relative flex-1 min-w-[220px] max-w-sm">
                <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  data-testid="session-search-input"
                  value={sessionSearch}
                  onChange={(e) => setSessionSearch(e.target.value)}
                  placeholder={t('activity.searchAccountsPlaceholder')}
                  aria-label={t('activity.searchAccountsPlaceholder')}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 pl-9 pr-3 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-accent dark:focus:ring-accent"
                />
              </div>

              <div className="flex items-center gap-1 p-1 rounded-xl bg-neutral-100 dark:bg-neutral-900">
                {(
                  [
                    { id: 'all', label: t('activity.all') },
                    { id: 'auth', label: t('activity.auth') },
                    { id: 'file', label: t('activity.files') },
                    { id: 'user', label: t('activity.users') },
                  ] as Array<{ id: SessionCategoryFilter; label: string }>
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    data-testid={`session-filter-${chip.id}`}
                    onClick={() => setSessionCategory(chip.id)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                      sessionCategory === chip.id
                        ? 'bg-white dark:bg-neutral-800 text-neutral-950 dark:text-white shadow-sm'
                        : 'text-neutral-600 dark:text-neutral-400'
                    }`}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Active Accounts & Session Table */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-neutral-500 flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5" />
                  <span>
                    {t('activity.activeSessions', {
                      count: accounts.filter((a) => a.isOnline).length,
                    })}
                  </span>
                </h3>
              </div>

              <div
                data-testid="active-sessions-table"
                className="border border-neutral-200 dark:border-neutral-800 rounded-2xl overflow-x-auto"
              >
                {accounts.length === 0 ? (
                  <div className="p-6 text-center text-xs text-neutral-500">{t('activity.noMatchingAccounts')}</div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50 text-neutral-500">
                        <th className="py-2.5 px-4 font-medium">{t('activity.colAccount')}</th>
                        <th className="py-2.5 px-3 font-medium hidden sm:table-cell">{t('activity.colRole')}</th>
                        <th className="py-2.5 px-3 font-medium">{t('activity.colStatus')}</th>
                        <th className="py-2.5 px-3 font-medium hidden md:table-cell">{t('activity.colIp')}</th>
                        <th className="py-2.5 px-4 text-right font-medium">{t('activity.colLastActive')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100 dark:divide-neutral-900">
                      {accounts.map((acc) => (
                        <tr
                          key={acc.userId}
                          data-testid={`session-account-row-${acc.username}`}
                          className="hover:bg-neutral-50 dark:hover:bg-neutral-900/40"
                        >
                          <td className="py-2.5 px-4">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <AvatarWithActiveDot
                                displayName={acc.displayName}
                                username={acc.username}
                                avatarUrl={acc.avatarUrl}
                                isOnline={acc.isOnline}
                              />
                              <div className="min-w-0">
                                <p className="font-semibold truncate">{acc.displayName}</p>
                                <p className="text-[11px] text-neutral-500 truncate">@{acc.username}</p>
                              </div>
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-neutral-600 dark:text-neutral-400 hidden sm:table-cell">
                            {acc.role === 'master_admin' ? t('users.roleAdmin') : t('users.roleStandard')}
                          </td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                                acc.isOnline
                                  ? 'bg-accent/15 text-accent dark:text-accent'
                                  : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-500 dark:text-neutral-400'
                              }`}
                            >
                              {acc.isOnline ? t('activity.statusOnline') : t('activity.statusOffline')}
                              {acc.activeSessionCount > 1 ? ` (${acc.activeSessionCount})` : ''}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[11px] text-neutral-500 hidden md:table-cell">
                            {acc.ipAddress || '—'}
                          </td>
                          <td className="py-2.5 px-4 text-right tabular-nums text-neutral-500 whitespace-nowrap">
                            {acc.lastSeenAt
                              ? formatRelativeTime(acc.lastSeenAt)
                              : acc.lastLoginAt
                                ? formatRelativeTime(acc.lastLoginAt)
                                : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>

            {/* Integrated Audit & Login Activity Table */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-neutral-500 flex items-center gap-1.5">
                  <HardDrive className="w-3.5 h-3.5" />
                  <span>{t('activity.recentActivity')}</span>
                </h3>
              </div>

              <div
                data-testid="integrated-activity-table"
                className="border border-neutral-200 dark:border-neutral-800 rounded-2xl overflow-x-auto"
              >
                {logs.length === 0 ? (
                  <div className="p-8 text-center text-xs text-neutral-500">{t('activity.empty')}</div>
                ) : (
                  <table className="w-full text-left border-collapse text-[11px] sm:text-xs">
                    <thead>
                      <tr className="border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50 text-neutral-500">
                        <th className="py-2.5 px-2.5 sm:px-4 font-medium">{t('activity.colUser')}</th>
                        <th className="py-2.5 px-1.5 sm:px-3 font-medium">{t('activity.colAction')}</th>
                        <th className="py-2.5 px-1.5 sm:px-3 font-medium hidden sm:table-cell">{t('activity.colTarget')}</th>
                        <th className="py-2.5 px-3 font-medium hidden md:table-cell">{t('activity.colDetails')}</th>
                        <th className="py-2.5 px-3 font-medium hidden lg:table-cell">{t('activity.colIp')}</th>
                        <th className="py-2.5 px-2.5 sm:px-4 text-right font-medium">{t('activity.colTime')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100 dark:divide-neutral-900">
                      {logs.map((log) => (
                        <tr key={log.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/40">
                          <td className="py-2.5 px-2.5 sm:px-4">
                            <div className="inline-flex items-center gap-2 min-w-0">
                              <AvatarWithActiveDot
                                displayName={log.displayName || log.username}
                                username={log.username}
                                avatarUrl={log.avatarUrl}
                                isOnline={log.isOnline}
                              />
                              <div className="min-w-0">
                                <p className="font-medium truncate max-w-[74px] sm:max-w-[130px]">
                                  {log.displayName || log.username}
                                </p>
                                <p className="text-[10px] text-neutral-500 truncate max-w-[74px] sm:max-w-[130px]">@{log.username}</p>
                              </div>
                            </div>
                          </td>
                          <td className="py-2.5 px-1.5 sm:px-3 font-mono text-[10px] sm:text-[11px] font-medium whitespace-nowrap">
                            {log.action}
                          </td>
                          <td className="py-2.5 px-1.5 sm:px-3 font-medium truncate max-w-[68px] sm:max-w-[160px] hidden sm:table-cell">{log.target}</td>
                          <td className="py-2.5 px-3 text-neutral-500 truncate max-w-[220px] hidden md:table-cell">
                            {log.details}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[11px] text-neutral-500 hidden lg:table-cell">
                            {log.ip_address || '—'}
                          </td>
                          <td className="py-2.5 px-2.5 sm:px-4 text-right tabular-nums text-neutral-500 whitespace-nowrap">
                            {formatRelativeTime(log.created_at)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
};
