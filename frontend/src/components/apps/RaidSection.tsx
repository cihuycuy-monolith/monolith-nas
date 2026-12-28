import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Layers, Plus, Trash2 } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { StorageInventory } from '../../types/monolith';
import { apiRequest } from '../../utils/api';

const TEXT = {
  en: {
    title: 'RAID Arrays', create: 'Create Array', none: 'No RAID arrays yet.', name: 'Array name', level: 'RAID level',
    fs: 'Filesystem', disks: 'Member disks (all data on them is erased)', noDisks: 'No unused disks available.',
    cancel: 'Cancel', confirm: 'Erase disks and create', remove: 'Delete', removing: 'Delete array', degraded: 'DEGRADED',
    healthy: 'Healthy', removeWarn: 'All data on this array will be lost.', working: 'Working…',
  },
  id: {
    title: 'Larik RAID', create: 'Buat RAID', none: 'Belum ada larik RAID.', name: 'Nama larik', level: 'Level RAID',
    fs: 'Sistem berkas', disks: 'Disk anggota (semua datanya dihapus)', noDisks: 'Tidak ada disk kosong yang tersedia.',
    cancel: 'Batal', confirm: 'Hapus disk dan buat', remove: 'Hapus', removing: 'Hapus larik', degraded: 'RUSAK SEBAGIAN',
    healthy: 'Sehat', removeWarn: 'Semua data di larik ini akan hilang.', working: 'Memproses…',
  },
};

const MINIMUM: Record<number, number> = { 0: 2, 1: 2, 5: 3, 10: 4 };

const card = 'rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-2.5';
const field = 'w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs';
const primary = 'inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-45';
const secondary = 'inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-45';

export const RaidSection: React.FC<{ inventory: StorageInventory; onChanged: (next: StorageInventory) => void }> = ({ inventory, onChanged }) => {
  const { language } = useI18n();
  const text = language.startsWith('id') ? TEXT.id : TEXT.en;
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState('');
  const [name, setName] = useState('raid1');
  const [level, setLevel] = useState(1);
  const [fsType, setFsType] = useState('ext4');
  const [devices, setDevices] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!inventory.raidAvailable) return null;
  const eligible = inventory.disks.filter(
    (d) => d.canCreatePartitionTable && !d.hasMountedPartitions && d.deviceTypeLabel.indexOf('array') < 0
  );

  const send = async (path: string, method: string, body: object) => {
    setBusy(true);
    setError('');
    try {
      const res = await apiRequest<{ inventory: StorageInventory }>(path, { method, body: JSON.stringify(body) });
      onChanged(res.inventory);
      setCreating(false);
      setDeleting('');
      setDevices([]);
    } catch (err: unknown) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    if (busy) return;
    setCreating(false);
    setDeleting('');
    setError('');
  };

  return (
    <div className={card} data-testid="raid-section">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500">{text.title}</p>
        <button type="button" className={secondary} data-testid="raid-create-btn" onClick={() => setCreating(true)}>
          <Plus className="w-3.5 h-3.5" />
          <span>{text.create}</span>
        </button>
      </div>
      {(inventory.raid || []).length === 0 && <p className="text-xs text-neutral-500">{text.none}</p>}
      {(inventory.raid || []).map((array) => (
        <div key={array.name} className="flex items-center justify-between gap-3 rounded-xl border border-neutral-200 dark:border-neutral-800 px-3 py-2 text-xs">
          <div className="flex items-center gap-2.5 min-w-0">
            <Layers className="w-4 h-4 shrink-0" />
            <div className="min-w-0">
              <p className="font-mono font-medium truncate">/dev/{array.name} · {array.level.toUpperCase()}</p>
              <p className="text-[11px] text-neutral-500 truncate">
                {array.members.join(', ')} · {array.degraded > 0 ? text.degraded : text.healthy}
                {array.action && array.action !== 'idle' ? ` · ${array.action} ${array.progress}%` : ''}
              </p>
            </div>
          </div>
          <button type="button" className={secondary} onClick={() => setDeleting(array.name)}>
            <Trash2 className="w-3.5 h-3.5" />
            <span>{text.remove}</span>
          </button>
        </div>
      ))}

      {(creating || deleting) &&
        createPortal(
          <div className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100" onClick={close}>
            <div
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-5 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto monolith-scrollbar"
            >
              <h3 className="text-sm font-semibold">{creating ? text.create : `${text.removing} /dev/${deleting}`}</h3>
              {error && <div role="alert" className="rounded-xl border border-neutral-400 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3 py-2 text-xs">{error}</div>}
              {creating ? (
                <div className="space-y-3 text-xs">
                  <label className="block space-y-1">
                    <span>{text.name}</span>
                    <input className={field} value={name} maxLength={12} onChange={(e) => setName(e.target.value)} />
                  </label>
                  <label className="block space-y-1">
                    <span>{text.level}</span>
                    <select className={field} value={level} onChange={(e) => setLevel(Number(e.target.value))}>
                      {[0, 1, 5, 10].map((l) => (
                        <option key={l} value={l}>RAID {l} (min. {MINIMUM[l]})</option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-1">
                    <span>{text.fs}</span>
                    <select className={field} value={fsType} onChange={(e) => setFsType(e.target.value)}>
                      {['ext4', 'btrfs', 'xfs'].filter((f) => inventory.capabilities.filesystems.find((c) => c.id === f)?.supported).map((f) => (
                        <option key={f} value={f}>{f}</option>
                      ))}
                    </select>
                  </label>
                  <div className="space-y-1">
                    <span>{text.disks}</span>
                    {eligible.length === 0 && <p className="text-neutral-500">{text.noDisks}</p>}
                    {eligible.map((disk) => (
                      <label key={disk.name} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={devices.includes(disk.name)}
                          onChange={(e) => setDevices(e.target.checked ? [...devices, disk.name] : devices.filter((d) => d !== disk.name))}
                        />
                        <span className="font-mono">{disk.path} · {disk.model} · {(disk.sizeBytes / 1e9).toFixed(1)} GB</span>
                      </label>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-xs">{text.removeWarn}</p>
              )}
              <div className="flex justify-end gap-2">
                <button type="button" className={secondary} disabled={busy} onClick={close}>{text.cancel}</button>
                <button
                  type="button"
                  className={primary}
                  data-testid="raid-confirm-btn"
                  disabled={busy || (creating && devices.length < MINIMUM[level])}
                  onClick={() =>
                    void (creating
                      ? send('/api/storage/raid', 'POST', { confirm: true, name: name.trim(), level, fsType, devices })
                      : send(`/api/storage/raid/${encodeURIComponent(deleting)}`, 'DELETE', { confirm: true }))
                  }
                >
                  {busy ? text.working : creating ? text.confirm : text.remove}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
