import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpLeft,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  Eye,
  File,
  FileText,
  Film,
  Folder,
  FolderPlus,
  FolderUp,
  HardDrive,
  Info,
  LayoutGrid,
  List,
  Lock,
  Move,
  Music,
  PanelLeft,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type {
  DiskPartitionInfo,
  DownloadActivityPayload,
  FileEntry,
  FileScope,
  SafeUser,
  TrashItem,
  UploadEnqueuePayload,
  UserPreferences,
} from '../../types/monolith';
import { apiRequest, getFileStreamUrl } from '../../utils/api';
import { formatBytes, getBreadcrumbs } from '../../utils/format';
import { collectFromDataTransfer, collectFromFileList, type CollectedUploadPayload } from '../../utils/uploadHelper';
import {
  DiskPartitionIcon,
  HomeLocationIcon,
  TrashEmptyIcon,
  TrashFullIcon,
} from '../icons/MonolithIcons';
import { FolderPicker } from './FolderPicker';
import { FilePreviewModal } from './FilePreviewModal';
import { PopupMenu, type MenuItem } from './PopupMenu';
import { ShareDialog } from './ShareDialog';
import { FileVisual } from './FileVisual';
import { getFileClipboard, setFileClipboard } from '../../utils/fileClipboard';
import { ConflictDialog, type ConflictChoice } from './ConflictDialog';
import { requestJobsPoll, useNotices } from '../../utils/activityStore';

const FINDER_DRAG_MIME = 'application/x-monolith-finder-items';

interface InternalFinderDragPayload {
  sourceWindowId: string;
  scope: FileScope;
  diskId?: string;
  sourceRelDir: string;
  items: string[];
}

let activeInternalFinderDrag: InternalFinderDragPayload | null = null;

interface FinderAppProps {
  user: SafeUser;
  windowId?: string;
  initialContext?: {
    scope?: FileScope;
    diskId?: string;
    view?: 'files' | 'trash';
    path?: string;
    highlightRelPath?: string;
    requestNonce?: number;
  };
  trashCount?: number;
  onTrashCountChange?: (count: number) => void;
  onDataChanged?: () => void;
  onStartUpload?: (payload: UploadEnqueuePayload) => void;
  onRecordDownload?: (payload: DownloadActivityPayload) => void;
  onOpenStorageManager?: () => void;
  onOpenMediaFile?: (entry: FileEntry, siblingMedia: FileEntry[]) => void;
  onOpenNewWindow?: () => void;
  onUpdatePreferences?: (prefs: UserPreferences) => Promise<void>;
  uploadRevision?: number;
}

