import { useSyncExternalStore } from 'react';

// Satu tempat untuk semua notifikasi proses: unggah, salin, pindah, hapus,
// Empty Trash, salin lewat SMB, pemasangan aplikasi, dan pembaruan sistem.

export type NoticeKind =
  | 'upload' | 'download' | 'copy' | 'move' | 'delete' | 'empty' | 'purge'
  | 'smb-receive' | 'smb-send' | 'install' | 'update';

export interface Notice {
  id: string;
  kind: NoticeKind;
  title: string;
  subtitle: string;
  /** null bila kemajuannya belum bisa dihitung */
  percent: number | null;
  detail?: string;
  state: 'running' | 'done' | 'failed';
  failures?: Array<{ path: string; reason: string }>;
  onCancel?: () => void;
  /** Sudah ada sebelum halaman dibuka: tidak perlu muncul sebagai sembulan. */
  silent?: boolean;
  createdAt: number;
}

const DISMISSED_KEY = 'monolith.dismissedNotices';

const readDismissed = (): Set<string> => {
  try {
    return new Set<string>(JSON.parse(sessionStorage.getItem(DISMISSED_KEY) || '[]'));
  } catch {
    return new Set<string>();
  }
};

let notices: Notice[] = [];
const dismissed = readDismissed();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export function publishNotice(next: Omit<Notice, 'createdAt'>) {
  if (dismissed.has(next.id)) return;
  const index = notices.findIndex((n) => n.id === next.id);
  if (index < 0) {
    notices = [{ ...next, createdAt: Date.now() }, ...notices];
  } else {
    notices = notices.slice();
    notices[index] = { ...next, silent: notices[index].silent, createdAt: notices[index].createdAt };
  }
  emit();
}

export function removeNotice(id: string) {
  if (!notices.some((n) => n.id === id)) return;
  notices = notices.filter((n) => n.id !== id);
  emit();
}

export function dismissNotice(id: string) {
  dismissed.add(id);
  try {
    sessionStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissed].slice(-200)));
  } catch {
    // penyimpanan tidak tersedia: cukup diingat selama halaman terbuka
  }
  removeNotice(id);
}

/** Proses yang memakai id tetap (pembaruan sistem) boleh muncul lagi. */
export function allowNotice(id: string) {
  dismissed.delete(id);
}

export function clearNotices() {
  notices = [];
  emit();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useNotices = (): Notice[] => useSyncExternalStore(subscribe, () => notices);

/** Diminta setelah memulai operasi agar notifikasinya segera muncul. */
export const requestJobsPoll = () => window.dispatchEvent(new CustomEvent('monolith-jobs-poll'));
