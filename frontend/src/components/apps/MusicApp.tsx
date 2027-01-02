import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Disc3,
  Music,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Search,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { FileEntry } from '../../types/monolith';
import { useMediaRefresh } from '../../hooks/useMediaRefresh';
import { apiRequest, getFileStreamUrl } from '../../utils/api';
import { formatBytes, formatDuration } from '../../utils/format';
import { usePersistentVolume } from '../../utils/mediaVolume';

interface MusicAppProps {
  launchContext?: {
    mediaMode?: 'gallery' | 'viewer';
    mediaEntry?: FileEntry;
    mediaPlaylist?: FileEntry[];
    requestNonce?: number;
  };
}

type RepeatMode = 'all' | 'one' | 'off';

function getEntryKey(entry: FileEntry): string {
  return `${entry.scope}:${entry.diskId || 'home'}:${entry.ownerUserId || 'self'}:${entry.relPath}`;
}

export const MusicApp: React.FC<MusicAppProps> = ({ launchContext }) => {
  const { t } = useI18n();
  const isViewerOnly = launchContext?.mediaMode === 'viewer' && Boolean(launchContext.mediaEntry);

  const [tracks, setTracks] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(!isViewerOnly);
  const [search, setSearch] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [viewerIdx, setViewerIdx] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('all');
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  const {
    volume,
    muted,
    attach: attachAudio,
    setVolume,
    toggleMute,
    onVolumeChange,
  } = usePersistentVolume('monolith.music.volume', 0.9, audioRef);

  const viewerPlaylist = useMemo<FileEntry[]>(() => {
    if (!isViewerOnly || !launchContext?.mediaEntry) return [];
    return launchContext.mediaPlaylist && launchContext.mediaPlaylist.length > 0
      ? launchContext.mediaPlaylist
      : [launchContext.mediaEntry];
  }, [isViewerOnly, launchContext?.mediaEntry, launchContext?.mediaPlaylist]);

  useEffect(() => {
    if (!isViewerOnly || !launchContext?.mediaEntry) return;
    const targetKey = getEntryKey(launchContext.mediaEntry);
    const idx = viewerPlaylist.findIndex((item) => getEntryKey(item) === targetKey);
    setViewerIdx(idx >= 0 ? idx : 0);
    setCurrentTime(0);
    setDuration(0);
    setPlaying(false);
  }, [isViewerOnly, launchContext?.mediaEntry, launchContext?.requestNonce, viewerPlaylist]);

  useEffect(() => {
    if (isViewerOnly) {
      setLoading(false);
      return;
    }
    setLoading(true);
    apiRequest<{ items: FileEntry[] }>('/api/files/media?category=audio')
      .then((res) => {
        const list = res.items || [];
        setTracks(list);
        if (list.length > 0) {
          setActiveKey((prev) => prev || getEntryKey(list[0]));
        }
      })
      .finally(() => setLoading(false));
  }, [isViewerOnly]);

  useMediaRefresh('audio', isViewerOnly, setTracks);

  const filteredTracks = useMemo(() => {
    const query = search.trim().toLowerCase();
    return tracks.filter((tr) => (query ? tr.name.toLowerCase().includes(query) : true));
  }, [tracks, search]);

  const activeList = isViewerOnly ? viewerPlaylist : tracks;

  const currentTrack = useMemo(() => {
    if (isViewerOnly) return viewerPlaylist[viewerIdx] || null;
    if (!activeKey) return tracks[0] || null;
    return tracks.find((tr) => getEntryKey(tr) === activeKey) || tracks[0] || null;
  }, [isViewerOnly, viewerPlaylist, viewerIdx, activeKey, tracks]);

  const currentIdx = useMemo(() => {
    if (isViewerOnly) return viewerIdx;
    if (!currentTrack) return -1;
    return tracks.findIndex((tr) => getEntryKey(tr) === getEntryKey(currentTrack));
  }, [isViewerOnly, viewerIdx, currentTrack, tracks]);

  const playTrackAt = (idx: number) => {
    if (activeList.length === 0) return;
    const wrapped = ((idx % activeList.length) + activeList.length) % activeList.length;
    if (isViewerOnly) {
      setViewerIdx(wrapped);
    } else {
      setActiveKey(getEntryKey(activeList[wrapped]));
    }
    setCurrentTime(0);
    setPlaying(true);
    setTimeout(() => {
      audioRef.current?.play().catch(() => setPlaying(false));
    }, 50);
  };

  const togglePlay = () => {
    const a = audioRef.current;
    if (!a || !currentTrack) return;
    if (a.paused) {
      a.play().catch(() => setPlaying(false));
      setPlaying(true);
    } else {
      a.pause();
      setPlaying(false);
    }
  };

  const cycleRepeatMode = () => {
    setRepeatMode((prev) => (prev === 'all' ? 'one' : prev === 'one' ? 'off' : 'all'));
  };

  const handleEnded = () => {
    const audio = audioRef.current;
    if (!currentTrack) {
      setPlaying(false);
      return;
    }
    if (repeatMode === 'one') {
      if (audio) {
        audio.currentTime = 0;
        audio.play().catch(() => setPlaying(false));
      }
      setPlaying(true);
      return;
    }
    if (repeatMode === 'all') {
      playTrackAt((currentIdx >= 0 ? currentIdx : 0) + 1);
      return;
    }
    // 'off' = Play Once -> stop after track finishes
    setPlaying(false);
    if (audio) {
      audio.currentTime = 0;
    }
    setCurrentTime(0);
  };

  const repeatLabel =
    repeatMode === 'all'
      ? t('music.repeatAll')
      : repeatMode === 'one'
        ? t('music.repeatOne')
        : t('music.repeatOff');

  const streamUrl = currentTrack
    ? getFileStreamUrl({
        scope: currentTrack.scope,
        diskId: currentTrack.diskId,
        relPath: currentTrack.relPath,
        ownerUserId: currentTrack.ownerUserId,
      })
    : undefined;

  return (
    <div
      data-testid={isViewerOnly ? 'music-direct-viewer' : 'music-library-app'}
      className="flex h-full w-full flex-col bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100"
    >
      <audio
        ref={attachAudio}
        src={streamUrl}
        onVolumeChange={onVolumeChange}
        onTimeUpdate={() => setCurrentTime(audioRef.current?.currentTime || 0)}
        onLoadedMetadata={() => setDuration(audioRef.current?.duration || 0)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={handleEnded}
      />

      {isViewerOnly ? (
        <div className="relative flex-1 min-h-0 flex flex-col items-center justify-center p-6 text-center">
          {viewerPlaylist.length > 1 && (
            <button
              type="button"
              aria-label="Previous audio"
              disabled={viewerIdx === 0}
              onClick={() => playTrackAt(viewerIdx - 1)}
              className="monolith-btn absolute left-3 flex h-9 w-9 items-center justify-center rounded-full border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-30"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}

          <div className="monolith-accent flex h-20 w-20 items-center justify-center rounded-2xl mb-4 shadow-lg">
            <Disc3 className={`w-10 h-10 ${playing ? 'animate-spin' : ''}`} />
          </div>
          <p className="text-sm font-semibold max-w-md break-words">
            {currentTrack ? currentTrack.name : t('music.noTrack')}
          </p>
          {currentTrack && (
            <p className="text-xs text-neutral-500 dark:text-neutral-400 tabular-nums mt-1">
              {formatBytes(currentTrack.sizeBytes)} · {currentTrack.extension.toUpperCase()}
            </p>
          )}

          {viewerPlaylist.length > 1 && (
            <button
              type="button"
              aria-label="Next audio"
              disabled={viewerIdx >= viewerPlaylist.length - 1}
              onClick={() => playTrackAt(viewerIdx + 1)}
              className="monolith-btn absolute right-3 flex h-9 w-9 items-center justify-center rounded-full border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-30"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto monolith-scrollbar p-4">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="relative flex-1 min-w-[160px] max-w-xs">
              <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                data-testid="music-search-input"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('music.searchPlaceholder')}
                aria-label={t('music.searchPlaceholder')}
                className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 pl-8 pr-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-accent dark:focus:ring-accent"
              />
            </div>
            <p data-testid="music-tracks-count" className="text-xs text-neutral-500 dark:text-neutral-400 tabular-nums shrink-0">
              {t('music.tracksCount', { count: filteredTracks.length })}
            </p>
          </div>

          {loading ? (
            <div className="space-y-2">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-12 rounded-xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
              ))}
            </div>
          ) : filteredTracks.length === 0 ? (
            <div className="flex h-56 flex-col items-center justify-center text-center">
              <Music className="w-10 h-10 text-neutral-300 dark:text-neutral-700 mb-3" strokeWidth={1.5} />
              <p className="text-sm font-medium">{t('music.emptyTitle')}</p>
              <p className="text-xs text-neutral-500 mt-1">{t('music.emptyDesc')}</p>
            </div>
          ) : (
            <div className="divide-y divide-neutral-100 dark:divide-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl overflow-hidden">
              {filteredTracks.map((track, idx) => {
                const trackKey = getEntryKey(track);
                const active = currentTrack ? getEntryKey(currentTrack) === trackKey : false;
                const fullIdx = tracks.findIndex((tr) => getEntryKey(tr) === trackKey);
                return (
                  <button
                    key={trackKey}
                    type="button"
                    onClick={() => playTrackAt(fullIdx >= 0 ? fullIdx : idx)}
                    className={`w-full flex items-center justify-between px-4 py-3 text-left text-xs transition-colors ${
                      active
                        ? 'monolith-accent'
                        : 'hover:bg-neutral-50 dark:hover:bg-neutral-900/60'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="w-5 text-center font-mono tabular-nums opacity-60">{idx + 1}</span>
                      <div className="min-w-0">
                        <p className="font-medium truncate">{track.name}</p>
                        <p className="text-[11px] opacity-65 truncate">
                          {track.scope === 'personal' ? t('finder.home') : track.diskLabel || t('photos.connectedDisk')}
                        </p>
                      </div>
                    </div>
                    <span className="font-mono tabular-nums opacity-70 ml-3 shrink-0">{formatBytes(track.sizeBytes)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Bottom Transport Controls */}
      <div className="shrink-0 border-t border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/80 px-4 py-3 space-y-2.5">
        <div className="flex items-center gap-3">
          <div className="monolith-accent flex h-10 w-10 shrink-0 items-center justify-center rounded-xl">
            <Disc3 className={`w-5 h-5 ${playing ? 'animate-spin' : ''}`} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold">{currentTrack ? currentTrack.name : t('music.noTrack')}</p>
            <p className="text-[11px] text-neutral-500 tabular-nums">
              {formatDuration(currentTime)} / {formatDuration(duration)}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="music-repeat-toggle"
              data-repeat-mode={repeatMode}
              onClick={cycleRepeatMode}
              title={repeatLabel}
              aria-label={repeatLabel}
              className={`inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-[11px] font-medium border transition-colors ${
                repeatMode === 'off'
                  ? 'border-neutral-200 dark:border-neutral-800 text-neutral-500 dark:text-neutral-400 hover:bg-neutral-200/70 dark:hover:bg-neutral-800'
                  : 'border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800'
              }`}
            >
              {repeatMode === 'one' ? <Repeat1 className="w-3.5 h-3.5" /> : <Repeat className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline whitespace-nowrap">{repeatLabel}</span>
            </button>
            <button
              type="button"
              aria-label="Previous track"
              disabled={activeList.length === 0}
              onClick={() => playTrackAt((currentIdx >= 0 ? currentIdx : 0) - 1)}
              className="flex h-9 w-9 items-center justify-center rounded-lg hover:bg-neutral-200 dark:hover:bg-neutral-800 disabled:opacity-40"
            >
              <SkipBack className="w-4 h-4" />
            </button>
            <button
              type="button"
              aria-label={playing ? 'Pause' : 'Play'}
              disabled={!currentTrack}
              onClick={togglePlay}
              className="monolith-accent flex h-9 w-9 items-center justify-center rounded-lg disabled:opacity-40"
            >
              {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
            </button>
            <button
              type="button"
              aria-label="Next track"
              disabled={activeList.length === 0}
              onClick={() => playTrackAt((currentIdx >= 0 ? currentIdx : 0) + 1)}
              className="flex h-9 w-9 items-center justify-center rounded-lg hover:bg-neutral-200 dark:hover:bg-neutral-800 disabled:opacity-40"
            >
              <SkipForward className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <input
            type="range"
            aria-label="Playback position"
            min={0}
            max={duration || 0}
            step={0.5}
            value={currentTime}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (audioRef.current) audioRef.current.currentTime = v;
              setCurrentTime(v);
            }}
            className="flex-1 accent-accent dark:accent-accent"
          />
          <div className="hidden sm:flex items-center gap-1.5">
            <button
              type="button"
              aria-label={muted ? 'Unmute' : 'Mute'}
              onClick={toggleMute}
              className="p-1 rounded text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
            >
              {muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
            </button>
            <input
              type="range"
              aria-label="Audio volume"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => setVolume(Number(e.target.value))}
              className="w-20 accent-accent dark:accent-accent"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
