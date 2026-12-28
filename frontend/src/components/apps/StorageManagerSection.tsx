import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  Cpu,
  Disc,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Lock,
  Plus,
  Power,
  RefreshCw,
  Shield,
  Sliders,
  Tag,
  Trash2,
  Usb,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type {
  AccessMode,
  PartitionInfo,
  StorageDiskInfo,
  StorageFormatTarget,
  StorageInventory,
  SupportedFilesystemId,
} from '../../types/monolith';
import { apiRequest } from '../../utils/api';
import { RaidSection } from './RaidSection';
import { formatBytes } from '../../utils/format';

interface StorageManagerSectionProps {
  formatTarget?: StorageFormatTarget | null;
  onOpenDiskInFileManager?: (diskId: string) => void;
  onStorageMutated?: () => void;
}

type ModalState =
  | { type: 'gpt'; disk: StorageDiskInfo }
  | { type: 'createPart'; disk: StorageDiskInfo }
  | { type: 'format'; disk: StorageDiskInfo; partition: PartitionInfo }
  | { type: 'mount'; disk: StorageDiskInfo; partition: PartitionInfo }
  | { type: 'label'; disk: StorageDiskInfo; partition: PartitionInfo }
  | { type: 'permissions'; disk: StorageDiskInfo; partition: PartitionInfo }
  | { type: 'deletePart'; disk: StorageDiskInfo; partition: PartitionInfo }
  | { type: 'eject'; disk: StorageDiskInfo }
  | null;

