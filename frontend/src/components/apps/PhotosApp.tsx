import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Image as ImageIcon,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { DownloadActivityPayload, FileEntry } from '../../types/monolith';
import { useMediaRefresh } from '../../hooks/useMediaRefresh';
import { apiRequest, getFileStreamUrl, getFileThumbUrl } from '../../utils/api';
import { formatBytes } from '../../utils/format';
import { MediaThumb } from '../../utils/MediaThumb';
import { setFileClipboard } from '../../utils/fileClipboard';
import { uploadWallpaper } from '../../utils/wallpaperUpload';
import type { UserPreferences } from '../../types/monolith';
import { PopupMenu } from './PopupMenu';

interface PhotosAppProps {
  launchContext?: {
    mediaMode?: 'gallery' | 'viewer';
    mediaEntry?: FileEntry;
    mediaPlaylist?: FileEntry[];
    requestNonce?: number;
  };
  onRecordDownload?: (payload: DownloadActivityPayload) => void;
  currentUserId?: string;
  onUpdatePreferences?: (preferences: UserPreferences) => void | Promise<void>;
}

function getEntryKey(entry: FileEntry): string {
  return `${entry.scope}:${entry.diskId || 'home'}:${entry.ownerUserId || 'self'}:${entry.relPath}`;
}

