import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { FileEntry } from '../types/monolith';
import { apiRequest } from '../utils/api';

/** Disk yang baru dicolok atau berkas baru muncul tanpa membuka ulang aplikasinya. */
export function useMediaRefresh(category: 'image' | 'video' | 'audio', disabled: boolean, setItems: Dispatch<SetStateAction<FileEntry[]>>) {
  useEffect(() => {
    if (disabled) return;
    const signature = (list: FileEntry[]) => list.map((e) => `${e.diskId || ''}:${e.ownerUserId || ''}:${e.relPath}:${e.modifiedAt}`).join('|');
    const load = () => {
      apiRequest<{ items: FileEntry[] }>(`/api/files/media?category=${category}`)
        .then((res) => setItems((prev) => (signature(prev) === signature(res.items || []) ? prev : res.items || [])))
        .catch(() => {});
    };
    const timer = window.setInterval(load, 15000);
    window.addEventListener('monolith-files-changed', load);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('monolith-files-changed', load);
    };
  }, [category, disabled, setItems]);
}
