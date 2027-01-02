import { useCallback, useState, type RefObject } from 'react';

interface MediaVolume {
  volume: number;
  muted: boolean;
}

// Fallback for when localStorage is unavailable (private mode, quota, blocked).
const memory = new Map<string, MediaVolume>();

function readVolume(key: string, fallback: number): MediaVolume {
  const cached = memory.get(key);
  if (cached) return cached;
  try {
    const saved = JSON.parse(window.localStorage.getItem(key) || 'null') as Partial<MediaVolume> | null;
    if (saved && typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 1) {
      return { volume: saved.volume, muted: saved.muted === true };
    }
  } catch {
    // use the default below
  }
  return { volume: fallback, muted: false };
}

function writeVolume(key: string, value: MediaVolume) {
  memory.set(key, value);
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // kept in memory only
  }
}

/** Volume and mute that survive track changes, window close and reload. */
export function usePersistentVolume<T extends HTMLMediaElement>(
  key: string,
  defaultVolume: number,
  mediaRef: RefObject<T | null>
) {
  const [state, setState] = useState<MediaVolume>(() => readVolume(key, defaultVolume));

  // Callback ref: a new media element starts at 100%, so apply the saved level
  // while mounting, before it can play or report its own volume.
  const attach = useCallback(
    (element: T | null) => {
      mediaRef.current = element;
      if (!element) return;
      const saved = readVolume(key, defaultVolume);
      element.volume = saved.volume;
      element.muted = saved.muted;
      setState(saved);
    },
    [key, defaultVolume, mediaRef]
  );

  const update = (next: MediaVolume) => {
    writeVolume(key, next);
    setState(next);
    if (mediaRef.current) {
      mediaRef.current.volume = next.volume;
      mediaRef.current.muted = next.muted;
    }
  };

  const silent = state.muted || state.volume === 0;

  return {
    volume: state.volume,
    muted: silent,
    attach,
    setVolume: (volume: number) => update({ volume, muted: volume === 0 }),
    toggleMute: () => update({ volume: silent && state.volume === 0 ? 0.5 : state.volume, muted: !silent }),
    // Changes made through the browser's own controls (preview, fullscreen).
    onVolumeChange: () => {
      const element = mediaRef.current;
      if (!element) return;
      const next = { volume: element.volume, muted: element.muted };
      writeVolume(key, next);
      setState(next);
    },
  };
}
