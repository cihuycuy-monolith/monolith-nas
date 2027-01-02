import React from 'react';
import { useI18n } from '../../i18n/I18nContext';
import type { DriveOverviewItem, StorageDiskInfo } from '../../types/monolith';
import { formatBytes } from '../../utils/format';

export interface TypeUsage {
  image: number;
  video: number;
  audio: number;
  document: number;
  archive: number;
}

export interface StorageUsage {
  mounts: Record<string, TypeUsage>;
  pending: boolean;
}

const TYPES = [
  { id: 'image', color: '#ff9f0a', label: 'storage.typePhotos' },
  { id: 'video', color: '#af52de', label: 'storage.typeVideos' },
  { id: 'audio', color: '#ff2d55', label: 'storage.typeMusic' },
  { id: 'document', color: '#34c759', label: 'storage.typeDocuments' },
  { id: 'archive', color: '#ffcc00', label: 'storage.typeArchives' },
] as const;

const OTHER_COLOR = '#8e8e93';

const usageKey = (mountPoint: string) => (mountPoint === '/DATA' ? 'home' : mountPoint);

/** Garis satu disk: warna menunjukkan jenis berkas, sisanya ruang kosong. */
export const DiskUsageBar: React.FC<{ disk: StorageDiskInfo; drives: DriveOverviewItem[]; usage: StorageUsage | null }> = ({
  disk,
  drives,
  usage,
}) => {
  const { t } = useI18n();
  const mine = drives.filter((d) => d.diskPath === disk.path && d.mounted);
  const totals = TYPES.map(() => 0);
  let used = 0;
  let free = 0;
  for (const item of mine) {
    used += item.usedBytes;
    free += item.freeBytes;
    const types = usage?.mounts[usageKey(item.mountPoint)];
    if (types) TYPES.forEach((type, i) => (totals[i] += types[type.id]));
  }
  // Partisi sistem tidak ditampilkan satu per satu, tetapi ruangnya tetap terpakai.
  if (disk.isSystemDisk && mine.length > 0) {
    used += Math.max(0, disk.sizeBytes - mine.reduce((sum, item) => sum + item.sizeBytes, 0));
  }
  const other = Math.max(0, used - totals.reduce((a, b) => a + b, 0));
  const segments = [
    ...TYPES.map((type, i) => ({ key: type.id, color: type.color, label: t(type.label), bytes: totals[i] })),
    { key: 'other', color: OTHER_COLOR, label: t('storage.typeOther'), bytes: other },
  ].filter((segment) => segment.bytes > 0);
  const size = Math.max(disk.sizeBytes, used + free, 1);

  return (
    <div className="space-y-1.5" data-testid={`disk-usage-${disk.name}`}>
      <div className="flex h-3 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
        {segments.map((segment) => (
          <div
            key={segment.key}
            title={`${segment.label}: ${formatBytes(segment.bytes)}`}
            className="h-full"
            style={{ width: `${(segment.bytes / size) * 100}%`, minWidth: 2, backgroundColor: segment.color }}
          />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-neutral-500 tabular-nums">
        {mine.length === 0 ? (
          <span>{t('storage.notMounted')}</span>
        ) : (
          <>
            {segments.map((segment) => (
              <span key={segment.key} className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: segment.color }} />
                {segment.label} {formatBytes(segment.bytes)}
              </span>
            ))}
            <span>
              {t('storage.available')} {formatBytes(free)}
            </span>
            {usage?.pending && <span>{t('storage.computing')}</span>}
          </>
        )}
      </div>
    </div>
  );
};

/** Semua perangkat penyimpanan dalam satu garis; lebar tiap bagian mengikuti kapasitasnya. */
export const AllDrivesBar: React.FC<{ drives: DriveOverviewItem[] }> = ({ drives }) => {
  const { t } = useI18n();
  return (
    <div
      data-testid="all-drives-bar"
      className="flex h-14 w-full gap-px overflow-x-auto rounded-xl bg-neutral-300 dark:bg-neutral-700"
    >
      {drives.map((item) => {
        const size = item.totalBytes || item.sizeBytes;
        const percent = item.mounted && size > 0 ? Math.min(100, (item.usedBytes / size) * 100) : 0;
        const detail = item.mounted ? `${formatBytes(item.usedBytes)} / ${formatBytes(size)}` : `${formatBytes(size)} · ${t('storage.notMounted')}`;
        return (
          <div
            key={item.id}
            title={`${item.label} (${item.deviceTypeLabel}): ${detail}`}
            className="relative min-w-[6.5rem] overflow-hidden bg-neutral-100 dark:bg-neutral-900"
            style={{ flexGrow: Math.max(1, size), flexBasis: 0 }}
          >
            <div className="monolith-accent absolute inset-y-0 left-0 opacity-30" style={{ width: `${percent}%` }} />
            <div className="monolith-accent absolute bottom-0 left-0 h-1.5" style={{ width: `${percent}%` }} />
            <div className="relative flex h-full flex-col justify-center px-2.5">
              <span className="truncate text-xs font-semibold">{item.label}</span>
              <span className="truncate text-[10px] tabular-nums text-neutral-600 dark:text-neutral-300">{detail}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
};
