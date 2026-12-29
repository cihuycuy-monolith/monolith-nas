import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Captions,
  ChevronLeft,
  ChevronRight,
  Film,
  Maximize,
  Pause,
  Play,
  Search,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { FileEntry } from '../../types/monolith';
import { apiRequest, getFileStreamUrl } from '../../utils/api';
import { formatDuration } from '../../utils/format';

interface VideosAppProps {
  launchContext?: {
    mediaMode?: 'gallery' | 'viewer';
    mediaEntry?: FileEntry;
    mediaPlaylist?: FileEntry[];
    requestNonce?: number;
  };
}

interface SubtitleTrack {
  id: string;
  label: string;
  lang: string;
}

const videoFrameCache = new Map<string, string>();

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

const VideoThumbnail: React.FC<{ streamUrl: string; title: string }> = ({ streamUrl, title }) => {
  const [thumbDataUrl, setThumbDataUrl] = useState<string | null>(() => videoFrameCache.get(streamUrl) || null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const cached = videoFrameCache.get(streamUrl);
    if (cached) {
      setThumbDataUrl(cached);
      return;
    }

    let cancelled = false;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const cleanup = () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
    };

    const handleLoadedMetadata = () => {
      if (cancelled) return;
      const targetSec =
        Number.isFinite(video.duration) && video.duration > 0
          ? Math.min(1.5, Math.max(0.1, video.duration * 0.15))
          : 0.1;
      try {
        video.currentTime = targetSec;
      } catch {
        setFailed(true);
        cleanup();
      }
    };

    const handleSeeked = () => {
      if (cancelled) return;
      try {
        const w = video.videoWidth || 320;
        const h = video.videoHeight || 180;
        if (w <= 0 || h <= 0) {
          setFailed(true);
          cleanup();
          return;
        }
        const canvas = document.createElement('canvas');
        const targetW = Math.min(360, w);
        const targetH = Math.max(1, Math.round((h / w) * targetW));
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, targetW, targetH);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
          videoFrameCache.set(streamUrl, dataUrl);
          setThumbDataUrl(dataUrl);
        } else {
          setFailed(true);
        }
      } catch {
        setFailed(true);
      } finally {
        cleanup();
      }
    };

    const handleError = () => {
      if (!cancelled) setFailed(true);
      cleanup();
    };

    video.addEventListener('loadedmetadata', handleLoadedMetadata, { once: true });
    video.addEventListener('seeked', handleSeeked, { once: true });
    video.addEventListener('error', handleError, { once: true });
    video.src = streamUrl;

    return () => {
      cancelled = true;
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('seeked', handleSeeked);
      video.removeEventListener('error', handleError);
      cleanup();
    };
  }, [streamUrl]);

  if (thumbDataUrl && !failed) {
    return (
      <img
        src={thumbDataUrl}
        alt={title}
        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
      />
    );
  }

  return (
    <div className="flex h-full w-full items-center justify-center bg-neutral-900 text-neutral-400">
      <Film className="w-8 h-8 opacity-70" strokeWidth={1.5} />
    </div>
  );
};

