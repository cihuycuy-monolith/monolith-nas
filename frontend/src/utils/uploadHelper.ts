import type { UploadEnqueueItem, UploadFailureItem } from '../types/monolith';

interface WebkitFileSystemEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (success: (file: File) => void, error?: (err: DOMException) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: WebkitFileSystemEntry[]) => void, error?: (err: DOMException) => void) => void;
  };
}

export interface CollectedUploadPayload {
  items: UploadEnqueueItem[];
  dirs: string[];
  preFailures: UploadFailureItem[];
  label: string;
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function addParentDirectories(relFilePath: string, dirsSet: Set<string>) {
  const parts = normalizeRelPath(relFilePath).split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    dirsSet.add(parts.slice(0, i).join('/'));
  }
}

function deriveLabel(items: UploadEnqueueItem[], dirs: string[]): string {
  const topSegments = new Set<string>();
  for (const item of items) {
    const first = normalizeRelPath(item.relativePath).split('/')[0];
    if (first) topSegments.add(first);
  }
  for (const d of dirs) {
    const first = normalizeRelPath(d).split('/')[0];
    if (first) topSegments.add(first);
  }

  if (dirs.length > 0 && topSegments.size === 1) {
    const rootName = Array.from(topSegments)[0];
    return `${rootName} (${items.length} file${items.length === 1 ? '' : 's'})`;
  }
  if (items.length === 1 && dirs.length === 0) {
    return items[0].file.name;
  }
  if (dirs.length > 0) {
    return `${topSegments.size} folder item${topSegments.size === 1 ? '' : 's'} (${items.length} file${items.length === 1 ? '' : 's'})`;
  }
  return `${items.length} file${items.length === 1 ? '' : 's'}`;
}

export function collectFromFileList(fileList: FileList | File[]): CollectedUploadPayload {
  const rawFiles = Array.from(fileList);
  const items: UploadEnqueueItem[] = [];
  const dirsSet = new Set<string>();

  for (const file of rawFiles) {
    const withRel = file as File & { webkitRelativePath?: string };
    const rawRel = withRel.webkitRelativePath && withRel.webkitRelativePath.trim() ? withRel.webkitRelativePath : file.name;
    const rel = normalizeRelPath(rawRel) || file.name;
    addParentDirectories(rel, dirsSet);
    items.push({ file, relativePath: rel });
  }

  const dirs = Array.from(dirsSet).sort((a, b) => a.length - b.length);
  return {
    items,
    dirs,
    preFailures: [],
    label: deriveLabel(items, dirs),
  };
}

function readAllDirectoryEntries(entry: WebkitFileSystemEntry): Promise<WebkitFileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const reader = entry.createReader?.();
    if (!reader) {
      resolve([]);
      return;
    }
    const collected: WebkitFileSystemEntry[] = [];
    const readNext = () => {
      reader.readEntries(
        (batch) => {
          if (!batch || batch.length === 0) {
            resolve(collected);
          } else {
            collected.push(...batch);
            readNext();
          }
        },
        (err) => reject(err)
      );
    };
    readNext();
  });
}

function readEntryFile(entry: WebkitFileSystemEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) {
      reject(new Error('Browser could not read dropped file entry.'));
      return;
    }
    entry.file(
      (file) => resolve(file),
      (err) => reject(err)
    );
  });
}

export async function collectFromDataTransfer(dataTransfer: DataTransfer): Promise<CollectedUploadPayload> {
  const dtItems = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = dtItems
    .filter((item) => item.kind === 'file')
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? (item.webkitGetAsEntry() as unknown as WebkitFileSystemEntry | null) : null))
    .filter((entry): entry is WebkitFileSystemEntry => entry !== null);

  if (entries.length === 0) {
    return collectFromFileList(dataTransfer.files || []);
  }

  const items: UploadEnqueueItem[] = [];
  const dirsSet = new Set<string>();
  const preFailures: UploadFailureItem[] = [];

  const walk = async (entry: WebkitFileSystemEntry, parentRel: string) => {
    const entryRel = parentRel ? `${parentRel}/${entry.name}` : entry.name;
    if (entry.isFile) {
      try {
        const file = await readEntryFile(entry);
        items.push({ file, relativePath: entryRel });
      } catch (err: unknown) {
        preFailures.push({
          path: entryRel,
          name: entry.name,
          reason:
            (err as Error)?.message ||
            'Cannot read file from local disk (permission denied or file moved).',
        });
      }
      return;
    }

    if (entry.isDirectory) {
      dirsSet.add(entryRel);
      try {
        const children = await readAllDirectoryEntries(entry);
        for (const child of children) {
          await walk(child, entryRel);
        }
      } catch (err: unknown) {
        preFailures.push({
          path: entryRel,
          name: entry.name,
          reason:
            (err as Error)?.message ||
            'Cannot read folder contents from local disk (permission denied).',
        });
      }
    }
  };

  for (const rootEntry of entries) {
    await walk(rootEntry, '');
  }

  const dirs = Array.from(dirsSet).sort((a, b) => a.length - b.length);
  return {
    items,
    dirs,
    preFailures,
    label: deriveLabel(items, dirs),
  };
}

export function diagnoseUploadError(status: number, responseText: string, online: boolean): string {
  if (!online) {
    return 'Network connection lost (offline).';
  }

  if (status === 0) {
    return 'Connection interrupted or server unreachable during upload.';
  }

  if (responseText) {
    try {
      const parsed = JSON.parse(responseText) as { error?: string };
      if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
        return parsed.error.trim();
      }
    } catch {
      // ignore non-JSON body
    }
  }

  if (status === 401) {
    return 'Session expired or unauthorized. Please sign in again.';
  }
  if (status === 403) {
    return 'Write permission denied for destination folder.';
  }
  if (status === 404) {
    return 'Destination folder no longer exists.';
  }
  if (status === 409) {
    return 'File or folder name conflict at destination.';
  }
  if (status === 413) {
    return 'Upload rejected by reverse proxy payload limit.';
  }
  if (status === 502 || status === 503 || status === 504) {
    return `Server or proxy temporarily unavailable (HTTP ${status}).`;
  }
  if (status === 507) {
    return 'Insufficient storage space or personal quota exceeded.';
  }
  return `Upload failed (HTTP ${status}).`;
}
