import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Camera,
  Cpu,
  Download,
  HardDrive,
  Info,
  Lock,
  Network,
  Palette,
  RefreshCw,
  Sliders,
  Upload,
  User,
} from 'lucide-react';
import { BUILT_IN_WALLPAPERS } from '../../config/wallpapers';
import { useI18n } from '../../i18n/I18nContext';
import { LANGUAGE_OPTIONS, normalizeLanguageCode } from '../../i18n/translations';
import type {
  NetworkConfig,
  SafeUser,
  SettingsSectionId,
  StorageFormatTarget,
  StorageOverview,
  SystemInfo,
  SystemLanguageCode,
  SystemUpdateStatus,
  UserPreferences,
} from '../../types/monolith';
import {
  apiRequest,
  deleteUserAvatar,
  downloadVerifiedFile,
  getSystemUpdateStatus,
  updateMyProfile,
  uploadSystemUpdate,
  uploadUserAvatar,
  verifySystemUpdatePassword,
} from '../../utils/api';
import { formatBytes, formatUptime } from '../../utils/format';
import { UserAvatar } from '../UserAvatar';
import { StorageApp } from './StorageApp';
import { SystemMaintenanceSection } from './SystemMaintenanceSection';
import { UserAdministrationPanel } from './UsersApp';

interface SettingsAppProps {
  user: SafeUser;
  systemName: string;
  language?: SystemLanguageCode;
  storageOverview: StorageOverview | null;
  initialSection?: SettingsSectionId;
  sectionNonce?: number;
  formatTarget?: StorageFormatTarget | null;
  onUpdatePreferences: (prefs: UserPreferences) => Promise<void>;
  onUpdateSystemName: (name: string) => void;
  onLanguageChanged?: (lang: SystemLanguageCode) => void;
  onUserUpdated: (user: SafeUser) => void;
  onOpenDiskInFileManager?: (diskId: string) => void;
  onStorageMutated?: () => void;
}

const STANDARD_USER_SECTIONS = new Set<SettingsSectionId>(['users', 'storage', 'network', 'system', 'about']);

