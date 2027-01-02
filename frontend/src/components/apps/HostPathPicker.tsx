import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderOpen } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { DiskPartitionInfo } from '../../types/monolith';
import { apiRequest } from '../../utils/api';
import { FolderPicker } from './FolderPicker';

const HOME = '/DATA';

interface HostPathPickerProps {
  /** Folder di perangkat, mis. /DATA/Media. Kosong = folder otomatis aplikasi. */
  value: string;
  onChange: (hostPath: string) => void;
}

/** Memilih folder untuk volume Docker tanpa mengetik alamatnya. */
export const HostPathPicker: React.FC<HostPathPickerProps> = ({ value, onChange }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [disks, setDisks] = useState<DiskPartitionInfo[]>([]);
  const [location, setLocation] = useState('personal');
  const [path, setPath] = useState('');

  useEffect(() => {
    if (!open) return;
    apiRequest<{ disks: DiskPartitionInfo[] }>('/api/files/disks')
      .then((res) => setDisks(res.disks || []))
      .catch(() => {});
  }, [open]);

  const start = () => {
    const inHome = value === HOME || value.startsWith(`${HOME}/`);
    setLocation('personal');
    setPath(inHome ? value.slice(HOME.length + 1) : '');
    setOpen(true);
  };

  const choose = () => {
    const root = location === 'personal' ? HOME : disks.find((d) => `disk:${d.id}` === location)?.mountPoint;
    if (!root) return;
    onChange(path ? `${root}/${path}` : root);
    setOpen(false);
  };

  return (
    <>
      <button
        type="button"
        data-testid="host-path-choose"
        title={value}
        onClick={start}
        className="flex w-full min-w-0 items-center gap-2 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 text-left font-mono text-xs"
      >
        <FolderOpen className="w-3.5 h-3.5 shrink-0" />
        <span className={`truncate flex-1 ${value ? '' : 'opacity-60'}`}>{value || t('apps.autoFolder')}</span>
        <span className="shrink-0 font-sans text-[11px] text-[var(--color-accent)]">{t('apps.chooseFolder')}</span>
      </button>
      {open &&
        createPortal(
          <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100">
            <div role="dialog" aria-modal="true" className="w-full max-w-md space-y-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl">
              <FolderPicker
                homeLabel="Home"
                disks={disks}
                location={location}
                path={path}
                onChange={(nextLocation, nextPath) => {
                  setLocation(nextLocation);
                  setPath(nextPath);
                }}
                allowCreate
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setOpen(false)} className="rounded-lg px-3 py-1.5 text-xs">
                  {t('settings.cancel')}
                </button>
                <button type="button" data-testid="host-path-use" onClick={choose} className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium">
                  {t('apps.useFolder')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
