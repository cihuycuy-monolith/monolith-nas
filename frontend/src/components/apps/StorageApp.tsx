import React, { useEffect, useState } from 'react';
import { HardDrive, RefreshCw } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { StorageFormatTarget, StorageOverview } from '../../types/monolith';
import { apiRequest } from '../../utils/api';
import { formatBytes } from '../../utils/format';
import { UserAvatar } from '../UserAvatar';
import { StorageManagerSection } from './StorageManagerSection';

interface StorageAppProps {
  isAdmin?: boolean;
  initialOverview?: StorageOverview | null;
  formatTarget?: StorageFormatTarget | null;
  onOpenDiskInFileManager?: (diskId: string) => void;
  onStorageMutated?: () => void;
}

export const StorageApp: React.FC<StorageAppProps> = ({
  isAdmin = true,
  initialOverview = null,
  formatTarget = null,
  onOpenDiskInFileManager,
  onStorageMutated,
}) => {
  const { t } = useI18n();
  const [data, setData] = useState<StorageOverview | null>(initialOverview);
  const [loading, setLoading] = useState(!initialOverview);

  const load = () => {
    setLoading(true);
    apiRequest<StorageOverview>('/api/storage/overview')
      .then(setData)
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  const currentUsed = data?.currentUser.usedBytes ?? 0;
  const currentQuota = data?.currentUser.quotaBytes ?? 0;
  const hasQuota = currentQuota > 0;
  const quotaPct = hasQuota ? Math.min(100, Math.round((currentUsed / currentQuota) * 1000) / 10) : 0;
  const remainingQuota = hasQuota ? Math.max(0, currentQuota - currentUsed) : 0;

  return (
    <div data-testid="settings-storage-panel" className="space-y-6 max-w-3xl">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-base font-semibold">{t('storage.title')}</h2>
        <button
          type="button"
          onClick={load}
          aria-label="Refresh storage metrics"
          className="flex h-8 w-8 items-center justify-center rounded-lg border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {!data ? (
        <div className="h-36 rounded-2xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
      ) : !isAdmin ? (
        <section
          data-testid="standard-user-storage-card"
          className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-5 space-y-4"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-neutral-900 dark:bg-white text-white dark:text-neutral-950">
                <HardDrive className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-semibold">{t('storage.allocatedStorage')}</h3>
                <p className="text-xs text-neutral-500">
                  {hasQuota ? t('storage.allocatedDesc', { size: formatBytes(currentQuota) }) : t('storage.unlimitedAlloc')}
                </p>
              </div>
            </div>
            {hasQuota && (
              <span className="text-lg font-semibold font-mono tabular-nums">{quotaPct}%</span>
            )}
          </div>

          {hasQuota && (
            <div className="h-2.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
              <div
                className="h-full bg-neutral-900 dark:bg-white transition-all"
                style={{ width: `${Math.min(100, quotaPct)}%` }}
              />
            </div>
          )}

          <div className="grid grid-cols-3 gap-4 pt-3 border-t border-neutral-100 dark:border-neutral-900 text-xs">
            <div>
              <p className="text-neutral-500">{t('storage.allocated')}</p>
              <p className="mt-0.5 text-sm font-semibold font-mono tabular-nums">
                {hasQuota ? formatBytes(currentQuota) : t('storage.unlimited')}
              </p>
            </div>
            <div>
              <p className="text-neutral-500">{t('storage.usedSpace')}</p>
              <p className="mt-0.5 text-sm font-semibold font-mono tabular-nums">{formatBytes(currentUsed)}</p>
            </div>
            <div>
              <p className="text-neutral-500">{t('storage.available')}</p>
              <p className="mt-0.5 text-sm font-semibold font-mono tabular-nums">
                {hasQuota ? formatBytes(remainingQuota) : t('storage.unlimited')}
              </p>
            </div>
          </div>
        </section>
      ) : (
        <>
          {/* Volume Capacity */}
          <section className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-5">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-neutral-900 dark:bg-white text-white dark:text-neutral-950">
                  <HardDrive className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold">{t('storage.primaryVolume')}</h3>
                  <p className="text-xs font-mono text-neutral-500">{data.storageRoot}</p>
                </div>
              </div>
              <span className="text-lg font-semibold font-mono tabular-nums">{data.usagePercent}%</span>
            </div>

            <div className="h-2.5 w-full rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden mb-4">
              <div
                className="h-full bg-neutral-900 dark:bg-white transition-all"
                style={{ width: `${Math.min(100, data.usagePercent)}%` }}
              />
            </div>

            <div className="grid grid-cols-3 gap-4 pt-2 border-t border-neutral-100 dark:border-neutral-900 text-xs">
              <div>
                <p className="text-neutral-500">{t('storage.totalCapacity')}</p>
                <p className="mt-0.5 text-sm font-semibold font-mono tabular-nums">{formatBytes(data.totalBytes)}</p>
              </div>
              <div>
                <p className="text-neutral-500">{t('storage.usedSpace')}</p>
                <p className="mt-0.5 text-sm font-semibold font-mono tabular-nums">{formatBytes(data.usedBytes)}</p>
              </div>
              <div>
                <p className="text-neutral-500">{t('storage.available')}</p>
                <p className="mt-0.5 text-sm font-semibold font-mono tabular-nums">{formatBytes(data.freeBytes)}</p>
              </div>
            </div>
          </section>

          {/* External & Internal Physical Disk Manager */}
          <StorageManagerSection
            formatTarget={formatTarget}
            onOpenDiskInFileManager={onOpenDiskInFileManager}
            onStorageMutated={() => {
              load();
              onStorageMutated?.();
            }}
          />

          {/* Directory Breakdown */}
          <section className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-5">
            <h3 className="text-xs font-semibold text-neutral-500 mb-3">{t('storage.dirAllocation')}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div className="rounded-xl bg-neutral-50 dark:bg-neutral-900/60 p-3.5">
                <p className="text-neutral-500">{t('storage.userHomeDirs')}</p>
                <p className="mt-1 text-base font-semibold font-mono tabular-nums">
                  {formatBytes(data.breakdown.usersBytes)}
                </p>
              </div>
              <div className="rounded-xl bg-neutral-50 dark:bg-neutral-900/60 p-3.5">
                <p className="text-neutral-500">{t('storage.trash')}</p>
                <p className="mt-1 text-base font-semibold font-mono tabular-nums">
                  {formatBytes(data.breakdown.trashBytes)}
                </p>
              </div>
            </div>
          </section>

          {/* Per-User Storage Usage */}
          {data.users.length > 0 && (
            <section className="rounded-2xl border border-neutral-200 dark:border-neutral-800 overflow-hidden">
              <div className="px-5 py-3 border-b border-neutral-200 dark:border-neutral-800">
                <h3 className="text-xs font-semibold text-neutral-500">{t('storage.perUserUsage')}</h3>
              </div>
              <div className="divide-y divide-neutral-100 dark:divide-neutral-900">
                {data.users.map((u) => {
                  const pct = u.quotaBytes > 0 ? Math.min(100, Math.round((u.usedBytes / u.quotaBytes) * 100)) : null;
                  return (
                    <div key={u.username} className="flex items-center justify-between gap-4 px-5 py-3 text-xs">
                      <div className="flex items-center gap-3 min-w-0">
                        <UserAvatar
                          displayName={u.displayName}
                          username={u.username}
                          avatarUrl={u.avatarUrl}
                          size="sm"
                        />
                        <div className="min-w-0">
                          <p className="font-medium truncate">{u.displayName}</p>
                          <p className="text-neutral-500 truncate">{u.username}</p>
                        </div>
                      </div>
                      <div className="text-right font-mono tabular-nums shrink-0">
                        <p>
                          {formatBytes(u.usedBytes)}
                          {u.quotaBytes > 0 ? ` / ${formatBytes(u.quotaBytes)}` : ` · ${t('storage.unlimited')}`}
                        </p>
                        {pct !== null && <p className="text-[11px] text-neutral-500">{t('storage.ofQuota', { percent: pct })}</p>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
};
