import { useEffect, useState } from 'react';
import type { DeviceEnvironment } from '../types/monolith';
import { detectDeviceMode } from '../utils/format';

export function useDeviceMode(override: 'auto' | 'desktop' | 'tablet' | 'mobile' = 'auto') {
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1440,
    height: typeof window !== 'undefined' ? window.innerHeight : 900,
    coarsePointer:
      typeof window !== 'undefined' ? window.matchMedia('(pointer: coarse)').matches : false,
  }));

  useEffect(() => {
    const update = () => {
      setViewport({
        width: window.innerWidth,
        height: window.innerHeight,
        coarsePointer: window.matchMedia('(pointer: coarse)').matches,
      });
    };
    window.addEventListener('resize', update);
    const mq = window.matchMedia('(pointer: coarse)');
    mq.addEventListener?.('change', update);
    return () => {
      window.removeEventListener('resize', update);
      mq.removeEventListener?.('change', update);
    };
  }, []);

  const mode: DeviceEnvironment = detectDeviceMode({
    width: viewport.width,
    coarsePointer: viewport.coarsePointer,
    override,
  });

  return {
    mode,
    width: viewport.width,
    height: viewport.height,
    isLandscape: viewport.width > viewport.height,
    coarsePointer: viewport.coarsePointer,
  };
}