export const VideosApp: React.FC<VideosAppProps> = ({ launchContext }) => {
  const { t, formatTimelineDate } = useI18n();
  const isViewerOnly = launchContext?.mediaMode === 'viewer' && Boolean(launchContext.mediaEntry);

  const [videos, setVideos] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(!isViewerOnly);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<FileEntry | null>(null);
  const [viewerIdx, setViewerIdx] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const videoRef = useRef<HTMLVideoElement>(null);

  const viewerPlaylist = useMemo<FileEntry[]>(() => {
    if (!isViewerOnly || !launchContext?.mediaEntry) return [];
    return launchContext.mediaPlaylist && launchContext.mediaPlaylist.length > 0
      ? launchContext.mediaPlaylist
      : [launchContext.mediaEntry];
  }, [isViewerOnly, launchContext?.mediaEntry, launchContext?.mediaPlaylist]);

  useEffect(() => {
    if (!isViewerOnly || !launchContext?.mediaEntry) return;
    const targetKey = getEntryKey(launchContext.mediaEntry);
    const idx = viewerPlaylist.findIndex((v) => getEntryKey(v) === targetKey);
    setViewerIdx(idx >= 0 ? idx : 0);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  }, [isViewerOnly, launchContext?.mediaEntry, launchContext?.requestNonce, viewerPlaylist]);

  useEffect(() => {
    if (isViewerOnly) {
      setLoading(false);
      return;
    }
    setLoading(true);
    apiRequest<{ items: FileEntry[] }>('/api/files/media?category=video')
      .then((res) => setVideos(res.items || []))
      .finally(() => setLoading(false));
  }, [isViewerOnly]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    const list = videos.filter((v) => (query ? v.name.toLowerCase().includes(query) : true));
    return [...list].sort((a, b) => {
      const diff = getMediaTimestampMs(b) - getMediaTimestampMs(a);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }, [videos, search]);

  const dateGroups = useMemo(() => {
    const groups: Array<{
      dayKey: string;
      label: string;
      entries: FileEntry[];
    }> = [];
    const indexByDay = new Map<string, number>();

    for (const v of filtered) {
      const dateIso = v.takenAt || v.createdAt || v.modifiedAt;
      const dayKey = getLocalDayKey(dateIso);
      const existingIdx = indexByDay.get(dayKey);
      if (existingIdx !== undefined) {
        groups[existingIdx].entries.push(v);
      } else {
        indexByDay.set(dayKey, groups.length);
        groups.push({
          dayKey,
          label: formatTimelineDate(dateIso),
          entries: [v],
        });
      }
    }

    return groups;
  }, [filtered, formatTimelineDate]);

  const activeVideo = isViewerOnly ? viewerPlaylist[viewerIdx] || null : selected;

  // Subtitles: files next to the video (.srt, .vtt, .ass) and text tracks inside it.
  const [subtitles, setSubtitles] = useState<SubtitleTrack[]>([]);
  const [subtitleId, setSubtitleId] = useState('');
  const subtitleQuery = activeVideo
    ? getFileStreamUrl({
        scope: activeVideo.scope,
        diskId: activeVideo.diskId,
        relPath: activeVideo.relPath,
        ownerUserId: activeVideo.ownerUserId,
      }).split('?')[1]
    : '';

  useEffect(() => {
    setSubtitles([]);
    setSubtitleId('');
    if (!subtitleQuery) return;
    let cancelled = false;
    apiRequest<{ tracks: SubtitleTrack[] }>(`/api/files/subtitles?${subtitleQuery}`)
      .then((res) => {
        if (cancelled) return;
        setSubtitles(res.tracks);
        setSubtitleId(res.tracks[0]?.id || '');
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [subtitleQuery]);

  useEffect(() => {
    const tracks = videoRef.current?.textTracks;
    if (!tracks) return;
    for (let i = 0; i < tracks.length; i += 1) tracks[i].mode = 'showing';
  }, [subtitleId]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => setPlaying(false));
      setPlaying(true);
    } else {
      v.pause();
      setPlaying(false);
    }
  }, []);

  const stepViewerVideo = (delta: number) => {
    setViewerIdx((i) => Math.max(0, Math.min(viewerPlaylist.length - 1, i + delta)));
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  };

  if (activeVideo) {
    const streamUrl = getFileStreamUrl({
      scope: activeVideo.scope,
      diskId: activeVideo.diskId,
      relPath: activeVideo.relPath,
      ownerUserId: activeVideo.ownerUserId,
    });

    return (
      <div
        data-testid={isViewerOnly ? 'videos-direct-viewer' : 'videos-inline-player'}
        className="flex h-full w-full flex-col bg-neutral-950 text-white overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5 shrink-0">
          <p className="truncate text-xs font-semibold">{activeVideo.name}</p>
          {!isViewerOnly && (
            <button
              type="button"
              onClick={() => {
                videoRef.current?.pause();
                setPlaying(false);
                setSelected(null);
              }}
              aria-label={t('videos.close')}
              title={t('videos.close')}
              className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-white/10 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="relative flex-1 min-h-0 flex items-center justify-center bg-black">
          {isViewerOnly && viewerPlaylist.length > 1 && (
            <button
              type="button"
              aria-label="Previous video"
              disabled={viewerIdx === 0}
              onClick={() => stepViewerVideo(-1)}
              className="absolute left-3 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-black/60 border border-white/15 text-white hover:bg-black/85 disabled:opacity-30"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}

          <video
            key={streamUrl}
            ref={videoRef}
            src={streamUrl}
            muted={muted}
            onTimeUpdate={() => setCurrentTime(videoRef.current?.currentTime || 0)}
            onLoadedMetadata={() => setDuration(videoRef.current?.duration || 0)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onClick={togglePlay}
            className="max-h-full max-w-full"
          >
            {subtitleId && (
              <track
                key={subtitleId}
                kind="subtitles"
                default
                src={`/api/files/subtitle?${subtitleQuery}&track=${encodeURIComponent(subtitleId)}`}
                srcLang={subtitles.find((s) => s.id === subtitleId)?.lang || undefined}
                label={subtitles.find((s) => s.id === subtitleId)?.label}
              />
            )}
          </video>

          {isViewerOnly && viewerPlaylist.length > 1 && (
            <button
              type="button"
              aria-label="Next video"
              disabled={viewerIdx >= viewerPlaylist.length - 1}
              onClick={() => stepViewerVideo(1)}
              className="absolute right-3 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-black/60 border border-white/15 text-white hover:bg-black/85 disabled:opacity-30"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          )}
        </div>

        <div className="border-t border-white/10 bg-neutral-950 px-4 py-3 space-y-2 shrink-0">
          <input
            type="range"
            aria-label="Seek video"
            min={0}
            max={duration || 0}
            step={0.1}
            value={currentTime}
            onChange={(e) => {
              const val = Number(e.target.value);
              if (videoRef.current) videoRef.current.currentTime = val;
              setCurrentTime(val);
            }}
            className="w-full accent-white cursor-pointer"
          />
          <div className="flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-3">
              <button
                type="button"
                aria-label={playing ? 'Pause video' : 'Play video'}
                onClick={togglePlay}
                className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-neutral-950 hover:opacity-90"
              >
                {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              </button>
              <span className="font-mono tabular-nums text-neutral-300">
                {formatDuration(currentTime)} / {formatDuration(duration)}
              </span>
            </div>

            <div className="flex items-center gap-2">
              {subtitles.length > 0 && (
                <label className="flex items-center gap-1.5">
                  <Captions className="w-4 h-4" />
                  <span className="sr-only">{t('videos.subtitles')}</span>
                  <select
                    data-testid="videos-subtitle-select"
                    value={subtitleId}
                    onChange={(e) => setSubtitleId(e.target.value)}
                    className="max-w-36 rounded-md border border-white/15 bg-neutral-900 px-1.5 py-1 text-xs text-white"
                  >
                    <option value="">{t('videos.subtitlesOff')}</option>
                    {subtitles.map((track) => (
                      <option key={track.id} value={track.id}>
                        {track.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button
                type="button"
                aria-label={muted ? 'Unmute' : 'Mute'}
                onClick={() => setMuted((m) => !m)}
                className="p-1.5 rounded hover:bg-white/10"
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
              <input
                type="range"
                aria-label="Volume"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setVolume(v);
                  setMuted(v === 0);
                  if (videoRef.current) videoRef.current.volume = v;
                }}
                className="w-20 accent-white"
              />
              <button
                type="button"
                aria-label="Fullscreen"
                onClick={() => videoRef.current?.requestFullscreen?.()}
                className="p-1.5 rounded hover:bg-white/10"
              >
                <Maximize className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 px-4 py-3 shrink-0">
        <div className="relative flex-1 max-w-xs">
          <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            data-testid="videos-search-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('videos.searchPlaceholder')}
            aria-label={t('videos.searchPlaceholder')}
            className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 pl-8 pr-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-neutral-900 dark:focus:ring-white"
          />
        </div>

        <span data-testid="videos-items-count" className="text-xs text-neutral-500 dark:text-neutral-400 tabular-nums shrink-0">
          {t('videos.itemsCount', { count: filtered.length })}
        </span>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto monolith-scrollbar p-4">
        {loading ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="space-y-2">
                <div className="aspect-video rounded-xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
                <div className="h-3 mx-4 rounded bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center p-8 text-center">
            <Film className="w-10 h-10 text-neutral-300 dark:text-neutral-700 mb-3" strokeWidth={1.5} />
            <p className="text-sm font-medium">{t('videos.emptyTitle')}</p>
            <p className="text-xs text-neutral-400 mt-1 max-w-xs">{t('videos.emptyDesc')}</p>
          </div>
        ) : (
          <div className="space-y-6">
            {dateGroups.map((group) => (
              <section key={group.dayKey} className="space-y-2.5">
                <h3
                  data-testid="videos-date-header"
                  className="text-xs font-semibold tracking-wide text-neutral-600 dark:text-neutral-300 border-b border-neutral-100 dark:border-neutral-900 pb-1.5"
                >
                  {group.label}
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                  {group.entries.map((video) => {
                    const streamUrl = getFileStreamUrl({
                      scope: video.scope,
                      diskId: video.diskId,
                      relPath: video.relPath,
                      ownerUserId: video.ownerUserId,
                    });
                    return (
                      <button
                        key={getEntryKey(video)}
                        type="button"
                        onClick={() => {
                          setSelected(video);
                          setPlaying(false);
                          setCurrentTime(0);
                          setDuration(0);
                        }}
                        className="group flex flex-col gap-2 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 dark:focus-visible:ring-white rounded-xl p-1"
                      >
                        <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-900">
                          <VideoThumbnail streamUrl={streamUrl} title={video.name} />
                          <div className="absolute inset-0 flex items-center justify-center bg-black/25 opacity-0 group-hover:opacity-100 transition-opacity">
                            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/90 text-neutral-950 shadow">
                              <Play className="w-4 h-4 ml-0.5" />
                            </span>
                          </div>
                        </div>
                        <p className="w-full text-center text-xs font-medium text-neutral-900 dark:text-neutral-100 break-words line-clamp-2 px-1">
                          {video.name}
                        </p>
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
