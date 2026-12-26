import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  File as FileIcon,
  Film,
  Folder,
  Globe,
  HardDrive,
  Image,
  Music,
  Plus,
  Search,
  X,
} from 'lucide-react';
import {
  MonolithAppTile,
  getAppDisplayName,
  getVisibleApps,
  type AppDefinition,
} from '../../config/apps';
import { useI18n } from '../../i18n/I18nContext';
import type {
  AppId,
  InstalledAppItem,
  SafeUser,
  SmartSearchFileHit,
} from '../../types/monolith';
import { DEFAULT_DOCK_APP_IDS } from '../../types/monolith';
import { apiRequest } from '../../utils/api';

interface LaunchpadOverlayProps {
  user: SafeUser;
  trashCount?: number;
  installedApps?: InstalledAppItem[];
  dockAppIds?: string[];
  onLaunch: (appId: AppId) => void;
  onAddToDock?: (appId: AppId) => void;
  onOpenFileResult?: (hit: SmartSearchFileHit) => void;
  onAppCreated?: (app: InstalledAppItem) => void;
  onClose: () => void;
}

export const LaunchpadOverlay: React.FC<LaunchpadOverlayProps> = ({
  user,
  trashCount = 0,
  installedApps = [],
  dockAppIds,
  onLaunch,
  onAddToDock,
  onOpenFileResult,
  onAppCreated,
  onClose,
}) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'All' | 'Files' | 'Media' | 'System'>('All');
  const [fileHits, setFileHits] = useState<SmartSearchFileHit[]>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);
  const [tileContextMenu, setTileContextMenu] = useState<{
    app: AppDefinition;
    x: number;
    y: number;
  } | null>(null);

  // + Custom App modal inside Launchpad
  const [customOpen, setCustomOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customIconUrl, setCustomIconUrl] = useState('');
  const [customError, setCustomError] = useState('');
  const [savingCustom, setSavingCustom] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);

  const activeDockSet = useMemo(
    () => new Set(dockAppIds ?? user.preferences.dockAppIds ?? DEFAULT_DOCK_APP_IDS),
    [dockAppIds, user.preferences.dockAppIds]
  );

  useEffect(() => {
    if (!customOpen) {
      inputRef.current?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (customOpen) {
          setCustomOpen(false);
        } else if (tileContextMenu) {
          setTileContextMenu(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, customOpen, tileContextMenu]);

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  // Debounced Smart Search against /api/files/search
  useEffect(() => {
    if (!isSearching) {
      setFileHits([]);
      setSearchingFiles(false);
      return;
    }

    let cancelled = false;
    setSearchingFiles(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await apiRequest<{ items: SmartSearchFileHit[] }>(
          `/api/files/search?q=${encodeURIComponent(trimmedQuery)}&limit=30`
        );
        if (!cancelled) {
          setFileHits(res.items || []);
        }
      } catch {
        if (!cancelled) setFileHits([]);
      } finally {
        if (!cancelled) setSearchingFiles(false);
      }
    }, 160);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isSearching, trimmedQuery]);

  const allVisibleApps = useMemo(
    () => getVisibleApps(user.role, installedApps),
    [user.role, installedApps]
  );

  const apps = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    return allVisibleApps.filter((app) => {
      // Mutual exclusion when browsing normally: only show apps NOT on the Dock
      if (!isSearching && activeDockSet.has(app.id)) {
        return false;
      }
      if (!isSearching && category !== 'All' && app.category !== category) {
        return false;
      }
      if (q) {
        const displayName = getAppDisplayName(app.id, t, installedApps).toLowerCase();
        return (
          displayName.includes(q) ||
          app.name.toLowerCase().includes(q) ||
          app.description.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [allVisibleApps, isSearching, activeDockSet, category, trimmedQuery, t, installedApps]);

  const categories = [
    { id: 'All' as const, label: t('launchpad.all') },
    { id: 'Files' as const, label: t('launchpad.files') },
    { id: 'Media' as const, label: t('launchpad.media') },
    { id: 'System' as const, label: t('launchpad.system') },
  ];

  const renderFileHitIcon = (hit: SmartSearchFileHit) => {
    if (hit.isDir) return <Folder className="w-4 h-4 text-neutral-700 dark:text-neutral-200 shrink-0" />;
    if (hit.category === 'image') return <Image className="w-4 h-4 text-neutral-600 dark:text-neutral-300 shrink-0" />;
    if (hit.category === 'video') return <Film className="w-4 h-4 text-neutral-600 dark:text-neutral-300 shrink-0" />;
    if (hit.category === 'audio') return <Music className="w-4 h-4 text-neutral-600 dark:text-neutral-300 shrink-0" />;
    return <FileIcon className="w-4 h-4 text-neutral-500 dark:text-neutral-400 shrink-0" />;
  };

  const handleCreateCustomApp = async (e: React.FormEvent) => {
    e.preventDefault();
    setCustomError('');
    setSavingCustom(true);
    try {
      const res = await apiRequest<{ app: InstalledAppItem }>('/api/apps/webapp', {
        method: 'POST',
        body: JSON.stringify({
          name: customName.trim(),
          targetUrl: customUrl.trim(),
          iconUrl: customIconUrl.trim(),
          category: 'Web Apps',
        }),
      });
      setCustomOpen(false);
      setCustomName('');
      setCustomUrl('');
      setCustomIconUrl('');
      onAppCreated?.(res.app);
    } catch (err: unknown) {
      setCustomError((err as Error).message || 'Failed to add custom web application.');
    } finally {
      setSavingCustom(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16 }}
      role="dialog"
      aria-label={t('shell.appLauncher')}
      className="fixed inset-0 z-[1000] flex flex-col items-center bg-neutral-100/85 dark:bg-neutral-950/90 monolith-glass px-6 pt-12 pb-28"
      onClick={(e) => {
        if (tileContextMenu) {
          setTileContextMenu(null);
          return;
        }
        if (e.target === e.currentTarget && !customOpen) onClose();
      }}
    >
      {/* Top Search & Action Bar */}
      <div className="w-full max-w-2xl flex items-center justify-between gap-2.5 mb-5">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-neutral-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={inputRef}
            type="search"
            data-testid="launchpad-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('launchpad.searchFilesPlaceholder')}
            aria-label={t('launchpad.searchFilesPlaceholder')}
            className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white/95 dark:bg-neutral-900/95 pl-10 pr-4 py-2.5 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
          />
        </div>
        <button
          type="button"
          data-testid="launchpad-custom-app-btn"
          onClick={() => {
            setCustomError('');
            setCustomOpen(true);
          }}
          className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white/90 dark:bg-neutral-900/90 px-3.5 text-xs font-medium text-neutral-900 dark:text-neutral-100 hover:bg-neutral-200/70 dark:hover:bg-neutral-800 whitespace-nowrap shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{t('launchpad.customApp')}</span>
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('launchpad.close')}
          className="flex h-10 w-10 items-center justify-center rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white/85 dark:bg-neutral-900/85 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-200 dark:hover:bg-neutral-800 shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Category Switcher (hidden during Smart Search to keep search results clean) */}
      {!isSearching && (
        <div className="flex items-center gap-1 p-1 rounded-xl bg-neutral-200/80 dark:bg-neutral-900/90 border border-neutral-300/70 dark:border-neutral-800 mb-8">
          {categories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCategory(cat.id)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                category === cat.id
                  ? 'bg-white dark:bg-neutral-800 text-neutral-950 dark:text-white shadow-sm'
                  : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white'
              }`}
            >
              {cat.label}
            </button>
          ))}
        </div>
      )}

      {/* Results / Launcher Grid */}
      <div className="w-full max-w-4xl flex-1 min-h-0 overflow-y-auto py-2 space-y-6">
        {isSearching ? (
          <>
            {/* Grouped Section 1: Matching Applications */}
            {apps.length > 0 && (
              <section className="space-y-3" aria-label={t('launchpad.appsSection')}>
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400 px-1">
                  {t('launchpad.appsSection')}
                </h2>
                <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-4">
                  {apps.map((app) => {
                    const label = getAppDisplayName(app.id, t, installedApps);
                    const inDock = activeDockSet.has(app.id);
                    return (
                      <button
                        key={app.id}
                        type="button"
                        data-testid={`launchpad-app-${app.id}`}
                        onClick={() => {
                          onLaunch(app.id);
                          onClose();
                        }}
                        className="group flex flex-col items-center gap-2 rounded-2xl border border-transparent hover:border-neutral-300/70 dark:hover:border-neutral-700/70 hover:bg-white/60 dark:hover:bg-neutral-900/60 p-3 text-center transition-colors"
                      >
                        <MonolithAppTile app={app} size="md" trashFull={app.id === 'trash' && trashCount > 0} />
                        <span className="text-xs font-medium text-neutral-900 dark:text-neutral-100 line-clamp-1">
                          {label}
                        </span>
                        <span className="text-[10px] text-neutral-500 dark:text-neutral-400">
                          {inDock ? t('launchpad.inDock') : t('launchpad.inLauncher')}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Grouped Section 2: Smart Search Files & Folders */}
            <section className="space-y-2.5" aria-label={t('launchpad.filesSection')}>
              <div className="flex items-center justify-between px-1">
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">
                  {t('launchpad.filesSection')}
                </h2>
                {searchingFiles && (
                  <span className="text-[11px] text-neutral-400">{t('preview.loading')}</span>
                )}
              </div>

              {fileHits.length > 0 && (
                <div
                  data-testid="smart-search-files-list"
                  className="divide-y divide-neutral-200/80 dark:divide-neutral-800/80 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-neutral-900/90 overflow-hidden"
                >
                  {fileHits.map((hit) => (
                    <button
                      key={`${hit.scope}:${hit.diskId || ''}:${hit.relPath}`}
                      type="button"
                      data-testid={`smart-search-hit-${hit.name}`}
                      onClick={() => {
                        onOpenFileResult?.(hit);
                        onClose();
                      }}
                      className="w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800/80 transition-colors"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {renderFileHitIcon(hit)}
                        <div className="min-w-0">
                          <p className="font-medium text-neutral-900 dark:text-neutral-100 truncate">
                            {hit.name}
                          </p>
                          <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                            {hit.virtualPath}
                          </p>
                        </div>
                      </div>
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-neutral-500 shrink-0">
                        {hit.scope === 'disk' && <HardDrive className="w-3 h-3" />}
                        <span>{hit.isDir ? t('finder.folderKind') : t('finder.fileKind')}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {apps.length === 0 && !searchingFiles && fileHits.length === 0 && (
                <div className="py-10 text-center text-sm text-neutral-500 dark:text-neutral-400">
                  {t('launchpad.noResults')}
                </div>
              )}
            </section>
          </>
        ) : (
          /* Normal Launcher Mode: Mutually Exclusive (Apps NOT on Dock) */
          <div data-testid="launchpad-apps-grid" className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-6 sm:gap-8">
            {apps.map((app) => {
              const label = getAppDisplayName(app.id, t, installedApps);
              return (
                <div key={app.id} className="relative flex flex-col items-center">
                  <button
                    type="button"
                    draggable={Boolean(onAddToDock)}
                    onDragStart={(e) => {
                      e.dataTransfer.setData('application/x-monolith-app', app.id);
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onContextMenu={(e) => {
                      if (!onAddToDock) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setTileContextMenu({
                        app,
                        x: Math.min(e.clientX, window.innerWidth - 190),
                        y: Math.min(e.clientY, window.innerHeight - 120),
                      });
                    }}
                    data-testid={`launchpad-app-${app.id}`}
                    onClick={() => {
                      onLaunch(app.id);
                      onClose();
                    }}
                    className="group flex flex-col items-center gap-2.5 rounded-2xl p-3 text-center transition-transform hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 dark:focus-visible:ring-white cursor-pointer"
                  >
                    <div className="transition-transform duration-150 group-hover:scale-105">
                      <MonolithAppTile app={app} size="lg" trashFull={app.id === 'trash' && trashCount > 0} />
                    </div>
                    <span className="text-xs font-medium text-neutral-900 dark:text-neutral-100 line-clamp-2 max-w-[110px]">
                      {label}
                    </span>
                  </button>
                </div>
              );
            })}
            {apps.length === 0 && (
              <div className="col-span-full py-12 text-center text-sm text-neutral-500 dark:text-neutral-400">
                {t('launchpad.empty')}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Launcher Tile Context Menu (Open / Add to Dock) */}
      {tileContextMenu && (
        <div
          style={{ left: tileContextMenu.x, top: tileContextMenu.y }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-[1100] w-44 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white/95 dark:bg-neutral-900/95 monolith-glass p-1.5 shadow-2xl text-xs"
        >
          <button
            type="button"
            onClick={() => {
              onLaunch(tileContextMenu.app.id);
              setTileContextMenu(null);
              onClose();
            }}
            className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
          >
            {t('dock.open')}
          </button>
          {onAddToDock && (
            <button
              type="button"
              data-testid={`launcher-add-to-dock-${tileContextMenu.app.id}`}
              onClick={() => {
                onAddToDock(tileContextMenu.app.id);
                setTileContextMenu(null);
              }}
              className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-neutral-900 hover:text-white dark:hover:bg-white dark:hover:text-neutral-950"
            >
              {t('dock.addToDock')}
            </button>
          )}
        </div>
      )}

      {/* + Custom App Creation Modal */}
      {customOpen && (
        <div
          className="fixed inset-0 z-[1150] flex items-center justify-center bg-black/55 p-4"
          onClick={() => setCustomOpen(false)}
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateCustomApp}
            data-testid="launchpad-custom-webapp-modal"
            className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-4 text-xs text-neutral-900 dark:text-neutral-100"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-neutral-600 dark:text-neutral-300" />
                <h3 className="text-sm font-semibold">{t('appCenter.customWebApp')}</h3>
              </div>
              <button type="button" onClick={() => setCustomOpen(false)} className="p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            {customError && (
              <div role="alert" className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-800 px-3 py-2 text-xs">
                {customError}
              </div>
            )}

            <div>
              <label className="block font-medium mb-1">{t('appCenter.customName')}</label>
              <input
                type="text"
                required
                maxLength={80}
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="Home Assistant / Grafana"
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
              />
            </div>

            <div>
              <label className="block font-medium mb-1">{t('appCenter.customUrl')}</label>
              <input
                type="url"
                required
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder="http://192.168.1.50:8123"
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
              />
            </div>

            <div>
              <label className="block font-medium mb-1">{t('appCenter.customIconUrl')}</label>
              <input
                type="url"
                value={customIconUrl}
                onChange={(e) => setCustomIconUrl(e.target.value)}
                placeholder="https://..."
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCustomOpen(false)}
                className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium"
              >
                {t('settings.cancel')}
              </button>
              <button
                type="submit"
                disabled={savingCustom || !customName.trim() || !customUrl.trim()}
                className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
              >
                {savingCustom ? t('settings.saving') : t('appCenter.customCreate')}
              </button>
            </div>
          </form>
        </div>
      )}
    </motion.div>
  );
};