export const SettingsApp: React.FC<SettingsAppProps> = ({
  user,
  systemName,
  language: currentLanguage = 'en-US',
  storageOverview,
  initialSection,
  sectionNonce,
  formatTarget = null,
  onUpdatePreferences,
  onUpdateSystemName,
  onLanguageChanged,
  onUserUpdated,
  onOpenDiskInFileManager,
  onStorageMutated,
}) => {
  const { t } = useI18n();
  const isAdmin = user.role === 'master_admin';

  const resolveAllowedSection = (requested?: SettingsSectionId): SettingsSectionId => {
    if (!isAdmin) {
      if (requested && STANDARD_USER_SECTIONS.has(requested)) return requested;
      return 'users';
    }
    return requested || 'general';
  };

  const [section, setSection] = useState<SettingsSectionId>(() => resolveAllowedSection(initialSection));
  const [accountSubView, setAccountSubView] = useState<'profile' | 'multi_user'>('profile');
  const [sysInfo, setSysInfo] = useState<SystemInfo | null>(null);
  const [editSystemName, setEditSystemName] = useState(systemName);
  const [selectedLang, setSelectedLang] = useState<SystemLanguageCode>(() => normalizeLanguageCode(currentLanguage));

  // Account profile & password state
  const [editDisplayName, setEditDisplayName] = useState(user.displayName);
  const [savingProfile, setSavingProfile] = useState(false);
  const [currPass, setCurrPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [confPass, setConfPass] = useState('');
  const [avatarUploading, setAvatarUploading] = useState(false);

  // Network configuration state
  const [networkConfig, setNetworkConfig] = useState<NetworkConfig | null>(null);
  const [editingNetwork, setEditingNetwork] = useState(false);
  const [netMode, setNetMode] = useState<'dhcp' | 'static'>('dhcp');
  const [netIpv4, setNetIpv4] = useState('');
  const [netSubnet, setNetSubnet] = useState('');
  const [netGateway, setNetGateway] = useState('');
  const [netDns, setNetDns] = useState('');
  const [netPort, setNetPort] = useState('80');
  const [netHttpsEnabled, setNetHttpsEnabled] = useState(false);
  const [netHttpsPort, setNetHttpsPort] = useState('443');
  const [savingNetwork, setSavingNetwork] = useState(false);

  // Feedback & update state
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [downloadingInstaller, setDownloadingInstaller] = useState(false);
  const [updateFile, setUpdateFile] = useState<File | null>(null);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [updateAdminPassword, setUpdateAdminPassword] = useState('');
  const [updateAuthError, setUpdateAuthError] = useState('');
  const [verifyingUpdatePassword, setVerifyingUpdatePassword] = useState(false);
  const [updatingSystem, setUpdatingSystem] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<SystemUpdateStatus | null>(null);

  const wallInputRef = useRef<HTMLInputElement>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const updateInputRef = useRef<HTMLInputElement>(null);
  const updateProgressCardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (updatingSystem && updateProgressCardRef.current) {
      updateProgressCardRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [updatingSystem]);

  useEffect(() => {
    setEditDisplayName(user.displayName);
  }, [user.displayName]);

  useEffect(() => {
    setSelectedLang(normalizeLanguageCode(currentLanguage));
  }, [currentLanguage]);

  useEffect(() => {
    if (initialSection) {
      setSection(resolveAllowedSection(initialSection));
      setAccountSubView('profile');
      setStatusMsg('');
      setErrorMsg('');
    }
  }, [initialSection, sectionNonce, isAdmin]);

  useEffect(() => {
    if (!isAdmin && !STANDARD_USER_SECTIONS.has(section)) {
      setSection('users');
    }
  }, [isAdmin, section]);

  const populateNetworkDraft = (cfg: NetworkConfig) => {
    setNetMode(cfg.mode);
    setNetIpv4(cfg.ipv4 === '—' ? '' : cfg.ipv4);
    setNetSubnet(cfg.subnet === '—' ? '' : cfg.subnet);
    setNetGateway(cfg.gateway === '—' ? '' : cfg.gateway);
    setNetDns(cfg.dns === '—' ? '' : cfg.dns);
    setNetPort(String(cfg.port || 80));
    setNetHttpsEnabled(Boolean(cfg.httpsEnabled));
    setNetHttpsPort(String(cfg.httpsPort || 443));
  };

  useEffect(() => {
    apiRequest<{ system: Record<string, string> }>('/api/settings').then((res) => {
      setEditSystemName(res.system.systemName || systemName);
      if (res.system.language) {
        setSelectedLang(normalizeLanguageCode(res.system.language));
      }
    });
    apiRequest<SystemInfo>('/api/system/info').then(setSysInfo);
    apiRequest<{ config: NetworkConfig }>('/api/system/network-config').then((res) => {
      setNetworkConfig(res.config);
      populateNetworkDraft(res.config);
    });
  }, [systemName]);

  useEffect(() => {
    if (!updatingSystem) return;
    let active = true;
    const poll = async () => {
      try {
        const snap = await getSystemUpdateStatus();
        if (active && snap) {
          setUpdateProgress((prev) => {
            if (prev && prev.status === 'running' && snap.status === 'running' && snap.progress < prev.progress) {
              return prev;
            }
            return snap;
          });
        }
      } catch {
        // ignore transient poll error while server restarts/builds
      }
    };
    void poll();
    const timer = window.setInterval(poll, 300);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [updatingSystem]);

  const updatePref = async (patch: Partial<UserPreferences>) => {
    setErrorMsg('');
    const next = { ...user.preferences, ...patch };
    await onUpdatePreferences(next);
  };

  const handleSaveSystem = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');
    try {
      const res = await apiRequest<{ system: Record<string, string> }>('/api/settings/system', {
        method: 'PATCH',
        body: JSON.stringify({
          systemName: editSystemName.trim(),
          language: selectedLang,
        }),
      });
      onUpdateSystemName(res.system.systemName || 'MONOLITH');
      const savedLang = normalizeLanguageCode(res.system.language || selectedLang);
      setSelectedLang(savedLang);
      onLanguageChanged?.(savedLang);
      setStatusMsg(t('settings.generalSaved'));
    } catch (err: unknown) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleSaveProfileName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editDisplayName.trim()) {
      setErrorMsg('Display name is required.');
      return;
    }
    setStatusMsg('');
    setErrorMsg('');
    setSavingProfile(true);
    try {
      const updated = await updateMyProfile(editDisplayName.trim());
      onUserUpdated(updated);
      setStatusMsg(t('settings.nameUpdated'));
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Failed to update display name.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');
    try {
      await apiRequest('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: currPass,
          newPassword: newPass,
          confirmPassword: confPass,
        }),
      });
      setCurrPass('');
      setNewPass('');
      setConfPass('');
      setStatusMsg(t('settings.passwordUpdated'));
    } catch (err: unknown) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleWallpaperUpload = async (file: File) => {
    setErrorMsg('');
    setStatusMsg('');
    const fd = new FormData();
    fd.append('wallpaper', file);
    try {
      const res = await apiRequest<{ wallpaper: string; preferences: UserPreferences }>('/api/settings/wallpaper', {
        method: 'POST',
        body: fd,
      });
      await onUpdatePreferences(res.preferences);
    } catch (err: unknown) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleSaveNetwork = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');
    setSavingNetwork(true);
    try {
      const res = await apiRequest<{
        config: NetworkConfig;
        appliedToHost?: boolean;
        redirectUrl?: string | null;
      }>('/api/system/network-config', {
        method: 'PATCH',
        body: JSON.stringify({
          mode: netMode,
          interfaceName: networkConfig?.interfaceName || '',
          ipv4: netIpv4.trim(),
          subnet: netSubnet.trim(),
          gateway: netGateway.trim(),
          dns: netDns.trim(),
          port: Number(netPort),
          httpsEnabled: netHttpsEnabled,
          httpsPort: netHttpsEnabled ? Number(netHttpsPort) : 443,
        }),
      });
      setNetworkConfig(res.config);
      populateNetworkDraft(res.config);
      setEditingNetwork(false);
      setStatusMsg(res.redirectUrl ? t('settings.networkSavedRedirect') : t('settings.networkSaved'));
      if (res.redirectUrl) {
        const nextUrl = res.redirectUrl;
        window.setTimeout(() => {
          window.location.href = nextUrl;
        }, 900);
      }
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Pengaturan jaringan gagal diterapkan.');
    } finally {
      setSavingNetwork(false);
    }
  };

  const allNavItems: Array<{ id: SettingsSectionId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'general', label: t('settings.general'), icon: Sliders },
    { id: 'appearance', label: t('settings.appearance'), icon: Palette },
    { id: 'users', label: t('settings.users'), icon: User },
    { id: 'storage', label: t('settings.storage'), icon: HardDrive },
    { id: 'network', label: t('settings.network'), icon: Network },
    { id: 'update', label: t('settings.update'), icon: RefreshCw },
    { id: 'system', label: t('settings.system'), icon: Cpu },
    { id: 'about', label: t('settings.about'), icon: Info },
  ];

  const navItems = isAdmin
    ? allNavItems
    : allNavItems.filter((item) => STANDARD_USER_SECTIONS.has(item.id));

  return (
    <div className="flex h-full w-full flex-col sm:flex-row bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 overflow-hidden">
      {/* Navigation Rail */}
      <aside className="flex sm:flex-col gap-1 overflow-x-auto sm:overflow-y-auto border-b sm:border-b-0 sm:border-r border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 p-2.5 sm:w-52 shrink-0">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`settings-nav-${item.id}`}
              onClick={() => {
                setSection(item.id);
                setAccountSubView('profile');
                setEditingNetwork(false);
                setStatusMsg('');
                setErrorMsg('');
              }}
              className={`flex items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
                  : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200/70 dark:hover:bg-neutral-800'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </aside>

      {/* Main Panel */}
      <div className="flex-1 min-w-0 overflow-y-auto monolith-scrollbar p-5 sm:p-7 space-y-6">
        {statusMsg && (
          <div className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-4 py-2.5 text-xs">
            {statusMsg}
          </div>
        )}
        {errorMsg && (
          <div role="alert" className="rounded-xl border border-neutral-400 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-4 py-2.5 text-xs">
            {errorMsg}
          </div>
        )}

        {section === 'general' && isAdmin && (
          <div className="space-y-6 max-w-xl">
            <h2 className="text-base font-semibold">{t('settings.general')}</h2>

            <form onSubmit={handleSaveSystem} className="space-y-4">
              <div>
                <label htmlFor="set-sysname" className="block text-xs font-medium mb-1">{t('settings.systemName')}</label>
                <input
                  id="set-sysname"
                  type="text"
                  value={editSystemName}
                  onChange={(e) => setEditSystemName(e.target.value)}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="set-lang" className="block text-xs font-medium mb-1">{t('settings.language')}</label>
                <select
                  id="set-lang"
                  data-testid="settings-language-select"
                  value={selectedLang}
                  onChange={(e) => setSelectedLang(normalizeLanguageCode(e.target.value))}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                >
                  {LANGUAGE_OPTIONS.map((lang) => (
                    <option key={lang.value} value={lang.value}>
                      {lang.label}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="submit"
                data-testid="save-general-btn"
                className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950"
              >
                {t('settings.saveGeneral')}
              </button>
            </form>

            <SystemMaintenanceSection />
          </div>
        )}

        {section === 'appearance' && isAdmin && (
          <div className="space-y-6 max-w-2xl">
            <h2 className="text-base font-semibold">{t('settings.appearance')}</h2>

            <div>
              <label className="block text-xs font-medium mb-2">{t('settings.themeMode')}</label>
              <div className="grid grid-cols-3 gap-2 max-w-sm">
                {([
                  { id: 'light', label: t('settings.light') },
                  { id: 'dark', label: t('settings.dark') },
                  { id: 'system', label: t('settings.systemTheme') },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => updatePref({ theme: item.id })}
                    className={`rounded-xl border px-3 py-2 text-xs font-medium ${
                      user.preferences.theme === item.id
                        ? 'border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-950'
                        : 'border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-900'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-xs font-medium">{t('settings.wallpaper')}</label>
                <div>
                  <input
                    ref={wallInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleWallpaperUpload(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => wallInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    {t('settings.uploadCustom')}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {BUILT_IN_WALLPAPERS.map((w) => {
                  const selected = user.preferences.wallpaper === w.id;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => updatePref({ wallpaper: w.id })}
                      className={`group overflow-hidden rounded-xl border text-left transition-all ${
                        selected
                          ? 'border-neutral-900 dark:border-white ring-2 ring-neutral-900 dark:ring-white'
                          : 'border-neutral-200 dark:border-neutral-800'
                      }`}
                    >
                      <div className="aspect-video w-full overflow-hidden" style={{ background: w.cssBackground }}>
                        {w.src && (
                          <img src={w.src} alt={w.name} referrerPolicy="no-referrer" className="h-full w-full object-cover" />
                        )}
                      </div>
                      <div className="px-2.5 py-1.5 text-[11px] font-medium truncate">{w.name}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-neutral-200 dark:border-neutral-800">
              <div>
                <label htmlFor="wall-fit" className="block text-xs font-medium mb-1.5">{t('settings.wallpaperFit')}</label>
                <select
                  id="wall-fit"
                  value={user.preferences.wallpaperFit}
                  onChange={(e) => updatePref({ wallpaperFit: e.target.value as 'cover' | 'contain' | 'center' })}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs"
                >
                  <option value="cover">{t('settings.fitCover')}</option>
                  <option value="contain">{t('settings.fitContain')}</option>
                  <option value="center">{t('settings.fitCenter')}</option>
                </select>
              </div>
              <div>
                <label htmlFor="dock-pos" className="block text-xs font-medium mb-1.5">{t('settings.dockPos')}</label>
                <select
                  id="dock-pos"
                  value={user.preferences.dockPosition}
                  onChange={(e) => updatePref({ dockPosition: e.target.value as 'bottom' | 'left' | 'right' })}
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs"
                >
                  <option value="bottom">{t('settings.dockBottom')}</option>
                  <option value="left">{t('settings.dockLeft')}</option>
                  <option value="right">{t('settings.dockRight')}</option>
                </select>
              </div>
            </div>

            <div className="space-y-2.5">
              <label className="flex items-center gap-2.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={user.preferences.dockAutoHide}
                  onChange={(e) => updatePref({ dockAutoHide: e.target.checked })}
                  className="rounded border-neutral-400"
                />
                <span>{t('settings.dockAutoHide')}</span>
              </label>
              <label className="flex items-center gap-2.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={user.preferences.reducedMotion}
                  onChange={(e) => updatePref({ reducedMotion: e.target.checked })}
                  className="rounded border-neutral-400"
                />
                <span>{t('settings.reduceMotion')}</span>
              </label>
            </div>
          </div>
        )}

        {section === 'users' && (
          accountSubView === 'multi_user' && isAdmin ? (
            <UserAdministrationPanel
              currentUser={user}
              onBack={() => {
                setAccountSubView('profile');
                setStatusMsg('');
                setErrorMsg('');
              }}
              onCurrentUserUpdated={onUserUpdated}
            />
          ) : (
            <div className="space-y-6 max-w-md">
              <h2 className="text-base font-semibold">{t('settings.users')}</h2>

              <div className="flex items-center gap-4 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 p-4">
                <UserAvatar
                  displayName={user.displayName}
                  username={user.username}
                  avatarUrl={user.avatarUrl}
                  size="lg"
                />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{user.displayName}</p>
                    <p className="text-xs text-neutral-500 dark:text-neutral-400 truncate">
                      {user.username} · {isAdmin ? t('users.roleAdmin') : t('users.roleStandard')}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={avatarInputRef}
                      id="me-avatar-input"
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="hidden"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (!file) return;
                        setErrorMsg('');
                        setStatusMsg('');
                        setAvatarUploading(true);
                        try {
                          const updated = await uploadUserAvatar('me', file);
                          onUserUpdated(updated);
                        } catch (err: unknown) {
                          setErrorMsg((err as Error).message || 'Failed to update profile photo.');
                        } finally {
                          setAvatarUploading(false);
                        }
                      }}
                    />
                    <button
                      type="button"
                      disabled={avatarUploading}
                      data-testid="upload-my-avatar-btn"
                      onClick={() => avatarInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>{avatarUploading ? t('settings.uploading') : user.avatarUrl ? t('settings.changePhoto') : t('settings.uploadPhoto')}</span>
                    </button>
                    {user.avatarUrl && (
                      <button
                        type="button"
                        disabled={avatarUploading}
                        data-testid="remove-my-avatar-btn"
                        onClick={async () => {
                          setErrorMsg('');
                          setStatusMsg('');
                          setAvatarUploading(true);
                          try {
                            const updated = await deleteUserAvatar('me');
                            onUserUpdated(updated);
                          } catch (err: unknown) {
                            setErrorMsg((err as Error).message || 'Failed to remove profile photo.');
                          } finally {
                            setAvatarUploading(false);
                          }
                        }}
                        className="rounded-lg px-2.5 py-1.5 text-xs text-neutral-500 hover:text-neutral-900 dark:hover:text-white disabled:opacity-50"
                      >
                        {t('settings.remove')}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <form onSubmit={handleSaveProfileName} className="space-y-3 pt-2 border-t border-neutral-200 dark:border-neutral-800">
                <div>
                  <label htmlFor="profile-display-name" className="block text-xs font-medium mb-1">{t('settings.displayName')}</label>
                  <div className="flex items-center gap-2">
                    <input
                      id="profile-display-name"
                      type="text"
                      required
                      maxLength={64}
                      value={editDisplayName}
                      onChange={(e) => setEditDisplayName(e.target.value)}
                      className="flex-1 min-w-0 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                    />
                    <button
                      type="submit"
                      disabled={savingProfile}
                      data-testid="save-my-name-btn"
                      className="shrink-0 rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-50"
                    >
                      {savingProfile ? t('settings.saving') : t('settings.saveName')}
                    </button>
                  </div>
                </div>
              </form>

              <form onSubmit={handleChangePassword} className="space-y-3 pt-2 border-t border-neutral-200 dark:border-neutral-800">
                <div>
                  <label htmlFor="pw-curr" className="block text-xs font-medium mb-1">{t('settings.currentPassword')}</label>
                  <input
                    id="pw-curr"
                    type="password"
                    required
                    value={currPass}
                    onChange={(e) => setCurrPass(e.target.value)}
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="pw-new" className="block text-xs font-medium mb-1">{t('settings.newPassword')}</label>
                  <input
                    id="pw-new"
                    type="password"
                    required
                    minLength={8}
                    value={newPass}
                    onChange={(e) => setNewPass(e.target.value)}
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="pw-conf" className="block text-xs font-medium mb-1">{t('settings.confirmNewPassword')}</label>
                  <input
                    id="pw-conf"
                    type="password"
                    required
                    minLength={8}
                    value={confPass}
                    onChange={(e) => setConfPass(e.target.value)}
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm"
                  />
                </div>
                <button
                  type="submit"
                  className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950"
                >
                  {t('settings.updatePassword')}
                </button>
              </form>

              {isAdmin && (
                <div className="pt-4 border-t border-neutral-200 dark:border-neutral-800">
                  <button
                    type="button"
                    data-testid="open-multi-user-admin"
                    onClick={() => {
                      setStatusMsg('');
                      setErrorMsg('');
                      setAccountSubView('multi_user');
                    }}
                    className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-4 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                  >
                    {t('settings.openMultiUser')}
                  </button>
                </div>
              )}
            </div>
          )
        )}

        {section === 'storage' && (
          <StorageApp
            isAdmin={isAdmin}
            initialOverview={storageOverview}
            formatTarget={formatTarget}
            onOpenDiskInFileManager={onOpenDiskInFileManager}
            onStorageMutated={onStorageMutated}
          />
        )}

        {section === 'network' && (
          <div className="space-y-5 max-w-xl">
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-base font-semibold">{t('settings.network')}</h2>
              {isAdmin && !editingNetwork && networkConfig && (
                <button
                  type="button"
                  data-testid="edit-network-btn"
                  onClick={() => {
                    populateNetworkDraft(networkConfig);
                    setEditingNetwork(true);
                    setStatusMsg('');
                    setErrorMsg('');
                  }}
                  className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                >
                  {t('settings.editNetworkPort')}
                </button>
              )}
            </div>

            {networkConfig?.dhcpFallback && !editingNetwork && (
              <div
                role="status"
                data-testid="network-dhcp-fallback-banner"
                className="rounded-2xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100/90 dark:bg-neutral-900/80 px-4 py-3 text-xs space-y-1"
              >
                <p className="font-semibold text-neutral-900 dark:text-neutral-100">
                  {t('settings.dhcpFallbackTitle')}
                </p>
                <p className="text-[11px] leading-relaxed text-neutral-600 dark:text-neutral-400">
                  {t('settings.dhcpFallbackNote')}
                </p>
              </div>
            )}

            {!editingNetwork ? (
              <dl
                data-testid="network-info-table"
                className="divide-y divide-neutral-200 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-2xl text-xs"
              >
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.ipv4Mode')}</dt>
                  <dd className="font-medium text-right">
                    {networkConfig ? (networkConfig.mode === 'static' ? t('settings.static') : t('settings.dhcp')) : t('settings.detecting')}
                  </dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.lanIpv4')}</dt>
                  <dd className="font-mono tabular-nums text-right">
                    {networkConfig?.ipv4 || t('settings.detecting')}
                  </dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.subnet')}</dt>
                  <dd className="font-mono tabular-nums text-right">
                    {networkConfig?.subnet || t('settings.detecting')}
                  </dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.gateway')}</dt>
                  <dd className="font-mono tabular-nums text-right">
                    {networkConfig?.gateway || t('settings.detecting')}
                  </dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.dns')}</dt>
                  <dd className="font-mono tabular-nums text-right">
                    {networkConfig?.dns || t('settings.detecting')}
                  </dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.port')}</dt>
                  <dd className="font-mono tabular-nums text-right">
                    {networkConfig ? String(networkConfig.port) : '80'}
                  </dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.httpsEnabled')}</dt>
                  <dd className="font-mono tabular-nums text-right">
                    {networkConfig?.httpsEnabled
                      ? `${t('settings.enabled')} · :${networkConfig.httpsPort || 443}`
                      : t('settings.disabled')}
                  </dd>
                </div>
              </dl>
            ) : (
              isAdmin && (
                <form
                  data-testid="network-edit-form"
                  onSubmit={handleSaveNetwork}
                  className="space-y-4 rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4"
                >
                  <div>
                    <label className="block text-xs font-medium mb-2">{t('settings.ipv4Config')}</label>
                    <div className="grid grid-cols-2 gap-2">
                      {([
                        { id: 'dhcp', label: t('settings.dhcpAuto') },
                        { id: 'static', label: t('settings.staticManual') },
                      ] as const).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          data-testid={`network-mode-${m.id}`}
                          onClick={() => setNetMode(m.id)}
                          className={`rounded-xl border px-3 py-2 text-xs font-medium transition-colors ${
                            netMode === m.id
                              ? 'border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-950'
                              : 'border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-900'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {netMode === 'static' && (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label htmlFor="net-ipv4" className="block text-xs font-medium mb-1">{t('settings.lanIpv4')}</label>
                          <input
                            id="net-ipv4"
                            type="text"
                            required
                            value={netIpv4}
                            onChange={(e) => setNetIpv4(e.target.value)}
                            placeholder="192.168.1.50"
                            className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                          />
                        </div>
                        <div>
                          <label htmlFor="net-subnet" className="block text-xs font-medium mb-1">{t('settings.subnet')}</label>
                          <input
                            id="net-subnet"
                            type="text"
                            required
                            value={netSubnet}
                            onChange={(e) => setNetSubnet(e.target.value)}
                            placeholder="255.255.255.0"
                            className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                          />
                        </div>
                        <div>
                          <label htmlFor="net-gateway" className="block text-xs font-medium mb-1">{t('settings.gateway')}</label>
                          <input
                            id="net-gateway"
                            type="text"
                            required
                            value={netGateway}
                            onChange={(e) => setNetGateway(e.target.value)}
                            placeholder="192.168.1.1"
                            className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                          />
                        </div>
                        <div>
                          <label htmlFor="net-dns" className="block text-xs font-medium mb-1">{t('settings.dns')}</label>
                          <input
                            id="net-dns"
                            type="text"
                            required
                            value={netDns}
                            onChange={(e) => setNetDns(e.target.value)}
                            placeholder="1.1.1.1, 8.8.8.8"
                            className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                          />
                        </div>
                      </div>
                      <p className="text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                        {t('settings.smartFallbackHint')}
                      </p>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                    <div>
                      <label htmlFor="net-port" className="block text-xs font-medium mb-1">{t('settings.port')}</label>
                      <input
                        id="net-port"
                        type="number"
                        min={1}
                        max={65535}
                        required
                        value={netPort}
                        onChange={(e) => setNetPort(e.target.value)}
                        className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                      />
                    </div>
                    <div>
                      <label className="flex items-center gap-2 text-xs font-medium mb-2 cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid="network-https-toggle"
                          checked={netHttpsEnabled}
                          onChange={(e) => setNetHttpsEnabled(e.target.checked)}
                          className="rounded border-neutral-400"
                        />
                        <span>{t('settings.httpsEnabled')}</span>
                      </label>
                      {netHttpsEnabled && (
                        <div>
                          <label htmlFor="net-https-port" className="sr-only">{t('settings.httpsPort')}</label>
                          <input
                            id="net-https-port"
                            data-testid="net-https-port-input"
                            type="number"
                            min={1}
                            max={65535}
                            required
                            value={netHttpsPort}
                            onChange={(e) => setNetHttpsPort(e.target.value)}
                            className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono"
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="submit"
                      disabled={savingNetwork}
                      data-testid="save-network-btn"
                      className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-50"
                    >
                      {savingNetwork ? t('settings.saving') : t('settings.saveNetwork')}
                    </button>
                    <button
                      type="button"
                      disabled={savingNetwork}
                      onClick={() => {
                        if (networkConfig) populateNetworkDraft(networkConfig);
                        setEditingNetwork(false);
                        setErrorMsg('');
                      }}
                      className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-4 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                    >
                      {t('settings.cancel')}
                    </button>
                  </div>
                </form>
              )
            )}
          </div>
        )}

        {section === 'update' && isAdmin && (
          <div className="space-y-5 max-w-xl">
            <h2 className="text-base font-semibold">{t('settings.update')}</h2>

            <div data-testid="system-update-card" className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-3.5">
              <h3 className="text-xs font-semibold text-neutral-900 dark:text-neutral-100">{t('settings.systemUpdate')}</h3>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
                <div className="flex-1 min-w-0">
                  <label htmlFor="system-update-file" className="sr-only">
                    {t('settings.chooseMonasFile')}
                  </label>
                  <input
                    ref={updateInputRef}
                    id="system-update-file"
                    type="file"
                    accept=".monas,application/octet-stream"
                    onChange={(e) => {
                      setErrorMsg('');
                      setStatusMsg('');
                      const chosen = e.target.files?.[0] || null;
                      if (chosen && chosen.name.toLowerCase().endsWith('.sh')) {
                        setUpdateFile(null);
                        setErrorMsg(t('settings.shUpdateBlockedNotice'));
                        return;
                      }
                      if (chosen && !chosen.name.toLowerCase().endsWith('.monas')) {
                        setUpdateFile(null);
                        setErrorMsg(t('settings.invalidMonasNotice'));
                        return;
                      }
                      setUpdateFile(chosen);
                    }}
                    className="sr-only"
                  />
                  <button
                    type="button"
                    data-testid="system-update-file-btn"
                    onClick={() => updateInputRef.current?.click()}
                    className="w-full flex items-center justify-between gap-2 rounded-xl border border-dashed border-neutral-300 dark:border-neutral-700 bg-neutral-50/70 dark:bg-neutral-900/60 px-3.5 py-2 text-xs text-left hover:border-neutral-500 dark:hover:border-neutral-500 transition-colors"
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <Upload className="w-3.5 h-3.5 shrink-0 text-neutral-500" />
                      <span className="truncate text-neutral-800 dark:text-neutral-200">
                        {updateFile ? updateFile.name : t('settings.chooseMonasFile')}
                      </span>
                    </span>
                    {updateFile && (
                      <span className="shrink-0 font-mono text-[11px] text-neutral-500 tabular-nums">
                        {formatBytes(updateFile.size)}
                      </span>
                    )}
                  </button>
                </div>

                <button
                  type="button"
                  data-testid="system-update-submit-btn"
                  disabled={!updateFile || updatingSystem}
                  onClick={() => {
                    setUpdateAuthError('');
                    setUpdateAdminPassword('');
                    setShowUpdateModal(true);
                  }}
                  className="shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>{t('settings.updateSystem')}</span>
                </button>
              </div>
            </div>

            {sysInfo && !sysInfo.installedOnHost && (
              <div
                data-testid="update-download-card"
                className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 flex items-center justify-between gap-4"
              >
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-neutral-900 dark:text-neutral-100">{t('settings.debianInstaller')}</p>
                  <p className="text-[11px] text-neutral-500 mt-0.5 truncate">
                    {`Monolith-v${sysInfo.version || '1.2.3'}.monas`}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={downloadingInstaller}
                  data-testid="update-download-installer"
                  onClick={() => {
                    const filename = `Monolith-v${sysInfo.version || '1.2.3'}.monas`;
                    setErrorMsg('');
                    setDownloadingInstaller(true);
                    downloadVerifiedFile('/download/monolith-nas-update.monas', filename)
                      .catch((e: Error) => setErrorMsg(e.message))
                      .finally(() => setDownloadingInstaller(false));
                  }}
                  className="shrink-0 inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3.5 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{downloadingInstaller ? t('settings.preparing') : t('settings.downloadInstaller')}</span>
                </button>
              </div>
            )}

            <div data-testid="update-architecture-card" className="rounded-2xl border border-neutral-200 dark:border-neutral-800 divide-y divide-neutral-200 dark:divide-neutral-800 text-xs">
              <div className="p-3.5 flex items-center justify-between gap-4">
                <span className="font-semibold text-neutral-900 dark:text-neutral-100">
                  {t('settings.updateFormatsTitle')}
                </span>
                <span className="font-mono text-[11px] text-neutral-500 tabular-nums">
                  v{sysInfo?.version || '1.2.3'}
                </span>
              </div>

              <div className="p-3.5 flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium text-neutral-900 dark:text-neutral-100">{t('settings.updateFormatMonasTitle')}</p>
                  <p className="text-[11px] text-neutral-500 dark:text-neutral-400">{t('settings.updateFormatMonasDesc')}</p>
                </div>
                <span className="shrink-0 rounded-md border border-neutral-300 dark:border-neutral-700 bg-neutral-900 text-white dark:bg-white dark:text-neutral-950 px-2 py-0.5 text-[11px] font-medium">
                  {t('settings.statusActive')}
                </span>
              </div>

              <div className="p-3.5 flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium text-neutral-900 dark:text-neutral-100">{t('settings.updateFormatShTitle')}</p>
                  <p className="text-[11px] text-neutral-500 dark:text-neutral-400">{t('settings.updateFormatShDesc')}</p>
                </div>
                <span className="shrink-0 rounded-md border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 text-neutral-600 dark:text-neutral-400 px-2 py-0.5 text-[11px] font-medium">
                  {t('settings.statusInitialOnly')}
                </span>
              </div>

              {sysInfo && (
                <div className="p-3.5 flex items-center justify-between gap-4">
                  <span className="text-neutral-500">{t('settings.hostPowerHelper')}</span>
                  <span className="font-mono text-[11px] text-right text-neutral-800 dark:text-neutral-200">
                    {sysInfo.powerHelperReady ? t('settings.helperReady') : t('settings.helperMissing')}
                  </span>
                </div>
              )}
            </div>

            {(updatingSystem || (updateProgress && updateProgress.status !== 'idle')) && (() => {
              const pct = Math.max(0, Math.min(100, updateProgress?.progress ?? 0));
              const isFailed = updateProgress?.status === 'failed';
              return (
                <div
                  ref={updateProgressCardRef}
                  data-testid="system-update-progress-card"
                  className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/80 dark:bg-neutral-900/70 p-4 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="font-medium text-neutral-900 dark:text-neutral-100 truncate">
                      {updateProgress?.message || t('settings.updatingSystem')}
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-[11px] font-semibold text-neutral-800 dark:text-neutral-200">
                      {pct}%
                    </span>
                  </div>
                  <div className="relative h-2 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
                    <div
                      data-testid="system-update-progress-bar"
                      className={`h-full rounded-full transition-[width] duration-300 ${
                        isFailed
                          ? 'bg-neutral-500 dark:bg-neutral-500'
                          : 'bg-neutral-900 dark:bg-white'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        {section === 'system' && (
          <div className="space-y-5 max-w-xl">
            <h2 className="text-base font-semibold">{t('settings.system')}</h2>
            {sysInfo && (
              <dl className="divide-y divide-neutral-200 dark:divide-neutral-800 border border-neutral-200 dark:border-neutral-800 rounded-2xl text-xs">
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.os')}</dt>
                  <dd className="text-right">{sysInfo.osRelease}</dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.hostnameArch')}</dt>
                  <dd className="font-mono text-right">{sysInfo.hostname} · {sysInfo.architecture}</dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.processor')}</dt>
                  <dd className="text-right">{sysInfo.cpuModel} ({sysInfo.cpuCores} {t('settings.cores')})</dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.memoryUsage')}</dt>
                  <dd className="font-mono tabular-nums text-right">
                    {formatBytes(sysInfo.memoryUsedBytes)} / {formatBytes(sysInfo.memoryTotalBytes)}
                  </dd>
                </div>
                <div className="flex justify-between gap-4 p-3.5">
                  <dt className="text-neutral-500">{t('settings.systemUptime')}</dt>
                  <dd className="font-mono tabular-nums text-right">{formatUptime(sysInfo.uptimeSeconds)}</dd>
                </div>
              </dl>
            )}
          </div>
        )}

        {section === 'about' && (() => {
          const activeVersion = sysInfo?.version || '1.2.3';
          const monasPackageFilename = `Monolith-v${activeVersion}.monas`;
          return (
          <div className="space-y-4 max-w-xl">
            <section
              data-testid="about-monolith-card"
              className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 p-6 flex flex-col items-center text-center"
            >
              <img
                src="/icons/granite.png"
                alt="MonolithOS Granite"
                className="h-20 w-20 object-contain mb-2"
              />
              <h2 className="text-base font-semibold tracking-tight text-neutral-950 dark:text-white">
                MonolithOS Granite
              </h2>
              <p className="mt-1 text-xs font-medium tabular-nums text-neutral-500 dark:text-neutral-400">
                v{activeVersion}
              </p>
              <p className="mt-3 text-xs leading-relaxed text-neutral-600 dark:text-neutral-400 max-w-md">
                {t('settings.aboutDesc')}
              </p>
            </section>

            {isAdmin && sysInfo && !sysInfo.installedOnHost && (
              <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-neutral-900 dark:text-neutral-100">{t('settings.debianInstaller')}</p>
                  <p className="text-[11px] text-neutral-500 mt-0.5 truncate">
                    {monasPackageFilename}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={downloadingInstaller}
                  data-testid="about-download-installer"
                  onClick={() => {
                    setErrorMsg('');
                    setDownloadingInstaller(true);
                    downloadVerifiedFile('/download/monolith-nas-update.monas', monasPackageFilename)
                      .catch((e: Error) => setErrorMsg(e.message))
                      .finally(() => setDownloadingInstaller(false));
                  }}
                  className="shrink-0 inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3.5 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{downloadingInstaller ? t('settings.preparing') : t('settings.downloadInstaller')}</span>
                </button>
              </div>
            )}
          </div>
          );
        })()}

        {showUpdateModal &&
          isAdmin &&
          updateFile &&
          createPortal(
            <div className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs text-neutral-900 dark:text-neutral-100">
              <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="system-update-modal-title"
                className="w-full max-w-sm rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-5 shadow-2xl space-y-4"
              >
              <div className="space-y-1">
                <h3 id="system-update-modal-title" className="text-sm font-semibold text-neutral-950 dark:text-white">
                  {t('settings.confirmAdminPassTitle')}
                </h3>
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  {t('settings.confirmAdminPassDesc', { filename: updateFile.name })}
                </p>
              </div>

              {updateAuthError && (
                <div role="alert" className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100">
                  {updateAuthError}
                </div>
              )}

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (verifyingUpdatePassword || updatingSystem) return;
                  if (!updateAdminPassword) {
                    setUpdateAuthError('Administrator password is required.');
                    return;
                  }
                  setUpdateAuthError('');
                  setErrorMsg('');
                  setStatusMsg('');
                  setVerifyingUpdatePassword(true);
                  const submittedPassword = updateAdminPassword;
                  const selectedFile = updateFile;
                  if (!selectedFile) return;
                  try {
                    await verifySystemUpdatePassword(submittedPassword);
                  } catch (err: unknown) {
                    setUpdateAuthError((err as Error).message || 'Kata sandi administrator tidak sesuai. Silakan coba lagi.');
                    setVerifyingUpdatePassword(false);
                    return;
                  }

                  // Password verified: dismiss modal immediately so inline progress card animates 0% -> 100%
                  setVerifyingUpdatePassword(false);
                  setShowUpdateModal(false);
                  setUpdateAdminPassword('');
                  setUpdateAuthError('');
                  setUpdateProgress({
                    status: 'running',
                    phase: 'uploading',
                    progress: 2,
                    message: t('settings.updatingSystem'),
                    updatedAt: new Date().toISOString(),
                  });
                  setUpdatingSystem(true);

                  try {
                    const res = await uploadSystemUpdate(selectedFile, submittedPassword, (uploadPct) => {
                      const scaled = Math.max(2, Math.min(20, Math.round((uploadPct / 100) * 18) + 2));
                      setUpdateProgress((prev) => {
                        if (!prev || prev.status !== 'running') return prev;
                        if (prev.progress >= scaled) return prev;
                        return { ...prev, progress: scaled };
                      });
                    });
                    setUpdateFile(null);
                    if (updateInputRef.current) {
                      updateInputRef.current.value = '';
                    }
                    setUpdateProgress({
                      status: 'completed',
                      phase: res.rebooting || res.restarting ? 'rebooting' : 'completed',
                      progress: res.progress ?? 100,
                      targetVersion: res.version,
                      rebooting: Boolean(res.rebooting || res.restarting),
                      message: res.message,
                      updatedAt: new Date().toISOString(),
                    });
                    setStatusMsg(res.message);
                    if (res.restarting || res.rebooting) {
                      const pollTimer = window.setInterval(async () => {
                        try {
                          const health = await fetch('/api/health');
                          if (health.ok) {
                            window.clearInterval(pollTimer);
                            window.location.reload();
                          }
                        } catch {
                          // host rebooting
                        }
                      }, 2000);
                    }
                  } catch (err: unknown) {
                    const msg = (err as Error).message || t('settings.invalidMonasNotice');
                    setUpdateProgress({
                      status: 'failed',
                      phase: 'failed',
                      progress: 0,
                      message: msg,
                      error: msg,
                      updatedAt: new Date().toISOString(),
                    });
                    setErrorMsg(msg);
                  } finally {
                    setUpdatingSystem(false);
                  }
                }}
                className="space-y-3"
              >
                <div>
                  <label htmlFor="system-update-password" className="block text-xs font-medium mb-1">
                    {t('settings.adminPassLabel')}
                  </label>
                  <input
                    id="system-update-password"
                    type="password"
                    required
                    autoFocus
                    autoComplete="current-password"
                    value={updateAdminPassword}
                    onChange={(e) => setUpdateAdminPassword(e.target.value)}
                    placeholder={t('settings.adminPassPlaceholder')}
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                  />
                </div>
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={verifyingUpdatePassword || updatingSystem}
                    onClick={() => {
                      setShowUpdateModal(false);
                      setUpdateAdminPassword('');
                      setUpdateAuthError('');
                    }}
                    className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-50"
                  >
                    {t('settings.cancel')}
                  </button>
                  <button
                    type="submit"
                    data-testid="system-update-modal-submit-btn"
                    disabled={verifyingUpdatePassword || updatingSystem || !updateAdminPassword}
                    className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-50"
                  >
                    {verifyingUpdatePassword ? t('settings.updatingSystem') : t('settings.confirmAndUpdate')}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}
      </div>
    </div>
  );
};
