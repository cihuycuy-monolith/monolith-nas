import type { FileScope } from '../types/monolith';

/** Berkas yang disalin (Ctrl+C); dipakai bersama semua jendela File Manager. */
export interface FileClipboard {
  scope: FileScope;
  diskId?: string;
  items: string[];
}

let current: FileClipboard | null = null;

export const setFileClipboard = (next: FileClipboard) => {
  current = next;
};

export const getFileClipboard = () => current;