export const FinderApp: React.FC<FinderAppProps> = ({
  user,
  windowId,
  initialContext,
  trashCount = 0,
  onTrashCountChange,
  onDataChanged,
  onStartUpload,
  onRecordDownload,
  onOpenStorageManager,
  onOpenMediaFile,
  onOpenNewWindow,
  onUpdatePreferences,
  uploadRevision = 0,
}) => {
  const { t, formatRelativeTime, formatDateTime } = useI18n();
  const isAdmin = user.role === 'master_admin';
  const instanceIdRef = useRef(windowId || `finder-${Math.random().toString(36).slice(2, 8)}`);
  const effectiveWindowId = windowId || instanceIdRef.current;

  const [activeView, setActiveView] = useState<'files' | 'trash'>(
    initialContext?.view === 'trash' ? 'trash' : 'files'
  );
  const [scope, setScope] = useState<FileScope>(
    isAdmin ? initialContext?.scope || 'personal' : 'personal'
  );
  const [diskId, setDiskId] = useState<string | undefined>(
    isAdmin ? initialContext?.diskId : undefined
  );
  const [relPath, setRelPath] = useState<string>(initialContext?.path || '');

  const [disks, setDisks] = useState<DiskPartitionInfo[]>([]);
  const [disksRefreshing, setDisksRefreshing] = useState(false);
  const [items, setItems] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Integrated Trash state
  const [trashItems, setTrashItems] = useState<TrashItem[]>([]);
  const [trashLoading, setTrashLoading] = useState(false);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);

  // Pilihan grid atau list diingat server per folder.
  const [views, setViews] = useState<Record<string, 'list' | 'grid'>>({});
  const [sortBy, setSortBy] = useState<'name' | 'size' | 'modified' | 'type'>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [search, setSearch] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth >= 640 : true));

  const [selected, setSelected] = useState<string[]>([]);
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [conflict, setConflict] = useState<{ names: string[]; done: (choice: ConflictChoice | null) => void } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<string | null>(null);
  const rightDownRef = useRef(false);
  const handledContextRef = useRef(0);
  const emptying = useNotices().some((n) => n.kind === 'empty' && n.state === 'running');
  const [dragActive, setDragActive] = useState(false);
  const [internalDragMode, setInternalDragMode] = useState<'move' | 'copy' | null>(null);
  const [dropTargetFolder, setDropTargetFolder] = useState<string | null>(null);
  const [altPressed, setAltPressed] = useState(false);

  const [previewFile, setPreviewFile] = useState<FileEntry | null>(null);
  const [infoItem, setInfoItem] = useState<FileEntry | null>(null);
  const [modalMode, setModalMode] = useState<'newFolder' | 'newNote' | 'rename' | 'transfer' | null>(null);
  const [modalInput, setModalInput] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [transferMode, setTransferMode] = useState<'copy' | 'move'>('copy');
  const [transferTargetKey, setTransferTargetKey] = useState<string>('personal');
  const [transferPath, setTransferPath] = useState<string>('');

  const [highlightedRelPath, setHighlightedRelPath] = useState<string | null>(
    initialContext?.highlightRelPath || null
  );

  const [menu, setMenu] = useState<{ x: number; y: number; entry: FileEntry | null } | null>(null);
  const [shareTarget, setShareTarget] = useState<{ path: string; name: string; file?: string } | null>(null);
  const [notice, setNotice] = useState('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const directoryBodyRef = useRef<HTMLDivElement>(null);

  // Sync when launched/focused via Dock Trash icon, Smart Search, or File Manager navigation
  useEffect(() => {
    if (!initialContext) return;
    if (initialContext.view === 'trash') {
      setActiveView('trash');
      setHighlightedRelPath(null);
    } else if (initialContext.scope || initialContext.path !== undefined || initialContext.highlightRelPath) {
      setActiveView('files');
      if (isAdmin) {
        if (initialContext.scope) setScope(initialContext.scope);
        setDiskId(initialContext.diskId);
      } else {
        setScope('personal');
        setDiskId(undefined);
      }
      setRelPath(initialContext.path || '');
      setHighlightedRelPath(initialContext.highlightRelPath || null);
    }
  }, [initialContext, isAdmin]);

  const loadDisks = useCallback(async (showSpin = false) => {
    if (!isAdmin) {
      setDisks([]);
      return;
    }
    if (showSpin) setDisksRefreshing(true);
    try {
      const res = await apiRequest<{ disks: DiskPartitionInfo[] }>('/api/files/disks');
      setDisks(res.disks || []);
    } catch {
      // keep existing list on transient poll failure
    } finally {
      if (showSpin) setDisksRefreshing(false);
    }
  }, [isAdmin]);

  const loadTrash = useCallback(async (quiet = false) => {
    if (!quiet) setTrashLoading(true);
    try {
      const res = await apiRequest<{ items: TrashItem[] }>('/api/files/trash');
      setTrashItems(res.items || []);
      onTrashCountChange?.(res.items?.length || 0);
    } catch (err: unknown) {
      setError((err as Error).message || 'Failed to load Trash.');
    } finally {
      setTrashLoading(false);
    }
  }, [onTrashCountChange]);

  const listRequestRef = useRef(0);
  const loadDirectory = useCallback(async (quiet = false) => {
    if (activeView !== 'files') return;
    const request = ++listRequestRef.current;
    if (!quiet) {
      setLoading(true);
      setError('');
    }
    try {
      const effectiveScope = isAdmin ? scope : 'personal';
      const query = search.trim();
      const qs = new URLSearchParams({ scope: effectiveScope, path: relPath });
      if (effectiveScope === 'disk' && diskId) {
        qs.set('diskId', diskId);
      }
      let url: string;
      if (query) {
        qs.set('q', query);
        qs.set('limit', '500');
        url = `/api/files/search?${qs.toString()}`;
      } else {
        qs.set('sortBy', sortBy);
        qs.set('sortDir', sortDir);
        qs.set('limit', '500');
        url = `/api/files/list?${qs.toString()}`;
      }
      const res = await apiRequest<{ items: FileEntry[] }>(url);
      if (request !== listRequestRef.current) return;
      setItems(res.items);
      if (quiet) {
        const present = new Set(res.items.map((item) => item.relPath));
        setSelected((prev) => (prev.every((p) => present.has(p)) ? prev : prev.filter((p) => present.has(p))));
      } else {
        setSelected([]);
      }
    } catch (err: unknown) {
      if (!quiet) setError((err as Error).message || 'Failed to load directory.');
    } finally {
      if (request === listRequestRef.current) setLoading(false);
    }
  }, [activeView, isAdmin, scope, diskId, relPath, search, sortBy, sortDir]);

  useEffect(() => {
    if (loading || !items.some((item) => item.sizePending)) return;
    const timer = setTimeout(() => void loadDirectory(true), 2000);
    return () => clearTimeout(timer);
  }, [items, loading, loadDirectory]);

  useEffect(() => {
    loadDisks(false);
    loadTrash(true);
    if (!isAdmin) return;
    const handleStorageChanged = () => {
      loadDisks(true);
      if (activeView === 'files') loadDirectory(true);
    };
    window.addEventListener('monolith-storage-changed', handleStorageChanged);
    const timer = setInterval(() => loadDisks(false), 5000);
    return () => {
      window.removeEventListener('monolith-storage-changed', handleStorageChanged);
      clearInterval(timer);
    };
  }, [loadDisks, loadTrash, loadDirectory, activeView, isAdmin]);

  useEffect(() => {
    if (activeView === 'files') {
      loadDirectory();
    } else {
      loadTrash();
    }
  }, [activeView, loadDirectory, loadTrash]);

  useEffect(() => {
    if (loading || activeView !== 'files' || !highlightedRelPath) return;
    const match = items.find((entry) => entry.relPath === highlightedRelPath);
    if (!match || !directoryBodyRef.current) return;
    const el = directoryBodyRef.current.querySelector<HTMLElement>(
      `[data-finder-item="${CSS.escape(highlightedRelPath)}"]`
    );
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [loading, activeView, highlightedRelPath, items]);

  useEffect(() => {
    if (uploadRevision > 0) {
      if (activeView === 'files') loadDirectory(true);
      else loadTrash(true);
      if (isAdmin) loadDisks(false);
    }
  }, [uploadRevision, activeView, loadDirectory, loadTrash, loadDisks, isAdmin]);

  useEffect(() => {
    const onFilesChanged = () => {
      if (activeView === 'files') loadDirectory(true);
      else loadTrash(true);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltPressed(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltPressed(false);
    };
    const onWindowBlur = () => setAltPressed(false);
    window.addEventListener('monolith-files-changed', onFilesChanged);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('monolith-files-changed', onFilesChanged);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [activeView, loadDirectory, loadTrash]);

  useEffect(() => {
    setSearch('');
  }, [scope, diskId, relPath]);

  useEffect(() => {
    apiRequest<{ views: Record<string, 'list' | 'grid'> }>('/api/files/views')
      .then((res) => setViews((prev) => ({ ...res.views, ...prev })))
      .catch(() => {});
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const viewKey = `${scope === 'disk' && diskId ? `disk:${diskId}` : 'personal'}:${relPath}`;
  const viewMode = views[viewKey] || 'list';
  const setViewMode = (view: 'list' | 'grid') => {
    setViews((prev) => ({ ...prev, [viewKey]: view }));
    apiRequest('/api/files/views', { method: 'PUT', body: JSON.stringify({ key: viewKey, view }) }).catch(() => {});
  };

  const activeDisk = isAdmin && scope === 'disk' ? disks.find((d) => d.id === diskId) || null : null;

  useEffect(() => {
    if (isAdmin && scope === 'disk' && diskId && disks.length >= 0 && !loading && !activeDisk && error) {
      // keep error visible cleanly so user knows external disk disconnected/unmounted
    }
  }, [isAdmin, scope, diskId, disks.length, loading, activeDisk, error]);
  const canWrite =
    activeView === 'files' &&
    (scope === 'personal' || (isAdmin && scope === 'disk' && Boolean(activeDisk && !activeDisk.readOnly)));

  const effectiveTrashCount = Math.max(trashCount, trashItems.length);
  const trashHasItems = effectiveTrashCount > 0;

  const homeLocationLabel = isAdmin ? t('finder.home') : user.displayName || user.username;
  const sourceKey = scope === 'disk' && diskId ? `disk:${diskId}` : 'personal';
  const rootDisplayLabel =
    scope === 'personal' ? homeLocationLabel : activeDisk?.label || 'Disk Partition';

  const dispatchCollectedUpload = (collected: CollectedUploadPayload) => {
    if (
      activeView !== 'files' ||
      (collected.items.length === 0 && collected.dirs.length === 0 && collected.preFailures.length === 0)
    ) {
      return;
    }
    if (!canWrite) {
      setError(
        scope === 'disk'
          ? 'This disk or partition is mounted read-only.'
          : 'You have read-only access to this location.'
      );
      return;
    }
    setError('');
    const target = {
      scope: (isAdmin ? scope : 'personal') as FileScope,
      diskId: isAdmin ? diskId : undefined,
      diskLabel: activeDisk?.label,
      targetRelPath: relPath,
    };
    void (async () => {
      const choice = await askConflicts(target.scope, target.diskId, target.targetRelPath, collected.items.map((i) => i.relativePath));
      if (choice === null) return;
      let files = collected.items;
      if (choice.mode === 'skip') {
        const taken = new Set(choice.existing);
        files = files.filter((i) => !taken.has(i.relativePath));
        if (files.length === 0 && collected.dirs.length === 0 && collected.preFailures.length === 0) return;
      }
      onStartUpload?.({
        ...target,
        items: files,
        dirs: collected.dirs,
        preFailures: collected.preFailures,
        label: collected.label,
        conflict: choice.mode === 'replace' ? 'replace' : undefined,
      });
    })();
  };

  // Nama yang sudah ada di tujuan; bila ada, pengguna memilih lewati, timpa, atau duplikat.
  const askConflicts = async (
    destScope: FileScope,
    destDiskId: string | undefined,
    destPath: string,
    names: string[]
  ): Promise<{ mode: ConflictChoice; existing: string[] } | null> => {
    const existing: string[] = [];
    try {
      for (let i = 0; i < names.length; i += 400) {
        const res = await apiRequest<{ existing: string[] }>('/api/files/conflicts', {
          method: 'POST',
          body: JSON.stringify({ destScope, destDiskId, destPath, items: names.slice(i, i + 400) }),
        });
        existing.push(...res.existing);
      }
    } catch (err: unknown) {
      setError((err as Error).message);
      return null;
    }
    if (existing.length === 0) return { mode: 'keep', existing };
    const mode = await new Promise<ConflictChoice | null>((done) => setConflict({ names: existing, done }));
    setConflict(null);
    return mode === null ? null : { mode, existing };
  };

  // Salin atau pindah berjalan di belakang layar; kemajuannya muncul sebagai notifikasi.
  const startTransfer = async (request: {
    mode: 'copy' | 'move';
    items: string[];
    srcScope: FileScope;
    srcDiskId?: string;
    destScope: FileScope;
    destDiskId?: string;
    destPath: string;
  }) => {
    const parentOf = (rel: string) => rel.slice(0, Math.max(0, rel.lastIndexOf('/')));
    const sameFolder =
      request.srcScope === request.destScope &&
      (request.srcDiskId || '') === (request.destDiskId || '') &&
      request.items.every((rel) => parentOf(rel) === request.destPath);
    let conflictMode: ConflictChoice = 'keep';
    if (!sameFolder) {
      const names = request.items.map((rel) => rel.slice(rel.lastIndexOf('/') + 1));
      const choice = await askConflicts(request.destScope, request.destDiskId, request.destPath, names);
      if (choice === null) return;
      conflictMode = choice.mode;
    }
    setError('');
    const pending = apiRequest('/api/files/transfer', {
      method: 'POST',
      body: JSON.stringify({ ...request, conflict: conflictMode }),
    });
    window.setTimeout(requestJobsPoll, 150);
    try {
      await pending;
    } catch (err: unknown) {
      setError((err as Error).message || 'Transfer failed.');
    }
    requestJobsPoll();
    await loadDirectory(true);
    notifyAllFindersChanged();
  };

  const notifyAllFindersChanged = useCallback(() => {
    onDataChanged?.();
    window.dispatchEvent(new CustomEvent('monolith-files-changed'));
  }, [onDataChanged]);

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalInput.trim()) return;
    try {
      await apiRequest('/api/files/folder', {
        method: 'POST',
        body: JSON.stringify({
          scope,
          diskId,
          parentPath: relPath,
          name: modalInput.trim(),
        }),
      });
      setModalMode(null);
      setModalInput('');
      await loadDirectory();
      notifyAllFindersChanged();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalInput.trim()) return;
    const fname = modalInput.trim().includes('.') ? modalInput.trim() : `${modalInput.trim()}.md`;
    try {
      await apiRequest('/api/files/create-text', {
        method: 'POST',
        body: JSON.stringify({
          scope,
          diskId,
          parentPath: relPath,
          name: fname,
          content: noteContent,
        }),
      });
      setModalMode(null);
      setModalInput('');
      setNoteContent('');
      await loadDirectory();
      notifyAllFindersChanged();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !modalInput.trim()) return;
    try {
      await apiRequest('/api/files/rename', {
        method: 'POST',
        body: JSON.stringify({
          scope,
          diskId,
          relPath: renameTarget.relPath,
          newName: modalInput.trim(),
        }),
      });
      setModalMode(null);
      setRenameTarget(null);
      setModalInput('');
      await loadDirectory();
      notifyAllFindersChanged();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const handleDelete = async (targetPaths: string[]) => {
    if (targetPaths.length === 0) return;
    // Daftar langsung dirapikan; pemindahan ke Trash berlanjut di belakang layar.
    const removed = new Set(targetPaths);
    setItems((prev) => prev.filter((item) => !removed.has(item.relPath)));
    setSelected([]);
    const pending = apiRequest('/api/files/delete', {
      method: 'POST',
      body: JSON.stringify({ scope, diskId, items: targetPaths }),
    });
    window.setTimeout(requestJobsPoll, 150);
    try {
      await pending;
    } catch (err: unknown) {
      setError((err as Error).message);
    }
    requestJobsPoll();
    await Promise.all([loadDirectory(true), loadTrash(true)]);
    notifyAllFindersChanged();
  };

  const handleTransfer = (e: React.FormEvent) => {
    e.preventDefault();
    if (selected.length === 0) return;
    const toDisk = transferTargetKey.startsWith('disk:');
    setModalMode(null);
    void startTransfer({
      mode: transferMode,
      items: selected,
      srcScope: scope,
      srcDiskId: diskId,
      destScope: toDisk ? 'disk' : 'personal',
      destDiskId: toDisk ? transferTargetKey.slice(5) : undefined,
      destPath: transferPath,
    });
  };

  const handleRestoreTrash = async (id: string) => {
    setError('');
    try {
      await apiRequest('/api/files/trash/restore', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      await loadTrash();
      notifyAllFindersChanged();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const handlePurgeTrashItem = async (id: string) => {
    setError('');
    try {
      await apiRequest(`/api/files/trash/${id}`, { method: 'DELETE' });
      await loadTrash();
      notifyAllFindersChanged();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const handleEmptyTrash = async () => {
    setError('');
    setConfirmEmptyTrash(false);
    const pending = apiRequest('/api/files/trash/empty', { method: 'POST', body: JSON.stringify({}) });
    window.setTimeout(requestJobsPoll, 150);
    try {
      await pending;
    } catch (err: unknown) {
      setError((err as Error).message);
    }
    requestJobsPoll();
    await loadTrash(true);
    notifyAllFindersChanged();
  };

  const resolveInternalDragPayload = (dt: DataTransfer | null): InternalFinderDragPayload | null => {
    if (dt) {
      try {
        const raw = dt.getData(FINDER_DRAG_MIME);
        if (raw) {
          const parsed = JSON.parse(raw) as InternalFinderDragPayload;
          if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) {
            return parsed;
          }
        }
      } catch {
        // Ignore malformed transfer data and fall back to activeInternalFinderDrag
      }
    }
    return activeInternalFinderDrag;
  };

  const hasInternalFinderDrag = (dt: DataTransfer | null): boolean => {
    if (activeInternalFinderDrag && activeInternalFinderDrag.items.length > 0) return true;
    return Boolean(dt && Array.from(dt.types || []).includes(FINDER_DRAG_MIME));
  };

  const canDropIntoFolder = (payload: InternalFinderDragPayload | null, folderRelPath: string): boolean => {
    if (!canWrite || !payload || payload.items.length === 0) return false;
    const sameScope = payload.scope === scope && (payload.diskId || '') === (diskId || '');
    if (!sameScope) return true;
    return !payload.items.some(
      (srcRel) => folderRelPath === srcRel || folderRelPath.startsWith(`${srcRel}/`)
    );
  };

  const executeInternalDropTransfer = async (
    payload: InternalFinderDragPayload,
    destRelDir: string,
    mode: 'move' | 'copy'
  ) => {
    if (!canWrite || payload.items.length === 0) return;
    const sameScope = payload.scope === scope && (payload.diskId || '') === (diskId || '');
    if (mode === 'move' && sameScope && payload.sourceRelDir === destRelDir) {
      return;
    }
    await startTransfer({
      mode,
      items: payload.items,
      srcScope: payload.scope,
      srcDiskId: payload.diskId,
      destScope: isAdmin ? scope : 'personal',
      destDiskId: isAdmin ? diskId : undefined,
      destPath: destRelDir,
    });
  };

  const handleEntryDragStart = (e: React.DragEvent, entry: FileEntry) => {
    if (activeView !== 'files' || entry.isPermanent) {
      e.preventDefault();
      return;
    }
    const dragItems = selected.includes(entry.relPath)
      ? selected.filter((rel) => {
          const match = items.find((i) => i.relPath === rel);
          return !match?.isPermanent;
        })
      : [entry.relPath];
    if (dragItems.length === 0) {
      e.preventDefault();
      return;
    }
    const payload: InternalFinderDragPayload = {
      sourceWindowId: effectiveWindowId,
      scope: isAdmin ? scope : 'personal',
      diskId: isAdmin ? diskId : undefined,
      sourceRelDir: relPath,
      items: dragItems,
    };
    activeInternalFinderDrag = payload;
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData(FINDER_DRAG_MIME, JSON.stringify(payload));
    e.dataTransfer.setData('text/plain', dragItems.join('\n'));
  };

  const handleEntryDragEnd = () => {
    activeInternalFinderDrag = null;
    setDragActive(false);
    setInternalDragMode(null);
    setDropTargetFolder(null);
  };

  const touch = () => window.matchMedia('(pointer: coarse)').matches;

  const clickEntry = (e: React.MouseEvent, entry: FileEntry) => {
    e.stopPropagation();
    if (touch()) {
      if (Date.now() - handledContextRef.current < 700) return; // baru saja tahan lama
      openEntry(entry);
      return;
    }
    if (e.shiftKey && anchorRef.current) {
      const order = items.map((i) => i.relPath);
      const a = order.indexOf(anchorRef.current);
      const b = order.indexOf(entry.relPath);
      if (a >= 0 && b >= 0) {
        setSelected(order.slice(Math.min(a, b), Math.max(a, b) + 1));
        return;
      }
    }
    anchorRef.current = entry.relPath;
    if (e.ctrlKey || e.metaKey) {
      setSelected((prev) => (prev.includes(entry.relPath) ? prev.filter((p) => p !== entry.relPath) : [...prev, entry.relPath]));
    } else {
      setSelected([entry.relPath]);
    }
  };

  // Blok: tahan tombol kanan (atau kiri di ruang kosong) lalu geser.
  const startMarquee = (e: React.MouseEvent<HTMLDivElement>) => {
    const button = e.button;
    const onItem = (e.target as HTMLElement).closest('[data-finder-item]');
    if (button !== 0 && button !== 2) return;
    if (button === 0 && (onItem || (e.target as HTMLElement).closest('button, a, input, th'))) return;
    const body = e.currentTarget;
    const start = { x: e.clientX, y: e.clientY };
    const additive = e.ctrlKey || e.metaKey ? selected : [];
    const targetPath = onItem?.getAttribute('data-finder-item') ?? null;
    let dragged = false;
    if (button === 2) rightDownRef.current = true;
    rootRef.current?.focus({ preventScroll: true });

    const move = (ev: MouseEvent) => {
      if (!dragged && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 6) return;
      dragged = true;
      ev.preventDefault();
      const bounds = body.getBoundingClientRect();
      const box = {
        left: Math.max(bounds.left, Math.min(start.x, ev.clientX)),
        top: Math.max(bounds.top, Math.min(start.y, ev.clientY)),
        right: Math.min(bounds.right, Math.max(start.x, ev.clientX)),
        bottom: Math.min(bounds.bottom, Math.max(start.y, ev.clientY)),
      };
      setMarquee({ left: box.left, top: box.top, width: box.right - box.left, height: box.bottom - box.top });
      const hit: string[] = [];
      body.querySelectorAll<HTMLElement>('[data-finder-item]').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top) {
          hit.push(el.getAttribute('data-finder-item') as string);
        }
      });
      setSelected([...new Set([...additive, ...hit])]);
    };
    const up = (ev: MouseEvent) => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      setMarquee(null);
      if (button === 2) {
        rightDownRef.current = false;
        handledContextRef.current = Date.now();
        if (!dragged) {
          const entry = items.find((i) => i.relPath === targetPath) || null;
          if (entry) {
            if (!selected.includes(entry.relPath)) setSelected([entry.relPath]);
          } else {
            setSelected([]);
          }
          setMenu({ x: ev.clientX, y: ev.clientY, entry });
        }
      } else if (!dragged && !additive.length) {
        setSelected([]);
      }
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    if (button === 0) e.preventDefault();
  };

  const copySelection = (paths: string[]) => {
    if (paths.length > 0) setFileClipboard({ scope, diskId, items: paths });
  };

  /** Tempel selalu menyalin; nama yang sama memunculkan pilihan lewati/timpa/duplikat. */
  const paste = (destPath: string) => {
    const clip = getFileClipboard();
    if (!clip || !canWrite) return;
    void startTransfer({
      mode: 'copy',
      items: clip.items,
      srcScope: clip.scope,
      srcDiskId: clip.diskId,
      destScope: scope,
      destDiskId: diskId,
      destPath,
    });
  };

  // Layar sentuh tidak punya klik kanan; tahan lama membuka menu yang sama.
  const pressRef = useRef<number | null>(null);
  const cancelPress = () => {
    if (pressRef.current !== null) window.clearTimeout(pressRef.current);
    pressRef.current = null;
  };
  const startPress = (e: React.TouchEvent) => {
    cancelPress();
    if (activeView !== 'files' || e.touches.length !== 1) return;
    const { clientX: x, clientY: y } = e.touches[0];
    const path = (e.target as HTMLElement).closest('[data-finder-item]')?.getAttribute('data-finder-item');
    pressRef.current = window.setTimeout(() => {
      const entry = items.find((i) => i.relPath === path) || null;
      handledContextRef.current = Date.now();
      setSelected(entry ? [entry.relPath] : []);
      setMenu({ x, y, entry });
    }, 550);
  };

  const onKeyDownInFinder = (e: React.KeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || activeView !== 'files' || modalMode) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSelected(items.map((i) => i.relPath));
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      copySelection(selected);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      paste(relPath);
    } else if (e.key === 'Escape') {
      setSelected([]);
    } else if (e.key === 'Enter' && selected.length === 1) {
      const entry = items.find((i) => i.relPath === selected[0]);
      if (entry) openEntry(entry);
    } else if (e.key === 'Delete' && canWrite && selected.length > 0 && !selectionHasPermanent) {
      void handleDelete(selected);
    }
  };

  const openFileItem = (entry: FileEntry) => {
    if (
      onOpenMediaFile &&
      (entry.category === 'image' || entry.category === 'video' || entry.category === 'audio')
    ) {
      const siblings = items.filter((item) => !item.isDir && item.category === entry.category);
      onOpenMediaFile(entry, siblings.length > 0 ? siblings : [entry]);
      return;
    }
    setPreviewFile(entry);
  };

  const openEntry = (entry: FileEntry) => {
    if (entry.isDir) {
      setHighlightedRelPath(null);
      setRelPath(entry.relPath);
    } else {
      openFileItem(entry);
    }
  };

  const selectedEntries = items.filter((i) => selected.includes(i.relPath));
  const selectionHasPermanent = selectedEntries.some((i) => i.isPermanent);
  const breadcrumbs = getBreadcrumbs(relPath);

  const sizeLabel = (entry: FileEntry) =>
    entry.isDir && entry.sizePending ? '…' : formatBytes(entry.sizeBytes);

  const openTransfer = (mode: 'copy' | 'move') => {
    setTransferMode(mode);
    setTransferTargetKey('personal');
    setTransferPath('');
    setModalMode('transfer');
  };

  const openContextMenu = (e: React.MouseEvent, entry: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();
    // Klik kanan dengan mouse ditangani saat tombol dilepas (bisa jadi sedang memblok).
    if (rightDownRef.current || Date.now() - handledContextRef.current < 400) return;
    if (!selected.includes(entry.relPath)) setSelected([entry.relPath]);
    setMenu({ x: e.clientX, y: e.clientY, entry });
  };

  const openShare = (entry: FileEntry) => {
    if (entry.isDir) {
      setShareTarget({ path: entry.relPath, name: entry.name });
      return;
    }
    const path = entry.relPath.slice(0, Math.max(0, entry.relPath.lastIndexOf('/')));
    setShareTarget({ path, name: path.split('/').pop() || '', file: entry.name });
  };

  const setAsWallpaper = async (entry: FileEntry) => {
    setError('');
    setNotice('');
    try {
      const response = await fetch(getFileStreamUrl({ scope, diskId, relPath: entry.relPath }), { credentials: 'same-origin' });
      if (!response.ok) throw new Error('Failed to read the picture.');
      const form = new FormData();
      form.append('wallpaper', await response.blob(), entry.name);
      const res = await apiRequest<{ preferences: UserPreferences }>('/api/settings/wallpaper', { method: 'POST', body: form });
      await onUpdatePreferences?.(res.preferences);
      setNotice(t('finder.wallpaperSet'));
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const contextItems = (entry: FileEntry): MenuItem[] => {
    const many = selected.length > 1;
    const movable = canWrite && !selectionHasPermanent;
    const list: MenuItem[] = [];
    if (!many) list.push({ label: t('finder.open'), testId: 'menu-open', onSelect: () => openEntry(entry) });
    list.push({ label: t('finder.copyTo'), testId: 'menu-copy', onSelect: () => openTransfer('copy') });
    if (movable) list.push({ label: t('finder.moveTo'), testId: 'menu-move', onSelect: () => openTransfer('move') });
    list.push({ label: t('finder.copy'), testId: 'menu-clipboard-copy', onSelect: () => copySelection(selected.length ? selected : [entry.relPath]) });
    if (canWrite && getFileClipboard()) {
      list.push({ label: t('finder.paste'), testId: 'menu-paste', onSelect: () => paste(!many && entry.isDir ? entry.relPath : relPath) });
    }
    list.push({ label: t('finder.clear'), testId: 'menu-clear', onSelect: () => setSelected([]) });
    if (!many) {
      if (isAdmin) list.push({ label: t('finder.shareSmb'), testId: 'menu-share', onSelect: () => openShare(entry) });
      if (movable) {
        list.push({
          label: t('finder.rename'),
          testId: 'menu-rename',
          onSelect: () => {
            setRenameTarget(entry);
            setModalInput(entry.name);
            setModalMode('rename');
          },
        });
      }
      list.push({ label: t('finder.properties'), testId: 'menu-properties', onSelect: () => setInfoItem(entry) });
    }
    const extra: MenuItem[] = [];
    if (!many && !entry.isDir) {
      extra.push({
        label: t('finder.download'),
        testId: 'menu-download',
        onSelect: () => {
          const link = document.createElement('a');
          link.href = getFileStreamUrl({ scope, diskId, relPath: entry.relPath, download: true });
          link.download = entry.name;
          link.click();
          onRecordDownload?.({ name: entry.name, scope, diskId, diskLabel: activeDisk?.label, relPath: entry.relPath, sizeBytes: entry.sizeBytes });
        },
      });
    }
    if (!many && entry.category === 'image' && onUpdatePreferences) {
      extra.push({ label: t('finder.setWallpaper'), testId: 'menu-wallpaper', onSelect: () => void setAsWallpaper(entry) });
    }
    if (movable) extra.push({ label: t('finder.delete'), testId: 'menu-delete', onSelect: () => void handleDelete(selected) });
    return extra.length ? [...list, 'separator', ...extra] : list;
  };

  /** Menu untuk klik kanan di ruang kosong. */
  const blankItems = (): MenuItem[] => {
    const list: MenuItem[] = [];
    if (onOpenNewWindow) list.push({ label: t('finder.newWindow'), testId: 'finder-new-window-btn', onSelect: onOpenNewWindow });
    if (canWrite) {
      list.push(
        { label: t('finder.newFolder'), testId: 'menu-new-folder', onSelect: () => { setModalInput(''); setModalMode('newFolder'); } },
        { label: t('finder.newFile'), testId: 'menu-new-file', onSelect: () => { setModalInput(''); setNoteContent(''); setModalMode('newNote'); } },
        { label: t('finder.uploadFolder'), testId: 'menu-upload-folder', onSelect: () => folderInputRef.current?.click() },
        { label: t('finder.uploadFiles'), testId: 'menu-upload-files', onSelect: () => fileInputRef.current?.click() }
      );
    }
    return list;
  };

  const sortHeader = (key: typeof sortBy, label: string, className = '', right = false) => (
    <th
      aria-sort={sortBy === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`py-2 font-medium ${right ? 'text-right' : ''} ${className}`}
    >
      <button
        type="button"
        data-testid={`sort-${key}`}
        onClick={() => {
          if (sortBy === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
          else {
            setSortBy(key);
            setSortDir('asc');
          }
        }}
        className={`inline-flex items-center gap-1 rounded px-1 -mx-1 ${sortBy === key ? 'text-accent font-semibold' : 'hover:text-accent'}`}
      >
        {label}
        {sortBy === key && (sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
      </button>
    </th>
  );

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDownInFinder}
      data-testid="finder-window-root"
      data-finder-window-id={effectiveWindowId}
      className="outline-none relative flex h-full w-full overflow-hidden bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100"
      onDragOver={(e) => {
        if (activeView !== 'files' || !canWrite) return;
        const internal = hasInternalFinderDrag(e.dataTransfer);
        if (internal) {
          const payload = activeInternalFinderDrag;
          const mode: 'move' | 'copy' = e.altKey || altPressed ? 'copy' : 'move';
          const sameDir =
            payload &&
            payload.scope === scope &&
            (payload.diskId || '') === (diskId || '') &&
            payload.sourceRelDir === relPath;
          if (sameDir && mode === 'move') {
            setDragActive(false);
            setInternalDragMode(null);
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = mode;
          setInternalDragMode(mode);
          setDragActive(true);
          return;
        }
        e.preventDefault();
        setInternalDragMode(null);
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragActive(false);
          setInternalDragMode(null);
          setDropTargetFolder(null);
        }
      }}
      onDrop={async (e) => {
        e.preventDefault();
        const mode: 'move' | 'copy' = e.altKey || altPressed ? 'copy' : 'move';
        const internalPayload = hasInternalFinderDrag(e.dataTransfer)
          ? resolveInternalDragPayload(e.dataTransfer)
          : null;
        setDragActive(false);
        setInternalDragMode(null);
        setDropTargetFolder(null);
        activeInternalFinderDrag = null;

        if (activeView !== 'files') return;
        if (internalPayload) {
          await executeInternalDropTransfer(internalPayload, relPath, mode);
          return;
        }
        const collected = await collectFromDataTransfer(e.dataTransfer);
        dispatchCollectedUpload(collected);
      }}
    >
      {/* Hidden File & Folder Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            dispatchCollectedUpload(collectFromFileList(e.target.files));
          }
          e.target.value = '';
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            dispatchCollectedUpload(collectFromFileList(e.target.files));
          }
          e.target.value = '';
        }}
      />

      {/* Sidebar */}
      {sidebarOpen && (
        <aside className="absolute inset-y-0 left-0 z-20 flex w-60 flex-col justify-between shadow-2xl sm:static sm:w-56 sm:shadow-none shrink-0 border-r border-neutral-200 dark:border-neutral-800 bg-neutral-50/95 dark:bg-neutral-900/95 sm:bg-neutral-50/70 sm:dark:bg-neutral-900/50 backdrop-blur-md p-3 overflow-y-auto monolith-scrollbar">
          <div>
            <div className="flex items-center justify-between px-2 mb-2">
              <p className="text-[11px] font-semibold tracking-wider uppercase text-neutral-500 dark:text-neutral-400">
                {t('finder.locations')}
              </p>
              <div className="flex items-center gap-1">
                {isAdmin && (
                  <>
                    {onOpenStorageManager && (
                      <button
                        type="button"
                        aria-label="Open Storage Manager"
                        title={t('storage.title')}
                        onClick={onOpenStorageManager}
                        className="p-1 rounded hover:bg-neutral-200 dark:hover:bg-neutral-800 text-neutral-500 dark:text-neutral-400"
                      >
                        <HardDrive className="w-3 h-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="Refresh drives"
                      title="Scan disks and partitions"
                      onClick={() => loadDisks(true)}
                      className="p-1 rounded hover:bg-neutral-200 dark:hover:bg-neutral-800 text-neutral-500 dark:text-neutral-400"
                    >
                      <RefreshCw className={`w-3 h-3 ${disksRefreshing ? 'animate-spin' : ''}`} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  aria-label="Close sidebar"
                  onClick={() => setSidebarOpen(false)}
                  className="sm:hidden p-1 rounded hover:bg-neutral-200 dark:hover:bg-neutral-800"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="space-y-1">
              {/* Home / User Dedicated Folder */}
              <button
                type="button"
                data-testid="sidebar-location-home"
                onClick={() => {
                  setActiveView('files');
                  setScope('personal');
                  setDiskId(undefined);
                  setRelPath('');
                  setHighlightedRelPath(null);
                  if (window.innerWidth < 640) setSidebarOpen(false);
                }}
                className={`w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs font-medium transition-colors ${
                  activeView === 'files' && scope === 'personal'
                    ? 'monolith-accent shadow-sm'
                    : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-800'
                }`}
              >
                <HomeLocationIcon className="w-4 h-4 shrink-0" strokeWidth={1.85} />
                <span className="truncate">{homeLocationLabel}</span>
              </button>

              {/* Detected Secondary Disks & Partitions (Master Administrator only) */}
              {isAdmin &&
                disks.map((disk) => {
                  const isActive = activeView === 'files' && scope === 'disk' && diskId === disk.id;
                  return (
                    <button
                      key={disk.id}
                      type="button"
                      data-testid={`sidebar-location-${disk.id}`}
                      onClick={() => {
                        setActiveView('files');
                        setScope('disk');
                        setDiskId(disk.id);
                        setRelPath('');
                        setHighlightedRelPath(null);
                        if (window.innerWidth < 640) setSidebarOpen(false);
                      }}
                      className={`w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        isActive
                          ? 'monolith-accent shadow-sm'
                          : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-800'
                      }`}
                    >
                      <DiskPartitionIcon className="w-4 h-4 shrink-0" strokeWidth={1.8} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-xs font-medium truncate">{disk.label}</span>
                          <span
                            className={`text-[9px] font-mono uppercase tracking-wider shrink-0 ${
                              isActive ? 'opacity-80' : 'text-neutral-400 dark:text-neutral-500'
                            }`}
                          >
                            {disk.fsType}
                          </span>
                        </div>
                        <p
                          className={`text-[10px] tabular-nums truncate ${
                            isActive ? 'opacity-75' : 'text-neutral-500 dark:text-neutral-400'
                          }`}
                        >
                          {disk.readOnly
                            ? t('finder.readOnly')
                            : disk.totalBytes > 0
                              ? t('finder.free', { size: formatBytes(disk.freeBytes) })
                              : disk.mountPoint}
                        </p>
                      </div>
                    </button>
                  );
                })}
            </div>
          </div>

          {/* Integrated Trash below Locations */}
          <div className="mt-4 pt-3 border-t border-neutral-200 dark:border-neutral-800">
            <button
              type="button"
              data-testid="sidebar-trash-button"
              data-trash-state={trashHasItems ? 'full' : 'empty'}
              onClick={() => {
                setActiveView('trash');
                setSelected([]);
                setError('');
                if (window.innerWidth < 640) setSidebarOpen(false);
              }}
              className={`w-full flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs font-medium transition-colors ${
                activeView === 'trash'
                  ? 'monolith-accent shadow-sm'
                  : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-800'
              }`}
            >
              <span className="flex items-center gap-2.5 truncate">
                {trashHasItems ? (
                  <TrashFullIcon className="w-4 h-4 shrink-0" strokeWidth={1.8} />
                ) : (
                  <TrashEmptyIcon className="w-4 h-4 shrink-0" strokeWidth={1.8} />
                )}
                <span>{t('finder.trash')}</span>
              </span>
              {trashHasItems && (
                <span
                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-mono tabular-nums ${
                    activeView === 'trash'
                      ? 'bg-white/20 text-white dark:bg-black/15 dark:text-neutral-950'
                      : 'bg-neutral-200 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-200'
                  }`}
                >
                  {effectiveTrashCount}
                </span>
              )}
            </button>
          </div>
        </aside>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        {activeView === 'trash' ? (
          <>
            {/* Trash Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 dark:border-neutral-800 px-4 py-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => setSidebarOpen((v) => !v)}
                  aria-label="Toggle sidebar"
                  className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <PanelLeft className="w-4 h-4" />
                </button>
                <div className="flex items-center gap-2">
                  {trashHasItems ? (
                    <TrashFullIcon className="w-4 h-4 text-neutral-800 dark:text-neutral-200" strokeWidth={1.8} />
                  ) : (
                    <TrashEmptyIcon className="w-4 h-4 text-neutral-600 dark:text-neutral-400" strokeWidth={1.8} />
                  )}
                  <div>
                    <h2 className="text-sm font-semibold leading-tight">{t('finder.trash')}</h2>
                    <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                      {t('finder.trashDesc')}
                    </p>
                  </div>
                </div>
              </div>

              {trashItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => setConfirmEmptyTrash(true)}
                  disabled={emptying}
                  className="disabled:opacity-40 monolith-btn inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <TrashEmptyIcon className="w-3.5 h-3.5" />
                  {t('finder.emptyTrash')}
                </button>
              )}
            </div>

            {error && (
              <div role="alert" className="flex items-center justify-between border-b border-neutral-300 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 px-4 py-2 text-xs">
                <span>{error}</span>
                <button type="button" aria-label="Dismiss error" onClick={() => setError('')} className="p-1">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className="flex-1 min-h-0 overflow-y-auto monolith-scrollbar p-5">
              {trashLoading ? (
                <div className="space-y-2">
                  {[1, 2].map((i) => (
                    <div key={i} className="h-14 rounded-xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
                  ))}
                </div>
              ) : trashItems.length === 0 ? (
                <div className="flex h-full min-h-[240px] flex-col items-center justify-center text-center">
                  <TrashEmptyIcon className="w-11 h-11 text-neutral-300 dark:text-neutral-700 mb-3" strokeWidth={1.5} />
                  <p className="text-sm font-medium">{t('finder.trashEmptyTitle')}</p>
                  <p className="text-xs text-neutral-500 mt-1">
                    {isAdmin ? t('finder.trashEmptyDesc') : t('finder.trashEmptyStandardDesc')}
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-neutral-200 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-2xl overflow-hidden">
                  {trashItems.map((item) => {
                    const ownerDisplay = item.owner_display_name || item.owner_username || user.displayName;
                    const homeOriginPrefix = isAdmin
                      ? item.owner_role === 'standard'
                        ? ownerDisplay
                        : t('finder.home')
                      : homeLocationLabel;
                    const originLabel =
                      item.original_scope === 'personal'
                        ? `${homeOriginPrefix}/${item.original_rel_path}`
                        : `${disks.find((d) => d.id === item.original_share)?.label || item.original_share || 'Disk'}/${item.original_rel_path}`;
                    return (
                      <div key={item.id} data-testid="trash-item-row" className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <p className="text-sm font-medium truncate">{item.filename}</p>
                            {isAdmin && (item.owner_display_name || item.owner_username) && (
                              <span
                                data-testid="trash-item-owner"
                                className="shrink-0 rounded-md border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-800 px-2 py-0.5 text-[10px] font-medium text-neutral-700 dark:text-neutral-300"
                              >
                                {t('finder.ownerLabel', { owner: ownerDisplay })}
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5 tabular-nums truncate">
                            {t('finder.from', { origin: originLabel })} · {formatBytes(item.size_bytes)} ·{' '}
                            {t('finder.deleted', { time: formatRelativeTime(item.deleted_at) })}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleRestoreTrash(item.id)}
                            className="monolith-accent inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            {t('finder.restore')}
                          </button>
                          <button
                            type="button"
                            onClick={() => handlePurgeTrashItem(item.id)}
                            className="monolith-btn inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                          >
                            {t('finder.deletePermanently')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            {/* Files Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 dark:border-neutral-800 px-3 py-2.5">
              <div className="flex items-center gap-1.5 min-w-0">
                <button
                  type="button"
                  onClick={() => setSidebarOpen((v) => !v)}
                  aria-label="Toggle sidebar"
                  className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <PanelLeft className="w-4 h-4" />
                </button>

                {relPath && (
                  <button
                    type="button"
                    aria-label="Up one folder"
                    onClick={() => {
                      const idx = relPath.lastIndexOf('/');
                      setHighlightedRelPath(null);
                      setRelPath(idx === -1 ? '' : relPath.slice(0, idx));
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <ArrowUpLeft className="w-4 h-4" />
                  </button>
                )}

                {/* Breadcrumbs */}
                <nav aria-label="Breadcrumb" className="flex items-center gap-1 text-xs overflow-x-auto">
                  <button
                    type="button"
                    onClick={() => {
                      setHighlightedRelPath(null);
                      setRelPath('');
                    }}
                    className="inline-flex items-center gap-1.5 rounded px-1.5 py-1 font-semibold hover:bg-neutral-100 dark:hover:bg-neutral-800 whitespace-nowrap"
                  >
                    {scope === 'personal' ? (
                      <HomeLocationIcon className="w-3.5 h-3.5" />
                    ) : (
                      <DiskPartitionIcon className="w-3.5 h-3.5" />
                    )}
                    <span>{rootDisplayLabel}</span>
                    {scope === 'disk' && activeDisk && (
                      <span className="ml-0.5 rounded bg-neutral-200/80 dark:bg-neutral-800 px-1.5 py-0.5 text-[10px] font-mono font-normal text-neutral-600 dark:text-neutral-300">
                        {activeDisk.fsType}
                      </span>
                    )}
                    {scope === 'disk' && activeDisk?.readOnly && (
                      <span className="ml-0.5 rounded bg-neutral-200/80 dark:bg-neutral-800 px-1.5 py-0.5 text-[10px] font-normal text-neutral-600 dark:text-neutral-300">
                        {t('finder.readOnly')}
                      </span>
                    )}
                  </button>
                  {breadcrumbs.map((crumb) => (
                    <React.Fragment key={crumb.path}>
                      <ChevronRight className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                      <button
                        type="button"
                        onClick={() => {
                          setHighlightedRelPath(null);
                          setRelPath(crumb.path);
                        }}
                        className="rounded px-1.5 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800 whitespace-nowrap"
                      >
                        {crumb.label}
                      </button>
                    </React.Fragment>
                  ))}
                </nav>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t('finder.searchPlaceholder')}
                    aria-label={t('finder.searchPlaceholder')}
                    className="w-36 sm:w-44 rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 pl-8 pr-2.5 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-accent dark:focus:ring-accent"
                  />
                </div>

                <div className="flex overflow-hidden rounded-lg border border-neutral-300 dark:border-neutral-700" role="group">
                  {(['list', 'grid'] as const).map((view) => {
                    const Icon = view === 'list' ? List : LayoutGrid;
                    const label = t(view === 'list' ? 'finder.viewList' : 'finder.viewGrid');
                    return (
                      <button
                        key={view}
                        type="button"
                        data-testid={`view-${view}`}
                        aria-label={label}
                        title={label}
                        aria-pressed={viewMode === view}
                        onClick={() => setViewMode(view)}
                        className={`flex h-8 w-9 items-center justify-center ${viewMode === view ? 'monolith-accent' : ''}`}
                      >
                        <Icon className="w-4 h-4" />
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {error && (
              <div role="alert" className="flex items-center justify-between border-b border-neutral-300 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 px-4 py-2 text-xs">
                <span>{error}</span>
                <button type="button" aria-label="Dismiss error" onClick={() => setError('')} className="p-1">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {notice && (
              <div role="status" className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 px-4 py-2 text-xs">
                <span>{notice}</span>
                <button type="button" aria-label="Dismiss message" onClick={() => setNotice('')} className="p-1">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Directory Body */}
            <div
              ref={directoryBodyRef}
              data-testid="finder-body"
              onMouseDown={startMarquee}
              onTouchStart={startPress}
              onTouchMove={cancelPress}
              onTouchEnd={cancelPress}
              onTouchCancel={cancelPress}
              onContextMenu={(e) => {
                e.preventDefault();
                if (rightDownRef.current || Date.now() - handledContextRef.current < 400) return;
                setSelected([]);
                setMenu({ x: e.clientX, y: e.clientY, entry: null });
              }}
              className="flex-1 min-h-0 overflow-y-auto no-scrollbar p-3 select-none"
            >
              {loading ? (
                <div className="space-y-2 p-2">
                  {[1, 2, 3, 4].map((n) => (
                    <div key={n} className="h-10 rounded-lg bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
                  ))}
                </div>
              ) : items.length === 0 ? (
                <div className="flex h-full min-h-[240px] flex-col items-center justify-center text-center p-6">
                  <Folder className="w-10 h-10 text-neutral-300 dark:text-neutral-700 mb-3" strokeWidth={1.5} />
                  <p className="text-sm font-medium text-neutral-800 dark:text-neutral-200">{search.trim() ? t('finder.noResults') : t('finder.emptyFolder')}</p>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1 mb-4">
                    {canWrite
                      ? t('finder.emptyFolderWritable')
                      : t('finder.emptyFolderReadonly')}
                  </p>
                  {canWrite && (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="monolith-accent inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        {t('finder.uploadFiles')}
                      </button>
                      <button
                        type="button"
                        onClick={() => folderInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium"
                      >
                        <FolderUp className="w-3.5 h-3.5" />
                        {t('finder.uploadFolder')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setModalInput('');
                          setModalMode('newFolder');
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium"
                      >
                        <FolderPlus className="w-3.5 h-3.5" />
                        {t('finder.createFolder')}
                      </button>
                    </div>
                  )}
                </div>
              ) : viewMode === 'list' ? (
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-neutral-200 dark:border-neutral-800 text-neutral-500 dark:text-neutral-400">
                      {sortHeader('name', t('finder.colName'))}
                      {sortHeader('type', t('finder.colKind'), 'hidden sm:table-cell')}
                      {sortHeader('size', t('finder.colSize'), 'hidden md:table-cell', true)}
                      {sortHeader('modified', t('finder.colModified'), 'hidden lg:table-cell', true)}
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((entry) => {
                      const isSel = selected.includes(entry.relPath);
                      const isHighlighted = highlightedRelPath === entry.relPath;
                      const isFolderDropTarget = dropTargetFolder === entry.relPath;
                      const canDragEntry = activeView === 'files' && !entry.isPermanent;
                      return (
                        <tr
                          key={entry.relPath}
                          data-finder-item={entry.relPath}
                          data-finder-dir={entry.isDir ? 'true' : 'false'}
                          data-finder-highlighted={isHighlighted ? 'true' : 'false'}
                          draggable={canDragEntry}
                          onClick={(e) => clickEntry(e, entry)}
                          onDoubleClick={() => openEntry(entry)}
                          onContextMenu={(e) => openContextMenu(e, entry)}
                          onDragStart={(e) => handleEntryDragStart(e, entry)}
                          onDragEnd={handleEntryDragEnd}
                          onDragOver={(e) => {
                            if (!entry.isDir) return;
                            const payload = activeInternalFinderDrag;
                            if (!canDropIntoFolder(payload, entry.relPath)) return;
                            e.preventDefault();
                            e.stopPropagation();
                            const mode: 'move' | 'copy' = e.altKey || altPressed ? 'copy' : 'move';
                            e.dataTransfer.dropEffect = mode;
                            setInternalDragMode(mode);
                            setDropTargetFolder(entry.relPath);
                            setDragActive(false);
                          }}
                          onDragLeave={(e) => {
                            if (!entry.isDir) return;
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                              setDropTargetFolder((cur) => (cur === entry.relPath ? null : cur));
                            }
                          }}
                          onDrop={async (e) => {
                            if (!entry.isDir) return;
                            const payload = resolveInternalDragPayload(e.dataTransfer);
                            if (!canDropIntoFolder(payload, entry.relPath)) return;
                            e.preventDefault();
                            e.stopPropagation();
                            const mode: 'move' | 'copy' = e.altKey || altPressed ? 'copy' : 'move';
                            setDropTargetFolder(null);
                            setDragActive(false);
                            setInternalDragMode(null);
                            activeInternalFinderDrag = null;
                            if (payload) {
                              await executeInternalDropTransfer(payload, entry.relPath, mode);
                            }
                          }}
                          className={`border-b border-neutral-100 dark:border-neutral-900 transition-colors ${
                            isFolderDropTarget
                              ? 'bg-neutral-200/80 dark:bg-neutral-800/80 ring-1 ring-inset ring-accent dark:ring-accent'
                              : isHighlighted
                                ? 'bg-neutral-100 dark:bg-neutral-900 ring-2 ring-inset ring-accent dark:ring-accent'
                                : isSel
                                  ? 'bg-accent/15 dark:bg-accent/30'
                                  : 'hover:bg-neutral-50 dark:hover:bg-neutral-900/60'
                          }`}
                        >
                          <td className="py-1.5 pl-2 pr-3 max-w-[280px]">
                            <span className="flex max-w-full items-center gap-2.5 font-medium">
                              <FileVisual entry={entry} scope={scope} diskId={diskId} />
                              <span className="min-w-0">
                                <span className="block truncate">{entry.name}</span>
                                {search.trim() && (
                                  <span className="block truncate text-[10px] font-normal opacity-60">{entry.parentRelPath || rootDisplayLabel}</span>
                                )}
                              </span>
                              {entry.isPermanent && (
                                <span title={t('finder.homeFolderKind')} className="inline-flex shrink-0 items-center opacity-50">
                                  <Lock className="w-3 h-3" />
                                </span>
                              )}
                            </span>
                          </td>
                          <td className="py-2 text-neutral-500 dark:text-neutral-400 capitalize hidden sm:table-cell">
                            {entry.isPermanent
                              ? t('finder.homeFolderKind')
                              : entry.isDir
                                ? t('finder.folderKind')
                                : entry.extension
                                  ? entry.extension.toUpperCase()
                                  : t('finder.fileKind')}
                          </td>
                          <td className="py-2 text-right font-mono tabular-nums text-neutral-600 dark:text-neutral-400 hidden md:table-cell">
                            {sizeLabel(entry)}
                          </td>
                          <td className="py-2 text-right tabular-nums text-neutral-500 dark:text-neutral-400 hidden lg:table-cell">
                            {formatRelativeTime(entry.modifiedAt)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(118px,1fr))] content-start gap-x-2 gap-y-4">
                  {items.map((entry) => {
                    const isSel = selected.includes(entry.relPath);
                    const isHighlighted = highlightedRelPath === entry.relPath;
                    const isFolderDropTarget = dropTargetFolder === entry.relPath;
                    const canDragEntry = activeView === 'files' && !entry.isPermanent;
                    return (
                      <div
                        key={entry.relPath}
                        data-finder-item={entry.relPath}
                        data-finder-dir={entry.isDir ? 'true' : 'false'}
                        data-finder-highlighted={isHighlighted ? 'true' : 'false'}
                        draggable={canDragEntry}
                        onClick={(e) => clickEntry(e, entry)}
                        onDoubleClick={() => openEntry(entry)}
                        onContextMenu={(e) => openContextMenu(e, entry)}
                        onDragStart={(e) => handleEntryDragStart(e, entry)}
                        onDragEnd={handleEntryDragEnd}
                        onDragOver={(e) => {
                          if (!entry.isDir) return;
                          const payload = activeInternalFinderDrag;
                          if (!canDropIntoFolder(payload, entry.relPath)) return;
                          e.preventDefault();
                          e.stopPropagation();
                          const mode: 'move' | 'copy' = e.altKey || altPressed ? 'copy' : 'move';
                          e.dataTransfer.dropEffect = mode;
                          setInternalDragMode(mode);
                          setDropTargetFolder(entry.relPath);
                          setDragActive(false);
                        }}
                        onDragLeave={(e) => {
                          if (!entry.isDir) return;
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            setDropTargetFolder((cur) => (cur === entry.relPath ? null : cur));
                          }
                        }}
                        onDrop={async (e) => {
                          if (!entry.isDir) return;
                          const payload = resolveInternalDragPayload(e.dataTransfer);
                          if (!canDropIntoFolder(payload, entry.relPath)) return;
                          e.preventDefault();
                          e.stopPropagation();
                          const mode: 'move' | 'copy' = e.altKey || altPressed ? 'copy' : 'move';
                          setDropTargetFolder(null);
                          setDragActive(false);
                          setInternalDragMode(null);
                          activeInternalFinderDrag = null;
                          if (payload) {
                            await executeInternalDropTransfer(payload, entry.relPath, mode);
                          }
                        }}
                        title={entry.isDir ? entry.name : `${entry.name} · ${sizeLabel(entry)}`}
                        className="flex flex-col items-center gap-1 self-start text-center"
                      >
                        <span
                          className={`flex items-end justify-center rounded-lg p-1 ${
                            isFolderDropTarget || isHighlighted ? 'ring-2 ring-accent bg-accent/10' : isSel ? 'bg-black/10 dark:bg-white/15' : ''
                          }`}
                        >
                          <FileVisual entry={entry} scope={scope} diskId={diskId} large />
                        </span>
                        <span
                          className={`line-clamp-2 max-w-full break-words rounded px-1.5 text-xs leading-snug ${
                            isSel ? 'bg-accent text-white' : ''
                          }`}
                        >
                          {entry.name}
                        </span>
                        {search.trim() && (
                          <span className="max-w-full truncate text-[10px] text-neutral-500">{entry.parentRelPath || rootDisplayLabel}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Drag & Drop Overlay (Internal Move/Copy or External Upload) */}
      {(dragActive || dropTargetFolder) && (
        <div
          data-testid="finder-drop-overlay"
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-neutral-950/55 backdrop-blur-[2px] border-2 border-dashed border-white m-3 rounded-2xl"
        >
          <div className="rounded-xl border border-white/25 bg-neutral-950/90 px-5 py-3 text-center text-white shadow-xl">
            {internalDragMode ? (
              <>
                {internalDragMode === 'copy' ? (
                  <Copy className="w-7 h-7 mx-auto mb-1.5" />
                ) : (
                  <Move className="w-7 h-7 mx-auto mb-1.5" />
                )}
                <p className="text-sm font-semibold">
                  {internalDragMode === 'copy' ? 'Copy' : 'Move'} →{' '}
                  {dropTargetFolder || relPath || rootDisplayLabel}
                </p>
                <p className="mt-0.5 text-[11px] text-neutral-300">
                  {internalDragMode === 'copy' ? 'Alt held: Copying items' : 'Hold Alt to copy instead of move'}
                </p>
              </>
            ) : (
              <>
                <Upload className="w-8 h-8 mx-auto mb-2" />
                <p className="text-sm font-semibold">
                  {t('finder.dropToUpload', { target: relPath || rootDisplayLabel })}
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {marquee &&
        createPortal(
          <div aria-hidden="true" style={marquee} className="pointer-events-none fixed z-[1080] border border-accent bg-accent/15" />,
          document.body
        )}

      {conflict && <ConflictDialog names={conflict.names} onChoose={conflict.done} />}

      {/* Properties Modal */}
      {infoItem &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => setInfoItem(null)}
          >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-semibold">{t('finder.properties')}</h3>
              <button type="button" onClick={() => setInfoItem(null)} aria-label="Close properties" className="p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
            <dl className="space-y-2.5 text-xs">
              <div className="flex justify-between gap-4">
                <dt className="text-neutral-500">{t('finder.colName')}</dt>
                <dd className="font-medium text-right break-all">{infoItem.name}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-neutral-500">{t('finder.location')}</dt>
                <dd className="font-mono text-right break-all">
                  {infoItem.scope === 'personal'
                    ? homeLocationLabel
                    : disks.find((d) => d.id === infoItem.diskId)?.label || 'Disk'}
                  /{infoItem.relPath}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-neutral-500">{t('finder.mimeType')}</dt>
                <dd className="font-mono text-right">{infoItem.mimeType}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-neutral-500">{t('finder.size')}</dt>
                <dd className="font-mono tabular-nums text-right">
                  {infoItem.isDir && infoItem.sizePending ? '…' : `${formatBytes(infoItem.sizeBytes)} (${infoItem.sizeBytes.toLocaleString()} B)`}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-neutral-500">{t('finder.modified')}</dt>
                <dd className="tabular-nums text-right">{formatDateTime(infoItem.modifiedAt)}</dd>
              </div>
            </dl>
          </div>
        </div>,
        document.body
      )}

      {/* Confirm Empty Trash Modal */}
      {confirmEmptyTrash &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => setConfirmEmptyTrash(false)}
          >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-4"
          >
            <h3 className="text-sm font-semibold">{t('finder.emptyTrashConfirmTitle')}</h3>
            <p className="text-xs text-neutral-600 dark:text-neutral-400">
              {t('finder.emptyTrashConfirmDesc', { count: trashItems.length })}
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setConfirmEmptyTrash(false)} className="px-3 py-1.5 text-xs">
                {t('settings.cancel')}
              </button>
              <button
                type="button"
                onClick={handleEmptyTrash}
                className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium"
              >
                {t('finder.emptyPermanently')}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Action Modals (New Folder, New Note, Rename, Copy/Move) */}
      {modalMode &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => setModalMode(null)}
          >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl"
          >
            {modalMode === 'newFolder' && (
              <form onSubmit={handleCreateFolder} className="space-y-4">
                <h3 className="text-sm font-semibold">{t('finder.createFolder')}</h3>
                <div>
                  <label htmlFor="folder-name-input" className="block text-xs text-neutral-500 mb-1">
                    {t('finder.folderName')}
                  </label>
                  <input
                    id="folder-name-input"
                    type="text"
                    autoFocus
                    required
                    value={modalInput}
                    onChange={(e) => setModalInput(e.target.value)}
                    placeholder="Projects"
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setModalMode(null)} className="rounded-lg px-3 py-1.5 text-xs">
                    {t('settings.cancel')}
                  </button>
                  <button
                    type="submit"
                    className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium"
                  >
                    {t('finder.create')}
                  </button>
                </div>
              </form>
            )}

            {modalMode === 'newNote' && (
              <form onSubmit={handleCreateNote} className="space-y-4">
                <h3 className="text-sm font-semibold">{t('finder.newFile')}</h3>
                <div>
                  <label htmlFor="note-name-input" className="block text-xs text-neutral-500 mb-1">
                    {t('finder.filename')}
                  </label>
                  <input
                    id="note-name-input"
                    type="text"
                    autoFocus
                    required
                    value={modalInput}
                    onChange={(e) => setModalInput(e.target.value)}
                    placeholder="notes.md"
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="note-body-input" className="block text-xs text-neutral-500 mb-1">
                    {t('finder.content')}
                  </label>
                  <textarea
                    id="note-body-input"
                    rows={5}
                    value={noteContent}
                    onChange={(e) => setNoteContent(e.target.value)}
                    placeholder="# Notes..."
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setModalMode(null)} className="rounded-lg px-3 py-1.5 text-xs">
                    {t('settings.cancel')}
                  </button>
                  <button
                    type="submit"
                    className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium"
                  >
                    {t('finder.saveFile')}
                  </button>
                </div>
              </form>
            )}

            {modalMode === 'rename' && (
              <form onSubmit={handleRename} className="space-y-4">
                <h3 className="text-sm font-semibold">{t('finder.renameItem')}</h3>
                <div>
                  <label htmlFor="rename-input" className="block text-xs text-neutral-500 mb-1">
                    {t('finder.newName')}
                  </label>
                  <input
                    id="rename-input"
                    type="text"
                    autoFocus
                    required
                    value={modalInput}
                    onChange={(e) => setModalInput(e.target.value)}
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setModalMode(null)} className="rounded-lg px-3 py-1.5 text-xs">
                    {t('settings.cancel')}
                  </button>
                  <button
                    type="submit"
                    className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium"
                  >
                    {t('finder.rename')}
                  </button>
                </div>
              </form>
            )}

            {modalMode === 'transfer' && (
              <form onSubmit={handleTransfer} className="space-y-4">
                <h3 className="text-sm font-semibold">
                  {transferMode === 'move'
                    ? t('finder.moveTitle', { count: selected.length })
                    : t('finder.copyTitle', { count: selected.length })}
                </h3>
                <FolderPicker
                  homeLabel={homeLocationLabel}
                  disks={isAdmin ? disks.filter((d) => !d.readOnly) : []}
                  location={transferTargetKey}
                  path={transferPath}
                  onChange={(location, folder) => {
                    setTransferTargetKey(location);
                    setTransferPath(folder);
                  }}
                  excluded={{ location: sourceKey, paths: selected }}
                  allowCreate
                />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setModalMode(null)} className="rounded-lg px-3 py-1.5 text-xs">
                    {t('settings.cancel')}
                  </button>
                  <button
                    type="submit"
                    data-testid="transfer-submit"
                    disabled={transferMode === 'move' && transferTargetKey === sourceKey && transferPath === relPath}
                    className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-40"
                  >
                    {transferMode === 'move' ? t('finder.moveHere') : t('finder.copyHere')}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>,
        document.body
      )}

      {menu && (
        <PopupMenu
          x={menu.x}
          y={menu.y}
          items={menu.entry ? contextItems(menu.entry) : blankItems()}
          onClose={() => setMenu(null)}
        />
      )}

      {shareTarget && (
        <ShareDialog
          scope={scope}
          diskId={diskId}
          folderPath={shareTarget.path}
          folderName={shareTarget.name}
          fileName={shareTarget.file}
          onClose={() => setShareTarget(null)}
        />
      )}

      {previewFile && (
        <FilePreviewModal
          file={previewFile}
          onClose={() => setPreviewFile(null)}
          onRecordDownload={onRecordDownload}
        />
      )}
    </div>
  );
};