export const StorageManagerSection: React.FC<StorageManagerSectionProps> = ({
  formatTarget,
  onOpenDiskInFileManager,
  onStorageMutated,
}) => {
  const { t } = useI18n();
  const [inventory, setInventory] = useState<StorageInventory | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedDiskPath, setSelectedDiskPath] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState('');
  const [bannerStatus, setBannerStatus] = useState('');
  const [modal, setModal] = useState<ModalState>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState('');

  // Modal form states
  const [confirmWord, setConfirmWord] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);

  // Create Partition state
  const [partMode, setPartMode] = useState<'full' | 'custom' | 'split'>('full');
  const [customSizeMb, setCustomSizeMb] = useState('4096');
  const [splitCount, setSplitCount] = useState<2 | 3 | 4>(2);
  const [splitPercents, setSplitPercents] = useState<number[]>([50, 50]);
  const [initGptToggle, setInitGptToggle] = useState(false);
  const [partFsType, setPartFsType] = useState<SupportedFilesystemId>('ext4');
  const [partLabel, setPartLabel] = useState('');
  const [autoMountNew, setAutoMountNew] = useState(true);

  // Format state
  const [formatFs, setFormatFs] = useState<SupportedFilesystemId>('ext4');
  const [formatLabel, setFormatLabel] = useState('');
  const [formatMountAfter, setFormatMountAfter] = useState(true);
  const [formatMountFolder, setFormatMountFolder] = useState('');
  const [formatAccessMode, setFormatAccessMode] = useState<AccessMode>('rw');

  // Mount state
  const [mountFolder, setMountFolder] = useState('');
  const [mountMode, setMountMode] = useState<AccessMode>('rw');
  const [mountAutoMount, setMountAutoMount] = useState(false);
  const [togglingAutoMount, setTogglingAutoMount] = useState<string | null>(null);

  // Label state
  const [renameLabelInput, setRenameLabelInput] = useState('');

  // Permissions state
  const [permAccessMode, setPermAccessMode] = useState<AccessMode>('rw');
  const [permOwner, setPermOwner] = useState('monolith');
  const [permDirMode, setPermDirMode] = useState('0755');
  const [permFileMode, setPermFileMode] = useState('0644');

  const fetchInventory = useCallback(async (showSpinner = false) => {
    if (showSpinner) setRefreshing(true);
    try {
      const data = await apiRequest<StorageInventory>('/api/storage/devices');
      setInventory(data);
    } catch (err: unknown) {
      setBannerError((err as Error).message || 'Failed to detect storage devices.');
    } finally {
      setLoading(false);
      if (showSpinner) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchInventory(false);
    const timer = setInterval(() => fetchInventory(false), 5000);
    return () => clearInterval(timer);
  }, [fetchInventory]);

  const notifyStorageChanged = (nextInventory?: StorageInventory) => {
    if (nextInventory) setInventory(nextInventory);
    window.dispatchEvent(new CustomEvent('monolith-storage-changed'));
    onStorageMutated?.();
  };

  const resetModalForm = () => {
    setModalError('');
    setConfirmWord('');
    setConfirmChecked(false);
  };

  const openModal = (next: ModalState) => {
    resetModalForm();
    if (next?.type === 'createPart') {
      const supportedFirst = inventory?.capabilities.filesystems.find((f) => f.supported)?.id || 'ext4';
      setPartMode('full');
      setCustomSizeMb('4096');
      setSplitCount(2);
      setSplitPercents([50, 50]);
      setInitGptToggle(next.disk.partitionTable === 'none');
      setPartFsType(supportedFirst);
      setPartLabel('');
      setAutoMountNew(true);
    } else if (next?.type === 'format') {
      const supportedFirst = inventory?.capabilities.filesystems.find((f) => f.supported)?.id || 'ext4';
      setFormatFs(supportedFirst);
      setFormatLabel(next.partition.label || '');
      setFormatMountAfter(true);
      setFormatMountFolder((next.partition.label || next.partition.name).toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
      setFormatAccessMode('rw');
    } else if (next?.type === 'mount') {
      setMountFolder((next.partition.label || next.partition.name).toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
      setMountMode('rw');
      setMountAutoMount(next.partition.autoMount);
    } else if (next?.type === 'label') {
      setRenameLabelInput(next.partition.label || '');
    } else if (next?.type === 'permissions') {
      setPermAccessMode(next.partition.accessMode);
      setPermOwner('monolith');
      setPermDirMode('0755');
      setPermFileMode('0644');
    }
    setModal(next);
  };

  const handledFormatNonceRef = React.useRef<number | null>(null);
  useEffect(() => {
    if (!inventory || !formatTarget) return;
    const nonce = formatTarget.requestNonce ?? 0;
    if (nonce && handledFormatNonceRef.current === nonce) return;
    const disk = inventory.disks.find(
      (d) => d.path === formatTarget.diskPath || d.name === formatTarget.diskName
    );
    if (!disk) return;
    handledFormatNonceRef.current = nonce || Date.now();
    setSelectedDiskPath(disk.path);
    if (disk.isSystemDisk) return;

    if (formatTarget.kind === 'partition' && (formatTarget.partPath || formatTarget.partName)) {
      const part = disk.partitions.find(
        (p) => p.path === formatTarget.partPath || p.name === formatTarget.partName
      );
      if (part && !part.isSystemPartition) {
        openModal({ type: 'format', disk, partition: part });
        return;
      }
    }
    openModal({ type: 'createPart', disk });
  }, [inventory, formatTarget]);

  const renderDiskIcon = (disk: StorageDiskInfo, className = 'w-5 h-5') => {
    if (disk.transport === 'usb' || disk.deviceType.startsWith('usb_')) {
      return <Usb className={className} />;
    }
    if (disk.deviceType === 'nvme' || disk.deviceType === 'ssd') {
      return <Cpu className={className} />;
    }
    if (disk.deviceType === 'virtual') {
      return <Disc className={className} />;
    }
    return <HardDrive className={className} />;
  };

  const selectedDisk = selectedDiskPath
    ? inventory?.disks.find((d) => d.path === selectedDiskPath) || null
    : null;

  const handleSplitCountChange = (count: 2 | 3 | 4) => {
    setSplitCount(count);
    const base = Math.floor(100 / count);
    const rem = 100 - base * count;
    setSplitPercents(Array.from({ length: count }, (_, idx) => base + (idx === count - 1 ? rem : 0)));
  };

  const runAction = async (fn: () => Promise<string>) => {
    setBusy(true);
    setModalError('');
    setBannerError('');
    try {
      const message = await fn();
      setModal(null);
      setBannerStatus(message);
    } catch (err: unknown) {
      setModalError((err as Error).message || 'Operation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAutoMount = async (part: PartitionInfo) => {
    if (togglingAutoMount) return;
    setTogglingAutoMount(part.name);
    setBannerError('');
    setBannerStatus('');
    try {
      const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
        `/api/storage/partitions/${encodeURIComponent(part.name)}/automount`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            enabled: !part.autoMount,
            mountFolder: part.label || part.name,
            accessMode: part.accessMode,
          }),
        }
      );
      notifyStorageChanged(res.inventory);
      setBannerStatus(
        !part.autoMount
          ? t('storage.msgAutoMountEnabled', { device: part.path })
          : t('storage.msgAutoMountDisabled', { device: part.path })
      );
    } catch (err: unknown) {
      setBannerError((err as Error).message || 'Failed to update auto-mount configuration.');
    } finally {
      setTogglingAutoMount(null);
    }
  };

  const handleQuickUnmount = async (part: PartitionInfo) => {
    setBannerError('');
    setBannerStatus('');
    try {
      const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
        `/api/storage/partitions/${encodeURIComponent(part.name)}/unmount`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      notifyStorageChanged(res.inventory);
      setBannerStatus(t('storage.msgUnmounted', { device: part.path }));
    } catch (err: unknown) {
      setBannerError((err as Error).message || 'Failed to unmount partition.');
    }
  };

  return (
    <section data-testid="storage-manager-section" className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
            {t('storage.externalManagerTitle')}
          </h3>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5 leading-relaxed">
            {t('storage.externalManagerDesc')}
          </p>
        </div>
        <button
          type="button"
          data-testid="storage-scan-btn"
          onClick={() => fetchInventory(true)}
          className="shrink-0 self-start inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 whitespace-nowrap"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{t('storage.scanDisks')}</span>
        </button>
      </div>

      {bannerStatus && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-4 py-2.5 text-xs">
          <span>{bannerStatus}</span>
          <button type="button" onClick={() => setBannerStatus('')} className="p-0.5 text-neutral-500 hover:text-neutral-900 dark:hover:text-white">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {bannerError && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-neutral-400 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-4 py-2.5 text-xs">
          <span>{bannerError}</span>
          <button type="button" onClick={() => setBannerError('')} className="p-0.5 text-neutral-500 hover:text-neutral-900 dark:hover:text-white">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {inventory && !inventory.capabilities.privilegedActionsReady && (
        <div
          data-testid="storage-helper-warning"
          className="rounded-2xl border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900/70 p-4 text-xs space-y-1.5"
        >
          <div className="flex items-center gap-2 font-semibold text-neutral-900 dark:text-neutral-100">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{t('storage.helperRequiredTitle')}</span>
          </div>
          <p className="text-neutral-600 dark:text-neutral-400 leading-relaxed">
            {t('storage.helperRequiredDesc')}
          </p>
          <code className="block rounded-lg bg-neutral-200/70 dark:bg-neutral-950 px-3 py-2 font-mono text-[11px] select-all">
            sudo bash /opt/monolith-nas/backend/deploy/sync-storage-privileges.sh
          </code>
        </div>
      )}

      {loading ? (
        <div className="space-y-2.5">
          {[1, 2].map((i) => (
            <div key={i} className="h-24 rounded-2xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
          ))}
        </div>
      ) : !inventory || inventory.disks.length === 0 ? (
        <div className="space-y-4">
          <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-8 text-center text-xs text-neutral-500">
            {t('storage.noDisksDetected')}
          </div>
          {inventory && (
            <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
                {t('storage.fsCapabilitiesTitle')}
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {inventory.capabilities.filesystems.map((fsCap) => (
                  <div
                    key={fsCap.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-neutral-200 dark:border-neutral-800 px-3 py-2 text-xs"
                  >
                    <span className="font-mono font-medium">{fsCap.label}</span>
                    <span
                      className={`inline-flex items-center gap-1 text-[10px] ${
                        fsCap.supported ? 'text-neutral-800 dark:text-neutral-200' : 'text-neutral-400 dark:text-neutral-500'
                      }`}
                    >
                      {fsCap.supported ? <Check className="w-3 h-3" /> : <X className="w-3 h-3" />}
                      <span>{fsCap.supported ? t('storage.ready') : fsCap.packageHint}</span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : selectedDisk ? (
        /* ======================== DEVICE DETAIL VIEW ======================== */
        <div data-testid={`disk-detail-${selectedDisk.name}`} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="disk-detail-back"
              onClick={() => setSelectedDiskPath(null)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{t('storage.backToDisks')}</span>
            </button>

            <div className="flex flex-wrap items-center gap-2">
              {!selectedDisk.isSystemDisk && (
                <>
                  <button
                    type="button"
                    disabled={!selectedDisk.canCreatePartitionTable}
                    data-testid="disk-gpt-init-btn"
                    onClick={() => openModal({ type: 'gpt', disk: selectedDisk })}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-45"
                  >
                    <Disc className="w-3.5 h-3.5" />
                    <span>{t('storage.createGpt')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!selectedDisk.canCreatePartition}
                    data-testid="disk-create-part-btn"
                    onClick={() => openModal({ type: 'createPart', disk: selectedDisk })}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-45"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('storage.createPartition')}</span>
                  </button>
                  {(selectedDisk.removable || selectedDisk.transport === 'usb') && (
                    <button
                      type="button"
                      disabled={!selectedDisk.canEject}
                      data-testid="disk-eject-btn"
                      onClick={() => openModal({ type: 'eject', disk: selectedDisk })}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-45"
                    >
                      <Power className="w-3.5 h-3.5" />
                      <span>{t('storage.ejectUsb')}</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Hardware Spec Card */}
          <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-neutral-900 dark:bg-white text-white dark:text-neutral-950">
                  {renderDiskIcon(selectedDisk)}
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-semibold truncate">{selectedDisk.model}</h4>
                    <span className="rounded-md bg-neutral-100 dark:bg-neutral-800 px-2 py-0.5 text-[10px] font-mono uppercase">
                      {selectedDisk.deviceTypeLabel}
                    </span>
                    {selectedDisk.isSystemDisk && (
                      <span
                        data-testid="system-disk-badge"
                        className="inline-flex items-center gap-1 rounded-md bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 px-2 py-0.5 text-[10px] font-semibold"
                      >
                        <Shield className="w-3 h-3" />
                        <span>{t('storage.systemDisk')}</span>
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-mono text-neutral-500 mt-0.5 truncate">
                    {selectedDisk.path}
                    {selectedDisk.serial ? ` · S/N ${selectedDisk.serial}` : ''}
                  </p>
                </div>
              </div>

              <div className="text-right font-mono tabular-nums">
                <p className="text-sm font-semibold">{formatBytes(selectedDisk.sizeBytes)}</p>
                <p className="text-[11px] text-neutral-500 uppercase">
                  {selectedDisk.partitionTable === 'none' ? t('storage.unpartitioned') : `${selectedDisk.partitionTable} Table`}
                </p>
              </div>
            </div>

            {selectedDisk.isSystemDisk && (
              <div
                data-testid="system-disk-protection-notice"
                className="flex items-start gap-2.5 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100/80 dark:bg-neutral-900 p-3.5 text-xs"
              >
                <Lock className="w-4 h-4 shrink-0 mt-0.5 text-neutral-700 dark:text-neutral-300" />
                <div>
                  <p className="font-semibold">{t('storage.systemDiskLockedTitle')}</p>
                  <p className="text-neutral-600 dark:text-neutral-400 mt-0.5">
                    {t('storage.systemDiskLockedDesc', { reasons: selectedDisk.systemReasons.join(', ') })}
                  </p>
                </div>
              </div>
            )}

            {/* Partition Capacity Visual Bar */}
            {selectedDisk.sizeBytes > 0 && (
              <div className="space-y-1.5">
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
                  {selectedDisk.partitions.map((p, idx) => {
                    const pct = Math.max(2, (p.sizeBytes / selectedDisk.sizeBytes) * 100);
                    return (
                      <div
                        key={p.path}
                        title={`${p.path} (${formatBytes(p.sizeBytes)})`}
                        className={`h-full border-r border-white/60 dark:border-neutral-950/60 ${
                          p.isSystemPartition
                            ? 'bg-neutral-900 dark:bg-neutral-200'
                            : idx % 2 === 0
                              ? 'bg-neutral-700 dark:bg-neutral-400'
                              : 'bg-neutral-500 dark:bg-neutral-500'
                        }`}
                        style={{ width: `${Math.min(100, pct)}%` }}
                      />
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center justify-between text-[11px] text-neutral-500 tabular-nums">
                  <span>
                    {selectedDisk.partitions.length === 0
                      ? t('storage.noPartitionsYet')
                      : t('storage.partitionsCount', { count: selectedDisk.partitions.length })}
                  </span>
                  <span>
                    {t('storage.allocatedTotal', {
                      allocated: formatBytes(selectedDisk.partitions.reduce((s, p) => s + p.sizeBytes, 0)),
                      total: formatBytes(selectedDisk.sizeBytes),
                    })}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Partitions List */}
          <div className="space-y-2.5">
            {selectedDisk.partitions.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-neutral-300 dark:border-neutral-700 p-6 text-center space-y-2">
                <p className="text-xs font-medium">{t('storage.emptyDiskTitle')}</p>
                <p className="text-xs text-neutral-500">{t('storage.emptyDiskDesc')}</p>
              </div>
            ) : (
              selectedDisk.partitions.map((part) => (
                <div
                  key={part.path}
                  data-testid={`partition-card-${part.name}`}
                  className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold font-mono">{part.path}</span>
                        <span className="rounded-md bg-neutral-100 dark:bg-neutral-800 px-2 py-0.5 text-[10px] font-mono uppercase">
                          {part.fsType}
                        </span>
                        {part.label && (
                          <span className="rounded-md border border-neutral-200 dark:border-neutral-700 px-2 py-0.5 text-[10px] font-medium">
                            {part.label}
                          </span>
                        )}
                        {part.mounted ? (
                          <span className="rounded-md bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 px-2 py-0.5 text-[10px] font-medium">
                            {t('storage.mounted')} · {part.readOnly ? t('finder.readOnly') : t('storage.readWrite')}
                          </span>
                        ) : (
                          <span className="rounded-md bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-400 px-2 py-0.5 text-[10px]">
                            {t('storage.unmounted')}
                          </span>
                        )}
                        {part.isSystemPartition && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-neutral-200 dark:bg-neutral-800 px-2 py-0.5 text-[10px] font-medium">
                            <Lock className="w-3 h-3" />
                            <span>{t('storage.systemPartition')}</span>
                          </span>
                        )}
                      </div>

                      <p className="text-[11px] text-neutral-500 font-mono truncate">
                        {part.mounted ? `${t('storage.mountPoint')}: ${part.mountPoint}` : t('storage.notMountedHint')}
                        {part.uuid ? ` · UUID ${part.uuid}` : ''}
                      </p>
                    </div>

                    <div className="text-right font-mono tabular-nums text-xs shrink-0">
                      <p className="font-semibold">{formatBytes(part.sizeBytes)}</p>
                      {part.mounted && part.totalBytes > 0 && (
                        <p className="text-[11px] text-neutral-500">
                          {formatBytes(part.freeBytes)} {t('storage.freeWord')}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Action Controls per Partition */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-900">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {!part.mounted ? (
                        <button
                          type="button"
                          disabled={!part.canMount}
                          data-testid={`part-mount-${part.name}`}
                          onClick={() => openModal({ type: 'mount', disk: selectedDisk, partition: part })}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 dark:bg-white px-2.5 py-1.5 text-[11px] font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                        >
                          <FolderOpen className="w-3 h-3" />
                          <span>{t('storage.mount')}</span>
                        </button>
                      ) : (
                        <>
                          {part.diskId && onOpenDiskInFileManager && (
                            <button
                              type="button"
                              data-testid={`part-open-fm-${part.name}`}
                              onClick={() => onOpenDiskInFileManager(part.diskId!)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 dark:bg-white px-2.5 py-1.5 text-[11px] font-medium text-white dark:text-neutral-950"
                            >
                              <ExternalLink className="w-3 h-3" />
                              <span>{t('storage.openInFileManager')}</span>
                            </button>
                          )}
                          {!selectedDisk.isSystemDisk && !part.isSystemPartition && (
                            <button
                              type="button"
                              disabled={!part.canUnmount}
                              data-testid={`part-unmount-${part.name}`}
                              onClick={() => handleQuickUnmount(part)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1.5 text-[11px] font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40"
                            >
                              <span>{t('storage.unmount')}</span>
                            </button>
                          )}
                        </>
                      )}

                      {!selectedDisk.isSystemDisk && !part.isSystemPartition && (
                        <>
                          <button
                            type="button"
                            disabled={!part.canFormat}
                            data-testid={`part-format-${part.name}`}
                            onClick={() => openModal({ type: 'format', disk: selectedDisk, partition: part })}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1.5 text-[11px] font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40"
                          >
                            <Disc className="w-3 h-3" />
                            <span>{t('storage.format')}</span>
                          </button>
                          {part.isFormatted && (
                            <button
                              type="button"
                              disabled={!inventory.capabilities.privilegedActionsReady}
                              data-testid={`part-label-${part.name}`}
                              onClick={() => openModal({ type: 'label', disk: selectedDisk, partition: part })}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1.5 text-[11px] font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40"
                            >
                              <Tag className="w-3 h-3" />
                              <span>{t('storage.renameLabel')}</span>
                            </button>
                          )}
                          {part.mounted && (
                            <button
                              type="button"
                              disabled={!part.canEditPermissions}
                              data-testid={`part-perms-${part.name}`}
                              onClick={() => openModal({ type: 'permissions', disk: selectedDisk, partition: part })}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1.5 text-[11px] font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40"
                            >
                              <Sliders className="w-3 h-3" />
                              <span>{t('storage.permissions')}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={!part.canDelete}
                            data-testid={`part-delete-${part.name}`}
                            onClick={() => openModal({ type: 'deletePart', disk: selectedDisk, partition: part })}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1.5 text-[11px] font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>{t('finder.delete')}</span>
                          </button>
                        </>
                      )}
                    </div>

                    {!selectedDisk.isSystemDisk && !part.isSystemPartition && part.isFormatted && (
                      <label className="inline-flex items-center gap-2 text-[11px] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={part.autoMount}
                          disabled={!part.canConfigureAutoMount || togglingAutoMount === part.name}
                          data-testid={`part-automount-${part.name}`}
                          onChange={() => handleToggleAutoMount(part)}
                          className="rounded border-neutral-400"
                        />
                        <span>{t('storage.autoMountUuid')}</span>
                      </label>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        /* ======================== DISK INVENTORY LIST ======================== */
        <div className="space-y-4">
          <div className="space-y-2.5">
            {inventory.disks.map((disk) => {
              const mountedCount = disk.partitions.filter((p) => p.mounted).length;
              return (
                <button
                  key={disk.path}
                  type="button"
                  data-testid={`disk-row-${disk.name}`}
                  onClick={() => setSelectedDiskPath(disk.path)}
                  className="w-full text-left rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 hover:bg-neutral-50 dark:hover:bg-neutral-900/60 transition-colors"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                          disk.isSystemDisk
                            ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
                            : 'bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100'
                        }`}
                      >
                        {renderDiskIcon(disk)}
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold truncate">{disk.model}</span>
                          <span className="rounded bg-neutral-100 dark:bg-neutral-800 px-1.5 py-0.5 text-[10px] font-mono">
                            {disk.deviceTypeLabel}
                          </span>
                          {disk.isSystemDisk && (
                            <span
                              data-testid={`disk-system-badge-${disk.name}`}
                              className="inline-flex items-center gap-1 rounded bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 px-1.5 py-0.5 text-[10px] font-semibold"
                            >
                              <Shield className="w-2.5 h-2.5" />
                              <span>{t('storage.systemDisk')}</span>
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] font-mono text-neutral-500 mt-0.5 truncate">
                          {disk.path} · {disk.partitions.length} {t('storage.partitionsWord')} · {mountedCount}{' '}
                          {t('storage.mountedWord')}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs font-semibold font-mono tabular-nums">
                        {formatBytes(disk.sizeBytes)}
                      </span>
                      <ChevronRight className="w-4 h-4 text-neutral-400" />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Supported Filesystems Summary */}
          <RaidSection inventory={inventory} onChanged={notifyStorageChanged} />

          <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
              {t('storage.fsCapabilitiesTitle')}
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {inventory.capabilities.filesystems.map((fsCap) => (
                <div
                  key={fsCap.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-neutral-200 dark:border-neutral-800 px-3 py-2 text-xs"
                >
                  <span className="font-mono font-medium">{fsCap.label}</span>
                  <span
                    className={`inline-flex items-center gap-1 text-[10px] ${
                      fsCap.supported ? 'text-neutral-800 dark:text-neutral-200' : 'text-neutral-400 dark:text-neutral-500'
                    }`}
                  >
                    {fsCap.supported ? <Check className="w-3 h-3" /> : <X className="w-3 h-3" />}
                    <span>{fsCap.supported ? t('storage.ready') : fsCap.packageHint}</span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ======================== ACTION MODALS ======================== */}
      {modal &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => !busy && setModal(null)}
          >
            <div
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-5 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto monolith-scrollbar"
            >
              {modalError && (
                <div role="alert" className="rounded-xl border border-neutral-400 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3 py-2 text-xs">
                  {modalError}
                </div>
              )}

              {/* 1. GPT INIT */}
              {modal.type === 'gpt' && (
                <div className="space-y-4">
                  <div className="flex items-start gap-3">
                    <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
                    <div>
                      <h3 className="text-sm font-semibold">{t('storage.gptConfirmTitle')}</h3>
                      <p className="text-xs text-neutral-600 dark:text-neutral-400 mt-1">
                        {t('storage.gptConfirmDesc', {
                          device: modal.disk.path,
                          model: modal.disk.model,
                          size: formatBytes(modal.disk.sizeBytes),
                        })}
                      </p>
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmChecked}
                      onChange={(e) => setConfirmChecked(e.target.checked)}
                    />
                    <span>{t('storage.understandErase')}</span>
                  </label>
                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !confirmChecked}
                      data-testid="confirm-gpt-btn"
                      onClick={() =>
                        runAction(async () => {
                          const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                            `/api/storage/devices/${encodeURIComponent(modal.disk.name)}/partition-table`,
                            { method: 'POST', body: JSON.stringify({ confirm: true }) }
                          );
                          notifyStorageChanged(res.inventory);
                          return t('storage.msgGptCreated', { device: modal.disk.path });
                        })
                      }
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('storage.createGpt')}
                    </button>
                  </div>
                </div>
              )}

              {/* 2. CREATE PARTITION */}
              {modal.type === 'createPart' && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    runAction(async () => {
                      const body: Record<string, unknown> = {
                        confirm: true,
                        mode: partMode,
                        initGptIfNeeded: initGptToggle,
                        autoMountAfter: autoMountNew,
                      };
                      if (partMode === 'full') {
                        body.fsType = partFsType;
                        body.label = partLabel.trim();
                      } else if (partMode === 'custom') {
                        body.sizeMb = Number(customSizeMb);
                        body.fsType = partFsType;
                        body.label = partLabel.trim();
                      } else {
                        body.partitions = splitPercents.map((pct, idx) => ({
                          percent: pct,
                          fsType: partFsType,
                          label: partLabel.trim() ? `${partLabel.trim()}${idx + 1}` : '',
                        }));
                      }
                      const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                        `/api/storage/devices/${encodeURIComponent(modal.disk.name)}/partitions`,
                        { method: 'POST', body: JSON.stringify(body) }
                      );
                      notifyStorageChanged(res.inventory);
                      return t('storage.msgPartitionCreated', { device: modal.disk.path });
                    });
                  }}
                  className="space-y-4"
                >
                  <h3 className="text-sm font-semibold">{t('storage.createPartitionTitle', { device: modal.disk.path })}</h3>
                  <div className="grid grid-cols-3 gap-1.5">
                    {([
                      { id: 'full', label: t('storage.modeFullDisk') },
                      { id: 'custom', label: t('storage.modeCustom') },
                      { id: 'split', label: t('storage.modeSplit') },
                    ] as const).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setPartMode(m.id)}
                        className={`rounded-xl border px-2.5 py-2 text-xs font-medium ${
                          partMode === m.id
                            ? 'bg-neutral-900 text-white border-neutral-900 dark:bg-white dark:text-neutral-950 dark:border-white'
                            : 'border-neutral-300 dark:border-neutral-700'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  {partMode === 'custom' && (
                    <div>
                      <label htmlFor="part-size-mb" className="block text-xs font-medium mb-1">
                        {t('storage.sizeMbLabel')}
                      </label>
                      <input
                        id="part-size-mb"
                        type="number"
                        min={16}
                        max={Math.max(16, Math.floor(modal.disk.sizeBytes / (1024 * 1024)))}
                        required
                        value={customSizeMb}
                        onChange={(e) => setCustomSizeMb(e.target.value)}
                        className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                      />
                    </div>
                  )}

                  {partMode === 'split' && (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-neutral-500">{t('storage.splitCount')}</span>
                        {([2, 3, 4] as const).map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => handleSplitCountChange(n)}
                            className={`rounded-lg border px-2.5 py-1 text-xs ${
                              splitCount === n
                                ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
                                : 'border-neutral-300 dark:border-neutral-700'
                            }`}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        {splitPercents.map((pct, idx) => (
                          <div key={idx}>
                            <label className="block text-[11px] text-neutral-500 mb-0.5">
                              Part {idx + 1} (%)
                            </label>
                            <input
                              type="number"
                              min={5}
                              max={95}
                              value={pct}
                              onChange={(e) => {
                                const next = [...splitPercents];
                                next[idx] = Number(e.target.value) || 0;
                                setSplitPercents(next);
                              }}
                              className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-1.5 text-xs font-mono"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div>
                    <label htmlFor="part-fs-select" className="block text-xs font-medium mb-1">
                      {t('storage.filesystem')}
                    </label>
                    <select
                      id="part-fs-select"
                      value={partFsType}
                      onChange={(e) => setPartFsType(e.target.value as SupportedFilesystemId)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs"
                    >
                      {(inventory?.capabilities.filesystems || []).map((fsCap) => (
                        <option key={fsCap.id} value={fsCap.id} disabled={!fsCap.supported}>
                          {fsCap.label} {fsCap.supported ? '' : `(${t('storage.missingPkg', { pkg: fsCap.packageHint })})`}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="part-label-input" className="block text-xs font-medium mb-1">
                      {t('storage.volumeLabelOpt')}
                    </label>
                    <input
                      id="part-label-input"
                      type="text"
                      value={partLabel}
                      onChange={(e) => setPartLabel(e.target.value)}
                      placeholder="NAS_DATA"
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                    />
                  </div>

                  <div className="space-y-2 text-xs">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={initGptToggle} onChange={(e) => setInitGptToggle(e.target.checked)} />
                      <span>{t('storage.initGptFirst')}</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={autoMountNew} onChange={(e) => setAutoMountNew(e.target.checked)} />
                      <span>{t('storage.mountAfterCreate')}</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={confirmChecked} onChange={(e) => setConfirmChecked(e.target.checked)} />
                      <span>{t('storage.confirmPartCreate')}</span>
                    </label>
                  </div>

                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={busy || !confirmChecked}
                      data-testid="confirm-create-part-btn"
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('storage.createPartition')}
                    </button>
                  </div>
                </form>
              )}

              {/* 3. FORMAT PARTITION */}
              {modal.type === 'format' && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    runAction(async () => {
                      const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                        `/api/storage/partitions/${encodeURIComponent(modal.partition.name)}/format`,
                        {
                          method: 'POST',
                          body: JSON.stringify({
                            confirm: true,
                            fsType: formatFs,
                            label: formatLabel.trim(),
                            mountAfter: formatMountAfter,
                            mountFolder: formatMountFolder.trim(),
                            accessMode: formatAccessMode,
                          }),
                        }
                      );
                      notifyStorageChanged(res.inventory);
                      return t('storage.msgFormatted', {
                        device: modal.partition.path,
                        fs: formatFs.toUpperCase(),
                      });
                    });
                  }}
                  className="space-y-4"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
                    <div>
                      <h3 className="text-sm font-semibold">{t('storage.formatTitle', { device: modal.partition.path })}</h3>
                      <p className="text-xs text-neutral-600 dark:text-neutral-400 mt-1">
                        {t('storage.formatWarnDesc', {
                          device: modal.partition.path,
                          size: formatBytes(modal.partition.sizeBytes),
                        })}
                      </p>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="format-fs-select" className="block text-xs font-medium mb-1">
                      {t('storage.filesystem')}
                    </label>
                    <select
                      id="format-fs-select"
                      data-testid="format-fs-select"
                      value={formatFs}
                      onChange={(e) => setFormatFs(e.target.value as SupportedFilesystemId)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs"
                    >
                      {(inventory?.capabilities.filesystems || []).map((fsCap) => (
                        <option key={fsCap.id} value={fsCap.id} disabled={!fsCap.supported}>
                          {fsCap.label} {fsCap.supported ? '' : `(${t('storage.missingPkg', { pkg: fsCap.packageHint })})`}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="format-label-input" className="block text-xs font-medium mb-1">
                      {t('storage.volumeLabelOpt')}
                    </label>
                    <input
                      id="format-label-input"
                      type="text"
                      value={formatLabel}
                      onChange={(e) => setFormatLabel(e.target.value)}
                      placeholder="MEDIA"
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                    />
                  </div>

                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formatMountAfter}
                      onChange={(e) => setFormatMountAfter(e.target.checked)}
                    />
                    <span>{t('storage.mountAfterFormat')}</span>
                  </label>

                  {formatMountAfter && (
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label htmlFor="format-mnt-folder" className="block text-[11px] text-neutral-500 mb-1">
                          {t('storage.mountFolderName')}
                        </label>
                        <input
                          id="format-mnt-folder"
                          type="text"
                          value={formatMountFolder}
                          onChange={(e) => setFormatMountFolder(e.target.value)}
                          className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-1.5 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label htmlFor="format-access-mode" className="block text-[11px] text-neutral-500 mb-1">
                          {t('storage.accessMode')}
                        </label>
                        <select
                          id="format-access-mode"
                          value={formatAccessMode}
                          onChange={(e) => setFormatAccessMode(e.target.value as AccessMode)}
                          className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-1.5 text-xs"
                        >
                          <option value="rw">{t('storage.readWrite')}</option>
                          <option value="ro">{t('finder.readOnly')}</option>
                        </select>
                      </div>
                    </div>
                  )}

                  <div>
                    <label htmlFor="format-confirm-word" className="block text-xs font-medium mb-1">
                      {t('storage.typeFormatConfirm')}
                    </label>
                    <input
                      id="format-confirm-word"
                      data-testid="format-confirm-word"
                      type="text"
                      value={confirmWord}
                      onChange={(e) => setConfirmWord(e.target.value)}
                      placeholder="FORMAT"
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                    />
                  </div>

                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={busy || confirmWord.trim().toUpperCase() !== 'FORMAT'}
                      data-testid="confirm-format-btn"
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('storage.formatNow')}
                    </button>
                  </div>
                </form>
              )}

              {/* 4. MOUNT PARTITION */}
              {modal.type === 'mount' && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    runAction(async () => {
                      const res = await apiRequest<{ ok: boolean; mountPoint: string; inventory: StorageInventory }>(
                        `/api/storage/partitions/${encodeURIComponent(modal.partition.name)}/mount`,
                        {
                          method: 'POST',
                          body: JSON.stringify({
                            mountFolder: mountFolder.trim(),
                            accessMode: mountMode,
                          }),
                        }
                      );
                      let latestInv = res.inventory;
                      if (mountAutoMount && modal.partition.uuid) {
                        const autoRes = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                          `/api/storage/partitions/${encodeURIComponent(modal.partition.name)}/automount`,
                          {
                            method: 'PATCH',
                            body: JSON.stringify({
                              enabled: true,
                              mountFolder: mountFolder.trim(),
                              accessMode: mountMode,
                            }),
                          }
                        );
                        latestInv = autoRes.inventory;
                      }
                      notifyStorageChanged(latestInv);
                      return t('storage.msgMounted', { device: modal.partition.path, mp: res.mountPoint });
                    });
                  }}
                  className="space-y-4"
                >
                  <h3 className="text-sm font-semibold">{t('storage.mountTitle', { device: modal.partition.path })}</h3>
                  <div>
                    <label htmlFor="mount-folder-input" className="block text-xs font-medium mb-1">
                      {t('storage.mountFolderName')}
                    </label>
                    <input
                      id="mount-folder-input"
                      type="text"
                      required
                      value={mountFolder}
                      onChange={(e) => setMountFolder(e.target.value)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                    />
                    <p className="text-[11px] text-neutral-500 mt-1 font-mono">
                      {inventory?.mountBase || '/mnt/monolith'}/{mountFolder || modal.partition.name}
                    </p>
                  </div>
                  <div>
                    <label htmlFor="mount-mode-select" className="block text-xs font-medium mb-1">
                      {t('storage.accessMode')}
                    </label>
                    <select
                      id="mount-mode-select"
                      value={mountMode}
                      onChange={(e) => setMountMode(e.target.value as AccessMode)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs"
                    >
                      <option value="rw">{t('storage.readWrite')}</option>
                      <option value="ro">{t('finder.readOnly')}</option>
                    </select>
                  </div>
                  {modal.partition.uuid && (
                    <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={mountAutoMount}
                        onChange={(e) => setMountAutoMount(e.target.checked)}
                      />
                      <span>{t('storage.autoMountUuid')}</span>
                    </label>
                  )}
                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={busy || !mountFolder.trim()}
                      data-testid="confirm-mount-btn"
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('storage.mount')}
                    </button>
                  </div>
                </form>
              )}

              {/* 5. RENAME LABEL */}
              {modal.type === 'label' && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    runAction(async () => {
                      const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                        `/api/storage/partitions/${encodeURIComponent(modal.partition.name)}/label`,
                        { method: 'PATCH', body: JSON.stringify({ label: renameLabelInput.trim() }) }
                      );
                      notifyStorageChanged(res.inventory);
                      return t('storage.msgLabelUpdated', { device: modal.partition.path });
                    });
                  }}
                  className="space-y-4"
                >
                  <h3 className="text-sm font-semibold">{t('storage.renameLabelTitle', { device: modal.partition.path })}</h3>
                  <div>
                    <label htmlFor="rename-label-input" className="block text-xs font-medium mb-1">
                      {t('storage.volumeLabel')}
                    </label>
                    <input
                      id="rename-label-input"
                      type="text"
                      value={renameLabelInput}
                      onChange={(e) => setRenameLabelInput(e.target.value)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('storage.saveLabel')}
                    </button>
                  </div>
                </form>
              )}

              {/* 6. PERMISSIONS */}
              {modal.type === 'permissions' && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    runAction(async () => {
                      const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                        `/api/storage/partitions/${encodeURIComponent(modal.partition.name)}/permissions`,
                        {
                          method: 'PATCH',
                          body: JSON.stringify({
                            accessMode: permAccessMode,
                            ownerUser: permOwner.trim(),
                            dirMode: permDirMode,
                            fileMode: permFileMode,
                          }),
                        }
                      );
                      notifyStorageChanged(res.inventory);
                      return t('storage.msgPermsUpdated', { device: modal.partition.path });
                    });
                  }}
                  className="space-y-4"
                >
                  <h3 className="text-sm font-semibold">{t('storage.permsTitle', { device: modal.partition.path })}</h3>
                  <div>
                    <label htmlFor="perm-access-select" className="block text-xs font-medium mb-1">
                      {t('storage.accessMode')}
                    </label>
                    <select
                      id="perm-access-select"
                      value={permAccessMode}
                      onChange={(e) => setPermAccessMode(e.target.value as AccessMode)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs"
                    >
                      <option value="rw">{t('storage.readWrite')}</option>
                      <option value="ro">{t('finder.readOnly')}</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="perm-owner-input" className="block text-xs font-medium mb-1">
                      {t('storage.ownerLinuxUser')}
                    </label>
                    <input
                      id="perm-owner-input"
                      type="text"
                      value={permOwner}
                      onChange={(e) => setPermOwner(e.target.value)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="perm-dir-mode" className="block text-xs font-medium mb-1">
                        {t('storage.dirMode')}
                      </label>
                      <select
                        id="perm-dir-mode"
                        value={permDirMode}
                        onChange={(e) => setPermDirMode(e.target.value)}
                        className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-2 text-xs font-mono"
                      >
                        <option value="0755">0755 (rwxr-xr-x)</option>
                        <option value="0750">0750 (rwxr-x---)</option>
                        <option value="0775">0775 (rwxrwxr-x)</option>
                        <option value="0770">0770 (rwxrwx---)</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="perm-file-mode" className="block text-xs font-medium mb-1">
                        {t('storage.fileMode')}
                      </label>
                      <select
                        id="perm-file-mode"
                        value={permFileMode}
                        onChange={(e) => setPermFileMode(e.target.value)}
                        className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2.5 py-2 text-xs font-mono"
                      >
                        <option value="0644">0644 (rw-r--r--)</option>
                        <option value="0640">0640 (rw-r-----)</option>
                        <option value="0664">0664 (rw-rw-r--)</option>
                        <option value="0660">0660 (rw-rw----)</option>
                      </select>
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('storage.applyPermissions')}
                    </button>
                  </div>
                </form>
              )}

              {/* 7. DELETE PARTITION */}
              {modal.type === 'deletePart' && (
                <div className="space-y-4">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
                    <div>
                      <h3 className="text-sm font-semibold">{t('storage.deletePartTitle', { device: modal.partition.path })}</h3>
                      <p className="text-xs text-neutral-600 dark:text-neutral-400 mt-1">
                        {t('storage.deletePartDesc', {
                          device: modal.partition.path,
                          size: formatBytes(modal.partition.sizeBytes),
                        })}
                      </p>
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmChecked}
                      onChange={(e) => setConfirmChecked(e.target.checked)}
                    />
                    <span>{t('storage.understandErase')}</span>
                  </label>
                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !confirmChecked}
                      data-testid="confirm-delete-part-btn"
                      onClick={() =>
                        runAction(async () => {
                          const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                            `/api/storage/partitions/${encodeURIComponent(modal.partition.name)}`,
                            { method: 'DELETE', body: JSON.stringify({ confirm: true }) }
                          );
                          notifyStorageChanged(res.inventory);
                          return t('storage.msgPartDeleted', { device: modal.partition.path });
                        })
                      }
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('finder.delete')}
                    </button>
                  </div>
                </div>
              )}

              {/* 8. EJECT USB */}
              {modal.type === 'eject' && (
                <div className="space-y-4">
                  <h3 className="text-sm font-semibold">{t('storage.ejectUsbTitle', { device: modal.disk.path })}</h3>
                  <p className="text-xs text-neutral-600 dark:text-neutral-400">
                    {t('storage.ejectUsbDesc', { model: modal.disk.model })}
                  </p>
                  <div className="flex justify-end gap-2">
                    <button type="button" disabled={busy} onClick={() => setModal(null)} className="rounded-xl px-3.5 py-2 text-xs">
                      {t('settings.cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      data-testid="confirm-eject-btn"
                      onClick={() =>
                        runAction(async () => {
                          const res = await apiRequest<{ ok: boolean; inventory: StorageInventory }>(
                            `/api/storage/devices/${encodeURIComponent(modal.disk.name)}/eject`,
                            { method: 'POST', body: JSON.stringify({}) }
                          );
                          notifyStorageChanged(res.inventory);
                          return t('storage.msgEjected', { device: modal.disk.path });
                        })
                      }
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                    >
                      {busy ? t('storage.working') : t('storage.ejectUsb')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </section>
  );
};
