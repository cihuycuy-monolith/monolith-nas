import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Camera, Edit3, Folder, FolderUp, HardDrive, Plus, Trash2, UserCheck, UserX, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { FileScope, SafeUser, StorageTargetInfo, UserRole } from '../../types/monolith';
import { apiRequest, deleteUserAvatar, uploadUserAvatar } from '../../utils/api';
import { formatBytes } from '../../utils/format';
import { UserAvatar } from '../UserAvatar';

interface UserAdministrationPanelProps {
  currentUser: SafeUser;
  onBack?: () => void;
  onCurrentUserUpdated?: (user: SafeUser) => void;
}

interface FolderEntry {
  name: string;
  relPath: string;
}

function getParentPath(rel: string): string {
  const parts = rel.split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}

export const UserAdministrationPanel: React.FC<UserAdministrationPanelProps> = ({
  currentUser,
  onBack,
  onCurrentUserUpdated,
}) => {
  const { t } = useI18n();
  const [users, setUsers] = useState<SafeUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [storageTargets, setStorageTargets] = useState<StorageTargetInfo[]>([]);

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [cUsername, setCUsername] = useState('');
  const [cDisplay, setCDisplay] = useState('');
  const [cPassword, setCPassword] = useState('');
  const [cRole, setCRole] = useState<UserRole>('standard');
  const [cQuotaGb, setCQuotaGb] = useState('0');
  const [cAvatarFile, setCAvatarFile] = useState<File | null>(null);
  const [cAvatarPreview, setCAvatarPreview] = useState<string | null>(null);
  const [cTargetKey, setCTargetKey] = useState('personal');
  const [cParentPath, setCParentPath] = useState('');
  const [cFolders, setCFolders] = useState<FolderEntry[]>([]);
  const [cFoldersLoading, setCFoldersLoading] = useState(false);

  // Edit modal state
  const [editTarget, setEditTarget] = useState<SafeUser | null>(null);
  const [eDisplay, setEDisplay] = useState('');
  const [eRole, setERole] = useState<UserRole>('standard');
  const [eDisabled, setEDisabled] = useState(false);
  const [eQuotaGb, setEQuotaGb] = useState('0');
  const [ePassword, setEPassword] = useState('');
  const [eTargetKey, setETargetKey] = useState('personal');
  const [eParentPath, setEParentPath] = useState('');
  const [eFolders, setEFolders] = useState<FolderEntry[]>([]);
  const [eFoldersLoading, setEFoldersLoading] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState<SafeUser | null>(null);

  const createAvatarInputRef = useRef<HTMLInputElement>(null);
  const editAvatarInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!cAvatarFile) {
      setCAvatarPreview(null);
      return;
    }
    const url = URL.createObjectURL(cAvatarFile);
    setCAvatarPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [cAvatarFile]);

  const loadStorageTargets = useCallback(async () => {
    try {
      const res = await apiRequest<{ targets: StorageTargetInfo[] }>('/api/users/storage-targets');
      setStorageTargets(res.targets || []);
    } catch {
      // keep default personal target fallback
    }
  }, []);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiRequest<{ users: SafeUser[] }>('/api/users/list');
      setUsers(res.users);
    } catch (err: unknown) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
    loadStorageTargets();
  }, [loadUsers, loadStorageTargets]);

  const resolveTargetParts = useCallback(
    (key: string): { scope: FileScope; diskId: string; label: string } => {
      const found = storageTargets.find((item) => item.key === key);
      if (found) {
        return {
          scope: found.scope,
          diskId: found.diskId,
          label: found.scope === 'personal' ? t('users.systemStorage') : `${found.label} (${found.fsType})`,
        };
      }
      if (key.startsWith('disk:')) {
        const diskId = key.slice(5);
        return { scope: 'disk', diskId, label: diskId };
      }
      return { scope: 'personal', diskId: '', label: t('users.systemStorage') };
    },
    [storageTargets, t]
  );

  const fetchSubfolders = useCallback(
    async (
      targetKey: string,
      relPath: string,
      setList: React.Dispatch<React.SetStateAction<FolderEntry[]>>,
      setBusy: React.Dispatch<React.SetStateAction<boolean>>
    ) => {
      const { scope, diskId } = resolveTargetParts(targetKey);
      setBusy(true);
      try {
        const qs = new URLSearchParams({ scope, path: relPath });
        if (scope === 'disk' && diskId) qs.set('diskId', diskId);
        const res = await apiRequest<{ folders: FolderEntry[] }>(`/api/users/storage-folders?${qs.toString()}`);
        setList(res.folders || []);
      } catch {
        setList([]);
      } finally {
        setBusy(false);
      }
    },
    [resolveTargetParts]
  );

  useEffect(() => {
    if (!createOpen || cRole !== 'standard') return;
    const timer = window.setTimeout(() => {
      void fetchSubfolders(cTargetKey, cParentPath, setCFolders, setCFoldersLoading);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [createOpen, cRole, cTargetKey, cParentPath, fetchSubfolders]);

  useEffect(() => {
    if (!editTarget || eRole !== 'standard') return;
    const timer = window.setTimeout(() => {
      void fetchSubfolders(eTargetKey, eParentPath, setEFolders, setEFoldersLoading);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [editTarget, eRole, eTargetKey, eParentPath, fetchSubfolders]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const target = resolveTargetParts(cTargetKey);
    try {
      const res = await apiRequest<{ user: SafeUser }>('/api/users/create', {
        method: 'POST',
        body: JSON.stringify({
          username: cUsername.trim(),
          displayName: cDisplay.trim() || cUsername.trim(),
          password: cPassword,
          role: cRole,
          quotaGb: Number(cQuotaGb) || 0,
          ...(cRole === 'standard'
            ? {
                homeScope: target.scope,
                homeDiskId: target.diskId,
                homeParentPath: cParentPath.trim(),
              }
            : {}),
        }),
      });
      if (cAvatarFile && res.user?.id) {
        await uploadUserAvatar(res.user.id, cAvatarFile);
      }
      setCreateOpen(false);
      setCUsername('');
      setCDisplay('');
      setCPassword('');
      setCRole('standard');
      setCQuotaGb('0');
      setCAvatarFile(null);
      setCTargetKey('personal');
      setCParentPath('');
      await loadUsers();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const openEdit = (u: SafeUser) => {
    void loadStorageTargets();
    setEditTarget(u);
    setEDisplay(u.displayName);
    setERole(u.role);
    setEDisabled(u.disabled);
    const gb = u.quotaBytes > 0 ? Math.round((u.quotaBytes / (1024 * 1024 * 1024)) * 1000) / 1000 : 0;
    setEQuotaGb(String(gb));
    setEPassword('');
    const key = u.homeScope === 'disk' && u.homeDiskId ? `disk:${u.homeDiskId}` : 'personal';
    setETargetKey(key);
    setEParentPath(u.homeParentPath || '');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    setError('');
    const target = resolveTargetParts(eTargetKey);
    try {
      const res = await apiRequest<{ user: SafeUser }>(`/api/users/${editTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          displayName: eDisplay.trim(),
          role: eRole,
          disabled: eDisabled,
          quotaGb: Number(eQuotaGb) || 0,
          ...(ePassword ? { password: ePassword } : {}),
          ...(eRole === 'standard'
            ? {
                homeScope: target.scope,
                homeDiskId: target.diskId,
                homeParentPath: eParentPath.trim(),
              }
            : {}),
        }),
      });
      if (res.user?.id === currentUser.id) {
        onCurrentUserUpdated?.(res.user);
      }
      setEditTarget(null);
      await loadUsers();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const handleEditAvatarUpload = async (file: File) => {
    if (!editTarget) return;
    setError('');
    setAvatarBusy(true);
    try {
      const updated = await uploadUserAvatar(editTarget.id, file);
      setEditTarget(updated);
      setUsers((prev) => prev.map((item) => (item.id === updated.id ? { ...item, avatarUrl: updated.avatarUrl } : item)));
      if (updated.id === currentUser.id) {
        onCurrentUserUpdated?.(updated);
      }
    } catch (err: unknown) {
      setError((err as Error).message);
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleEditAvatarRemove = async () => {
    if (!editTarget) return;
    setError('');
    setAvatarBusy(true);
    try {
      const updated = await deleteUserAvatar(editTarget.id);
      setEditTarget(updated);
      setUsers((prev) => prev.map((item) => (item.id === updated.id ? { ...item, avatarUrl: null } : item)));
      if (updated.id === currentUser.id) {
        onCurrentUserUpdated?.(updated);
      }
    } catch (err: unknown) {
      setError((err as Error).message);
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleDelete = async (u: SafeUser) => {
    setError('');
    try {
      await apiRequest(`/api/users/${u.id}`, { method: 'DELETE' });
      setConfirmDelete(null);
      await loadUsers();
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const createFolderPreview = useMemo(() => {
    const target = resolveTargetParts(cTargetKey);
    const parent = cParentPath.trim().replace(/^\/+|\/+$/g, '');
    const folder = (cDisplay.trim() || cUsername.trim() || 'user').trim();
    return [target.label, parent, folder].filter(Boolean).join(' / ');
  }, [cTargetKey, cParentPath, cDisplay, cUsername, resolveTargetParts]);

  const editFolderPreview = useMemo(() => {
    const target = resolveTargetParts(eTargetKey);
    const parent = eParentPath.trim().replace(/^\/+|\/+$/g, '');
    const folder = (eDisplay.trim() || editTarget?.username || 'user').trim();
    return [target.label, parent, folder].filter(Boolean).join(' / ');
  }, [eTargetKey, eParentPath, eDisplay, editTarget?.username, resolveTargetParts]);

  const renderStorageTargetPicker = (opts: {
    prefix: string;
    targetKey: string;
    onTargetKeyChange: (next: string) => void;
    parentPath: string;
    onParentPathChange: (next: string) => void;
    folders: FolderEntry[];
    foldersLoading: boolean;
    preview: string;
  }) => (
    <div
      data-testid={`${opts.prefix}-storage-picker`}
      className="space-y-2.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-950/60 p-3"
    >
      <div>
        <label htmlFor={`${opts.prefix}-storage-target`} className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1">
          {t('users.storageLocation')}
        </label>
        <div className="relative">
          <HardDrive className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <select
            id={`${opts.prefix}-storage-target`}
            data-testid={`${opts.prefix}-storage-target`}
            value={opts.targetKey}
            onChange={(e) => {
              opts.onTargetKeyChange(e.target.value);
              opts.onParentPathChange('');
            }}
            className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 pl-8 pr-3 py-2 text-xs"
          >
            {storageTargets.length === 0 ? (
              <option value="personal">{t('users.systemStorage')}</option>
            ) : (
              storageTargets.map((tgt) => (
                <option key={tgt.key} value={tgt.key}>
                  {tgt.scope === 'personal'
                    ? `${t('users.systemStorage')} (${formatBytes(tgt.freeBytes)})`
                    : `${t('finder.diskPrefix', { label: tgt.label, fsType: tgt.fsType })} · ${t('finder.free', { size: formatBytes(tgt.freeBytes) })}`}
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
            {t('users.parentFolder')}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => opts.onParentPathChange('')}
              className="rounded-md border border-neutral-300 dark:border-neutral-700 px-2 py-0.5 text-[11px] hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              {t('users.rootFolder')}
            </button>
            {opts.parentPath && (
              <button
                type="button"
                onClick={() => opts.onParentPathChange(getParentPath(opts.parentPath))}
                className="inline-flex items-center gap-1 rounded-md border border-neutral-300 dark:border-neutral-700 px-2 py-0.5 text-[11px] hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                <FolderUp className="w-3 h-3" />
                <span>{t('users.upFolder')}</span>
              </button>
            )}
          </div>
        </div>

        <input
          id={`${opts.prefix}-parent-path`}
          data-testid={`${opts.prefix}-parent-path`}
          type="text"
          value={opts.parentPath}
          onChange={(e) => opts.onParentPathChange(e.target.value)}
          placeholder={t('users.customSubfolderOptional')}
          className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-2.5 py-1.5 text-xs font-mono"
        />

        <div className="flex flex-wrap gap-1.5 min-h-[26px]">
          {opts.foldersLoading ? (
            <span className="text-[11px] text-neutral-400">...</span>
          ) : opts.folders.length === 0 ? (
            <span className="text-[11px] text-neutral-400">{t('users.noSubfolders')}</span>
          ) : (
            opts.folders.map((folder) => (
              <button
                key={folder.relPath}
                type="button"
                data-testid={`${opts.prefix}-folder-pick-${folder.name}`}
                onClick={() => opts.onParentPathChange(folder.relPath)}
                className="inline-flex items-center gap-1 rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2 py-1 text-[11px] hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                <Folder className="w-3 h-3 text-neutral-500 shrink-0" />
                <span className="truncate max-w-[140px]">{folder.name}</span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="pt-1 border-t border-neutral-200 dark:border-neutral-800 text-[11px] text-neutral-500 dark:text-neutral-400">
        <span>{t('users.folderPreview')}: </span>
        <span className="font-mono text-neutral-800 dark:text-neutral-200 break-all">{opts.preview}</span>
      </div>
    </div>
  );

  return (
    <div data-testid="user-administration-panel" className="space-y-5 max-w-3xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {onBack && (
            <button
              type="button"
              data-testid="back-to-account-profile"
              onClick={onBack}
              aria-label={t('users.back')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{t('users.back')}</span>
            </button>
          )}
          <div>
            <h2 className="text-base font-semibold">{t('users.title')}</h2>
          </div>
        </div>

        <button
          type="button"
          data-testid="new-user-button"
          onClick={() => {
            void loadStorageTargets();
            setCreateOpen(true);
          }}
          className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3.5 py-2 text-xs font-medium text-white dark:text-neutral-950"
        >
          <Plus className="w-3.5 h-3.5" />
          {t('users.newUser')}
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-4 py-2.5 text-xs">
          {error}
        </div>
      )}

      {loading ? (
        <div className="space-y-2.5">
          {[1, 2].map((i) => (
            <div key={i} className="h-16 rounded-2xl bg-neutral-100 dark:bg-neutral-900 animate-pulse" />
          ))}
        </div>
      ) : (
        <div className="divide-y divide-neutral-200 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-2xl overflow-hidden">
          {users.map((u) => (
            <div key={u.id} data-testid={`user-row-${u.username}`} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4">
              <div className="flex items-center gap-3 min-w-0">
                <UserAvatar
                  displayName={u.displayName}
                  username={u.username}
                  avatarUrl={u.avatarUrl}
                  size="md"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold truncate">{u.displayName}</span>
                    {u.disabled ? <UserX className="w-3.5 h-3.5 text-neutral-400 shrink-0" /> : <UserCheck className="w-3.5 h-3.5 text-neutral-500 shrink-0" />}
                  </div>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5 tabular-nums truncate">
                    {u.username} · {u.role === 'master_admin' ? t('users.roleAdmin') : t('users.roleStandard')} ·{' '}
                    {u.disabled ? t('users.disabled') : t('users.active')} ·{' '}
                    <span className="font-mono">
                      {formatBytes(u.usedBytes || 0)}
                      {u.quotaBytes > 0 ? ` / ${formatBytes(u.quotaBytes)}` : ` (${t('users.unlimited')})`}
                    </span>
                  </p>
                  {u.role === 'standard' && u.storageLocationLabel && (
                    <p className="text-[11px] font-mono text-neutral-400 dark:text-neutral-500 mt-0.5 truncate">
                      {u.storageLocationLabel}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  data-testid={`edit-user-${u.username}`}
                  onClick={() => openEdit(u)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  {t('users.edit')}
                </button>
                {u.id !== currentUser.id && (
                  <button
                    type="button"
                    aria-label={`${t('users.deleteAccount')} ${u.username}`}
                    onClick={() => setConfirmDelete(u)}
                    className="p-2 rounded-lg border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create User Modal */}
      {createOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 overflow-y-auto text-neutral-900 dark:text-neutral-100"
            onClick={() => setCreateOpen(false)}
          >
            <form
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleCreate}
              className="w-full max-w-md max-h-[90vh] overflow-y-auto monolith-scrollbar rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-3.5"
            >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{t('users.createAccount')}</h3>
              <button type="button" onClick={() => setCreateOpen(false)} aria-label={t('settings.cancel')} className="p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-3.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950/60 p-3">
              <UserAvatar
                displayName={cDisplay || cUsername || 'N'}
                username={cUsername}
                avatarUrl={cAvatarPreview}
                size="lg"
              />
              <div className="flex-1 min-w-0 space-y-1.5">
                <p className="text-xs font-medium">{t('users.profilePhotoOpt')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={createAvatarInputRef}
                    id="cu-avatar"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0] || null;
                      setCAvatarFile(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => createAvatarInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>{cAvatarFile ? t('settings.changePhoto') : t('users.choosePhoto')}</span>
                  </button>
                  {cAvatarFile && (
                    <button
                      type="button"
                      onClick={() => setCAvatarFile(null)}
                      className="rounded-lg px-2 py-1 text-xs text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
                    >
                      {t('settings.remove')}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div>
              <label htmlFor="cu-username" className="block text-xs text-neutral-500 mb-1">{t('users.username')}</label>
              <input
                id="cu-username"
                type="text"
                required
                value={cUsername}
                onChange={(e) => setCUsername(e.target.value)}
                placeholder="alex"
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label htmlFor="cu-display" className="block text-xs text-neutral-500 mb-1">{t('users.displayName')}</label>
              <input
                id="cu-display"
                type="text"
                value={cDisplay}
                onChange={(e) => setCDisplay(e.target.value)}
                placeholder="Alex Morgan"
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label htmlFor="cu-password" className="block text-xs text-neutral-500 mb-1">{t('users.passwordMin')}</label>
              <input
                id="cu-password"
                type="password"
                required
                minLength={8}
                value={cPassword}
                onChange={(e) => setCPassword(e.target.value)}
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="cu-role" className="block text-xs text-neutral-500 mb-1">{t('users.role')}</label>
                <select
                  id="cu-role"
                  value={cRole}
                  onChange={(e) => setCRole(e.target.value as UserRole)}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                >
                  <option value="standard">{t('users.roleStandard')}</option>
                  <option value="master_admin">{t('users.roleAdmin')}</option>
                </select>
              </div>
              <div>
                <label htmlFor="cu-quota" className="block text-xs text-neutral-500 mb-1">{t('users.quotaGb')}</label>
                <input
                  id="cu-quota"
                  type="number"
                  min={0}
                  step="any"
                  value={cQuotaGb}
                  onChange={(e) => setCQuotaGb(e.target.value)}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                />
              </div>
            </div>

            {cRole === 'standard' &&
              renderStorageTargetPicker({
                prefix: 'cu',
                targetKey: cTargetKey,
                onTargetKeyChange: setCTargetKey,
                parentPath: cParentPath,
                onParentPathChange: setCParentPath,
                folders: cFolders,
                foldersLoading: cFoldersLoading,
                preview: createFolderPreview,
              })}

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setCreateOpen(false)} className="px-3 py-1.5 text-xs">
                {t('settings.cancel')}
              </button>
              <button
                type="submit"
                data-testid="create-user-submit"
                className="rounded-lg bg-neutral-900 dark:bg-white px-4 py-1.5 text-xs font-medium text-white dark:text-neutral-950"
              >
                {t('users.createUser')}
              </button>
            </div>
          </form>
        </div>,
        document.body
      )}

      {/* Edit User Modal */}
      {editTarget &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 overflow-y-auto text-neutral-900 dark:text-neutral-100"
            onClick={() => setEditTarget(null)}
          >
            <form
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleSaveEdit}
              className="w-full max-w-md max-h-[90vh] overflow-y-auto monolith-scrollbar rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-3.5"
            >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">{t('users.editUser', { username: editTarget.username })}</h3>
              <button type="button" onClick={() => setEditTarget(null)} aria-label={t('settings.cancel')} className="p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-3.5 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-950/60 p-3">
              <UserAvatar
                displayName={eDisplay || editTarget.displayName}
                username={editTarget.username}
                avatarUrl={editTarget.avatarUrl}
                size="lg"
              />
              <div className="flex-1 min-w-0 space-y-1.5">
                <p className="text-xs font-medium">{t('settings.profilePhoto')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={editAvatarInputRef}
                    id="eu-avatar"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleEditAvatarUpload(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={avatarBusy}
                    onClick={() => editAvatarInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>{avatarBusy ? t('users.saving') : editTarget.avatarUrl ? t('settings.changePhoto') : t('settings.uploadPhoto')}</span>
                  </button>
                  {editTarget.avatarUrl && (
                    <button
                      type="button"
                      disabled={avatarBusy}
                      onClick={() => void handleEditAvatarRemove()}
                      className="rounded-lg px-2 py-1 text-xs text-neutral-500 hover:text-neutral-900 dark:hover:text-white disabled:opacity-50"
                    >
                      {t('users.removePhoto')}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div>
              <label htmlFor="eu-display" className="block text-xs text-neutral-500 mb-1">{t('users.displayName')}</label>
              <input
                id="eu-display"
                type="text"
                required
                value={eDisplay}
                onChange={(e) => setEDisplay(e.target.value)}
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="eu-role" className="block text-xs text-neutral-500 mb-1">{t('users.role')}</label>
                <select
                  id="eu-role"
                  value={eRole}
                  onChange={(e) => setERole(e.target.value as UserRole)}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                >
                  <option value="standard">{t('users.roleStandard')}</option>
                  <option value="master_admin">{t('users.roleAdmin')}</option>
                </select>
              </div>
              <div>
                <label htmlFor="eu-quota" className="block text-xs text-neutral-500 mb-1">{t('users.quotaGb')}</label>
                <input
                  id="eu-quota"
                  type="number"
                  min={0}
                  step="any"
                  value={eQuotaGb}
                  onChange={(e) => setEQuotaGb(e.target.value)}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
                />
              </div>
            </div>

            {eRole === 'standard' &&
              renderStorageTargetPicker({
                prefix: 'eu',
                targetKey: eTargetKey,
                onTargetKeyChange: setETargetKey,
                parentPath: eParentPath,
                onParentPathChange: setEParentPath,
                folders: eFolders,
                foldersLoading: eFoldersLoading,
                preview: editFolderPreview,
              })}

            <div>
              <label htmlFor="eu-password" className="block text-xs text-neutral-500 mb-1">
                {t('users.resetPassword')}
              </label>
              <input
                id="eu-password"
                type="password"
                minLength={8}
                value={ePassword}
                onChange={(e) => setEPassword(e.target.value)}
                placeholder={t('users.newPasswordPlaceholder')}
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-sm"
              />
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={eDisabled}
                onChange={(e) => setEDisabled(e.target.checked)}
                className="rounded border-neutral-400"
              />
              <span>{t('users.disableAccess')}</span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditTarget(null)} className="px-3 py-1.5 text-xs">
                {t('settings.cancel')}
              </button>
              <button
                type="submit"
                data-testid="edit-user-submit"
                className="rounded-lg bg-neutral-900 dark:bg-white px-4 py-1.5 text-xs font-medium text-white dark:text-neutral-950"
              >
                {t('users.saveChanges')}
              </button>
            </div>
          </form>
        </div>,
        document.body
      )}

      {/* Delete Confirmation Modal */}
      {confirmDelete &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => setConfirmDelete(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-4"
            >
              <h3 className="text-sm font-semibold">{t('users.deleteUserTitle')}</h3>
              <p className="text-xs text-neutral-600 dark:text-neutral-400">
                {t('users.deleteUserConfirm', { username: confirmDelete.username })}
              </p>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setConfirmDelete(null)} className="px-3 py-1.5 text-xs">
                  {t('settings.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => handleDelete(confirmDelete)}
                  className="rounded-lg bg-neutral-900 dark:bg-white px-4 py-1.5 text-xs font-medium text-white dark:text-neutral-950"
                >
                  {t('users.deleteAccount')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

export const UsersApp = UserAdministrationPanel;
