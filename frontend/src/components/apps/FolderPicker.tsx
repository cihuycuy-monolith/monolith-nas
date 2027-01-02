import React, { useEffect, useState } from 'react';
import { ChevronRight, Folder, FolderPlus, HardDrive, Home } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { DiskPartitionInfo, FileEntry } from '../../types/monolith';
import { apiRequest } from '../../utils/api';

interface FolderPickerProps {
  homeLabel: string;
  disks: DiskPartitionInfo[];
  /** "personal" or "disk:<id>" */
  location: string;
  path: string;
  onChange: (location: string, path: string) => void;
  /** Folders in this location that cannot be chosen (the items being moved). */
  excluded?: { location: string; paths: string[] };
  /** Show a button that makes a new folder inside the current one. */
  allowCreate?: boolean;
}

/** Lets the user walk the folder tree and pick a destination without typing a path. */
export const FolderPicker: React.FC<FolderPickerProps> = ({ homeLabel, disks, location, path, onChange, excluded, allowCreate }) => {
  const { t } = useI18n();
  const [folders, setFolders] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setFolders([]);
    const query = new URLSearchParams({ scope: 'personal', path, filter: 'folders', limit: '500' });
    if (location.startsWith('disk:')) {
      query.set('scope', 'disk');
      query.set('diskId', location.slice(5));
    }
    apiRequest<{ items: FileEntry[] }>(`/api/files/list?${query.toString()}`)
      .then((res) => !cancelled && setFolders(res.items.filter((item) => item.isDir)))
      .catch((err: unknown) => !cancelled && setError((err as Error).message || 'Failed to load directory.'))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [location, path]);

  const [newName, setNewName] = useState<string | null>(null);

  const createFolder = async () => {
    const name = (newName || '').trim();
    if (!name) return;
    const disk = location.startsWith('disk:');
    try {
      await apiRequest('/api/files/folder', {
        method: 'POST',
        body: JSON.stringify({ scope: disk ? 'disk' : 'personal', diskId: disk ? location.slice(5) : undefined, parentPath: path, name }),
      });
      setNewName(null);
      setError('');
      onChange(location, path ? `${path}/${name}` : name);
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const blocked = (relPath: string) =>
    excluded?.location === location && excluded.paths.some((p) => relPath === p || relPath.startsWith(`${p}/`));
  const parts = path ? path.split('/') : [];
  const places = [
    { key: 'personal', label: homeLabel, icon: Home },
    ...disks.map((d) => ({ key: `disk:${d.id}`, label: d.label, icon: HardDrive })),
  ];
  const rootLabel = places.find((p) => p.key === location)?.label || homeLabel;

  return (
    <div className="space-y-2" data-testid="folder-picker">
      <p className="text-xs text-neutral-500">{t('finder.destinationLocation')}</p>
      {places.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {places.map((place) => {
            const Icon = place.icon;
            return (
              <button
                key={place.key}
                type="button"
                aria-pressed={location === place.key}
                onClick={() => onChange(place.key, '')}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                  location === place.key
                    ? 'monolith-accent'
                    : 'border-neutral-300 dark:border-neutral-700'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {place.label}
              </button>
            );
          })}
        </div>
      )}
      <div className="overflow-hidden rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950">
        <nav className="flex flex-wrap items-center gap-0.5 border-b border-neutral-200 dark:border-neutral-800 px-2.5 py-1.5 text-xs">
          <button type="button" onClick={() => onChange(location, '')} className="rounded px-1 py-0.5 font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800">
            {rootLabel}
          </button>
          {parts.map((part, index) => (
            <React.Fragment key={index}>
              <ChevronRight className="w-3 h-3 text-neutral-400" />
              <button
                type="button"
                onClick={() => onChange(location, parts.slice(0, index + 1).join('/'))}
                className="rounded px-1 py-0.5 font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                {part}
              </button>
            </React.Fragment>
          ))}
        </nav>
        <div className="h-48 overflow-y-auto monolith-scrollbar py-1">
          {error && <p role="alert" className="px-3 py-2 text-xs">{error}</p>}
          {!loading && !error && folders.length === 0 && <p className="px-3 py-2 text-xs text-neutral-500">{t('finder.noSubfolders')}</p>}
          {folders.map((folder) => (
            <button
              key={folder.relPath}
              type="button"
              data-testid={`picker-folder-${folder.name}`}
              disabled={blocked(folder.relPath)}
              onClick={() => onChange(location, folder.relPath)}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40"
            >
              <Folder className="w-4 h-4 shrink-0 text-neutral-500" />
              <span className="truncate flex-1">{folder.name}</span>
              <ChevronRight className="w-3 h-3 shrink-0 text-neutral-400" />
            </button>
          ))}
        </div>
      </div>
      {allowCreate &&
        (newName === null ? (
          <button type="button" data-testid="picker-new-folder" onClick={() => setNewName('')} className="monolith-btn inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs">
            <FolderPlus className="w-3.5 h-3.5" />
            {t('finder.newFolder')}
          </button>
        ) : (
          <div className="flex gap-2">
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                // Enter tidak boleh ikut mengirim formulir salin/pindah.
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void createFolder();
                } else if (e.key === 'Escape') setNewName(null);
              }}
              aria-label={t('finder.folderName')}
              placeholder={t('finder.folderName')}
              className="min-w-0 flex-1 rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-2.5 py-1 text-xs"
            />
            <button type="button" data-testid="picker-create-folder" onClick={() => void createFolder()} className="monolith-accent rounded-lg border px-3 py-1 text-xs">
              {t('finder.create')}
            </button>
          </div>
        ))}
    </div>
  );
};