function getMediaTimestampMs(entry: FileEntry): number {
  const raw = entry.takenAt || entry.createdAt || entry.modifiedAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getLocalDayKey(isoDate: string): string {
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const PhotosApp: React.FC<PhotosAppProps> = ({ launchContext, onRecordDownload, currentUserId, onUpdatePreferences }) => {
  const { t, formatRelativeTime, formatTimelineDate } = useI18n();
  const isViewerOnly = launchContext?.mediaMode === 'viewer' && Boolean(launchContext.mediaEntry);

  const [photos, setPhotos] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(!isViewerOnly);
  const [search, setSearch] = useState('');
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [viewerIdx, setViewerIdx] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);

  // The gallery is unmounted while a photo is open, so keep its scroll position.
  const galleryRef = useRef<HTMLDivElement>(null);
  const galleryScroll = useRef(0);

  useLayoutEffect(() => {
    if (activeIdx === null && galleryRef.current) galleryRef.current.scrollTop = galleryScroll.current;
  }, [activeIdx]);

  const viewerPlaylist = useMemo<FileEntry[]>(() => {
    if (!isViewerOnly || !launchContext?.mediaEntry) return [];
    const list =
      launchContext.mediaPlaylist && launchContext.mediaPlaylist.length > 0
        ? launchContext.mediaPlaylist
        : [launchContext.mediaEntry];
    return list;
  }, [isViewerOnly, launchContext?.mediaEntry, launchContext?.mediaPlaylist]);

  useEffect(() => {
    if (!isViewerOnly || !launchContext?.mediaEntry) return;
    const targetKey = getEntryKey(launchContext.mediaEntry);
    const idx = viewerPlaylist.findIndex((p) => getEntryKey(p) === targetKey);
    setViewerIdx(idx >= 0 ? idx : 0);
    setZoom(1);
    setDimensions(null);
  }, [isViewerOnly, launchContext?.mediaEntry, launchContext?.requestNonce, viewerPlaylist]);

  useEffect(() => {
    if (isViewerOnly) {
      setLoading(false);
      return;
    }
    setLoading(true);
    apiRequest<{ items: FileEntry[] }>('/api/files/media?category=image')
      .then((res) => setPhotos(res.items || []))
      .finally(() => setLoading(false));
  }, [isViewerOnly]);

  useMediaRefresh('image', isViewerOnly, setPhotos);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    const list = photos.filter((p) => (query ? p.name.toLowerCase().includes(query) : true));
    return [...list].sort((a, b) => {
      const diff = getMediaTimestampMs(b) - getMediaTimestampMs(a);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }, [photos, search]);

  const dateGroups = useMemo(() => {
    const groups: Array<{
      dayKey: string;
      label: string;
      entries: Array<{ photo: FileEntry; globalIndex: number }>;
    }> = [];
    const indexByDay = new Map<string, number>();

    filtered.forEach((photo, idx) => {
      const dateIso = photo.takenAt || photo.createdAt || photo.modifiedAt;
      const dayKey = getLocalDayKey(dateIso);
      const existingGroupIdx = indexByDay.get(dayKey);
      if (existingGroupIdx !== undefined) {
        groups[existingGroupIdx].entries.push({ photo, globalIndex: idx });
      } else {
        indexByDay.set(dayKey, groups.length);
        groups.push({
          dayKey,
          label: formatTimelineDate(dateIso),
          entries: [{ photo, globalIndex: idx }],
        });
      }
    });

    return groups;
  }, [filtered, formatTimelineDate]);

  const activeList = isViewerOnly ? viewerPlaylist : filtered;
  const currentIndex = isViewerOnly ? viewerIdx : activeIdx;
  const activePhoto = currentIndex !== null ? activeList[currentIndex] || null : null;

  useEffect(() => {
    setDimensions(null);
    setZoom(1);
  }, [currentIndex, isViewerOnly]);

  const stepPhoto = useCallback(
    (delta: number) => {
      if (isViewerOnly) {
        setViewerIdx((i) => Math.max(0, Math.min(viewerPlaylist.length - 1, i + delta)));
      } else {
        setActiveIdx((i) => {
          if (i === null) return null;
          return Math.max(0, Math.min(filtered.length - 1, i + delta));
        });
      }
    },
    [isViewerOnly, viewerPlaylist.length, filtered.length]
  );

  const [menu, setMenu] = useState<{ x: number; y: number; photo: FileEntry } | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const openPhotoMenu = (e: React.MouseEvent, photo: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, photo });
  };

  const setAsWallpaper = async (photo: FileEntry) => {
    try {
      const preferences = await uploadWallpaper(photo);
      await onUpdatePreferences?.(preferences);
      setNotice(t('finder.wallpaperSet'));
    } catch (err: unknown) {
      setNotice((err as Error).message);
    }
  };

  const menuLayer = (
    <>
      {menu && (
        <PopupMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            {
              label: t('finder.copy'),
              testId: 'photo-menu-copy',
              // Tempel di File Manager tidak bisa mengambil berkas milik akun lain.
              disabled: Boolean(menu.photo.ownerUserId && menu.photo.ownerUserId !== currentUserId),
              onSelect: () => setFileClipboard({ scope: menu.photo.scope, diskId: menu.photo.diskId, items: [menu.photo.relPath] }),
            },
            { label: t('finder.setWallpaper'), testId: 'photo-menu-wallpaper', onSelect: () => void setAsWallpaper(menu.photo) },
          ]}
        />
      )}
      {notice && (
        <div role="status" className="pointer-events-none absolute bottom-3 left-1/2 z-20 -translate-x-1/2 rounded-lg bg-neutral-900/90 px-3 py-1.5 text-xs text-white shadow-xl">
          {notice}
        </div>
      )}
    </>
  );

  const adjustZoom = (delta: number) => {
    setZoom((z) => Math.round(Math.max(0.5, Math.min(3, z + delta)) * 100) / 100);
  };

  if (activePhoto && currentIndex !== null) {
    const photoUrl = getFileStreamUrl({
      scope: activePhoto.scope,
      diskId: activePhoto.diskId,
      relPath: activePhoto.relPath,
      ownerUserId: activePhoto.ownerUserId,
    });
    const downloadUrl = getFileStreamUrl({
      scope: activePhoto.scope,
      diskId: activePhoto.diskId,
      relPath: activePhoto.relPath,
      ownerUserId: activePhoto.ownerUserId,
      download: true,
    });
    const displayDate = activePhoto.takenAt || activePhoto.createdAt || activePhoto.modifiedAt;

    return (
      <div
        data-testid={isViewerOnly ? 'photos-direct-viewer' : 'photos-inline-viewer'}
        className="relative flex h-full w-full flex-col bg-neutral-950 text-white overflow-hidden"
      >
        {menuLayer}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5 shrink-0">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{activePhoto.name}</p>
            <p className="text-[11px] text-neutral-400 tabular-nums truncate">
              {dimensions ? `${dimensions.w} × ${dimensions.h} px · ` : ''}
              {formatBytes(activePhoto.sizeBytes)} · {formatTimelineDate(displayDate)} ({formatRelativeTime(displayDate)})
            </p>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              aria-label={t('photos.zoomOut')}
              title={t('photos.zoomOut')}
              disabled={zoom <= 0.5}
              onClick={() => adjustZoom(-0.25)}
              className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/10 disabled:opacity-35"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <button
              type="button"
              aria-label={t('photos.resetZoom')}
              title={t('photos.resetZoom')}
              onClick={() => setZoom(1)}
              className="rounded-lg px-2 py-1 text-[11px] font-mono tabular-nums text-neutral-200 hover:bg-white/10"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              aria-label={t('photos.zoomIn')}
              title={t('photos.zoomIn')}
              disabled={zoom >= 3}
              onClick={() => adjustZoom(0.25)}
              className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/10 disabled:opacity-35"
            >
              <ZoomIn className="w-4 h-4" />
            </button>

            <a
              href={downloadUrl}
              download={activePhoto.name}
              aria-label="Download photo"
              onClick={() =>
                onRecordDownload?.({
                  name: activePhoto.name,
                  scope: activePhoto.scope,
                  diskId: activePhoto.diskId,
                  diskLabel: activePhoto.diskLabel,
                  relPath: activePhoto.relPath,
                  sizeBytes: activePhoto.sizeBytes,
                })
              }
              className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/10"
            >
              <Download className="w-4 h-4" />
            </a>

            {!isViewerOnly && (
              <button
                type="button"
                onClick={() => setActiveIdx(null)}
                aria-label={t('photos.close')}
                title={t('photos.close')}
                className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/10"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        <div
          data-testid="photos-preview"
          onContextMenu={(e) => openPhotoMenu(e, activePhoto)}
          className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden bg-black"
        >
          <button
            type="button"
            aria-label="Previous photo"
            disabled={currentIndex === 0}
            onClick={() => stepPhoto(-1)}
            className="absolute left-3 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-black/60 border border-white/15 text-white hover:bg-black/85 disabled:opacity-30"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>

          <div className="h-full w-full overflow-auto monolith-scrollbar flex items-center justify-center p-4">
            <img
              src={photoUrl}
              alt={activePhoto.name}
              referrerPolicy="no-referrer"
              onLoad={(e) => {
                const img = e.currentTarget;
                setDimensions({ w: img.naturalWidth, h: img.naturalHeight });
              }}
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: 'center center',
              }}
              className="max-h-full max-w-full object-contain rounded-lg transition-transform duration-150 select-none"
            />
          </div>

          <button
            type="button"
            aria-label="Next photo"
            disabled={currentIndex >= activeList.length - 1}
            onClick={() => stepPhoto(1)}
            className="absolute right-3 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-black/60 border border-white/15 text-white hover:bg-black/85 disabled:opacity-30"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full w-full flex-col bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
      {menuLayer}
      <div className="flex items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 px-4 py-3 shrink-0">
        <div className="relative flex-1 max-w-xs">
          <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            data-testid="photos-search-input"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setActiveIdx(null);
            }}
            placeholder={t('photos.searchPlaceholder')}
            aria-label={t('photos.searchPlaceholder')}
            className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 pl-8 pr-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-accent dark:focus:ring-accent"
          />
        </div>

        <span data-testid="photos-items-count" className="text-xs text-neutral-500 dark:text-neutral-400 tabular-nums shrink-0">
          {t('photos.itemsCount', { count: filtered.length })}
        </span>
      </div>

      <div ref={galleryRef} className="flex-1 min-h-0 overflow-y-auto monolith-scrollbar p-4">
        {loading ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="aspect-[4/3] rounded-xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center p-8">
            <ImageIcon className="w-10 h-10 text-neutral-300 dark:text-neutral-700 mb-3" strokeWidth={1.5} />
            <p className="text-sm font-medium">{t('photos.emptyTitle')}</p>
            <p className="text-xs text-neutral-500 mt-1">{t('photos.emptyDesc')}</p>
          </div>
        ) : (
          <div className="space-y-6">
            {dateGroups.map((group) => (
              <section key={group.dayKey} className="space-y-2.5">
                <h3
                  data-testid="photos-date-header"
                  className="text-xs font-semibold tracking-wide text-neutral-600 dark:text-neutral-300 border-b border-neutral-100 dark:border-neutral-900 pb-1.5"
                >
                  {group.label}
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                  {group.entries.map(({ photo, globalIndex }) => {
                    const thumbUrl = getFileThumbUrl({
                      scope: photo.scope,
                      diskId: photo.diskId,
                      relPath: photo.relPath,
                      ownerUserId: photo.ownerUserId,
                    });
                    return (
                      <button
                        key={getEntryKey(photo)}
                        type="button"
                        aria-label={photo.name}
                        onContextMenu={(e) => openPhotoMenu(e, photo)}
                        onClick={() => {
                          galleryScroll.current = galleryRef.current?.scrollTop || 0;
                          setActiveIdx(globalIndex);
                        }}
                        className="group relative aspect-[4/3] overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent dark:focus-visible:ring-accent"
                      >
                        <MediaThumb
                          src={thumbUrl}
                          alt={photo.name}
                          fallback={<ImageIcon className="w-8 h-8" strokeWidth={1.5} />}
                        />
                        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-2.5 opacity-0 group-hover:opacity-100 transition-opacity">
                          <p className="truncate text-xs font-medium text-white">{photo.name}</p>
                          <p className="text-[10px] text-neutral-300 tabular-nums">{formatBytes(photo.sizeBytes)}</p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
