import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Box,
  ExternalLink,
  Globe,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Square,
  Store,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type {
  AppCatalogSourceItem,
  AppId,
  AppInstallJobStatus,
  CatalogAppItem,
  DockerHealthStatus,
  InstalledAppItem,
  SafeUser,
} from '../../types/monolith';
import { apiRequest, getApiCsrfToken } from '../../utils/api';

interface AppCenterAppProps {
  user: SafeUser;
  installedApps: InstalledAppItem[];
  onAppsChanged: () => Promise<void> | void;
  onOpenInstalledApp: (appId: AppId) => void;
}

type AppCenterTab = 'store' | 'installed' | 'sources';

const CatalogIcon: React.FC<{ iconUrl?: string; isDocker?: boolean }> = ({
  iconUrl,
  isDocker = true,
}) => {
  const [failed, setFailed] = useState(false);
  return (
    <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900">
      {iconUrl && !failed ? (
        <img
          src={iconUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover p-1"
        />
      ) : isDocker ? (
        <Box className="w-5 h-5 text-neutral-600 dark:text-neutral-300" />
      ) : (
        <Globe className="w-5 h-5 text-neutral-600 dark:text-neutral-300" />
      )}
    </div>
  );
};

export const AppCenterApp: React.FC<AppCenterAppProps> = ({
  user,
  installedApps,
  onAppsChanged,
  onOpenInstalledApp,
}) => {
  const { t } = useI18n();
  const isAdmin = user.role === 'master_admin';

  const [tab, setTab] = useState<AppCenterTab>('store');
  const [dockerHealth, setDockerHealth] = useState<DockerHealthStatus | null>(null);
  const [catalogApps, setCatalogApps] = useState<CatalogAppItem[]>([]);
  const [sources, setSources] = useState<AppCatalogSourceItem[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [actionMessage, setActionMessage] = useState('');

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');

  // Install configuration modal for a Docker catalog app
  const [configuringApp, setConfiguringApp] = useState<CatalogAppItem | null>(null);
  const [cfgWebPort, setCfgWebPort] = useState('');
  const [cfgWebPath, setCfgWebPath] = useState('/');
  const [cfgPorts, setCfgPorts] = useState<Array<{ containerPort: string; hostPort: string; protocol: string }>>([]);
  const [cfgVolumes, setCfgVolumes] = useState<Array<{ containerPath: string; hostPath: string }>>([]);
  const [cfgEnvs, setCfgEnvs] = useState<Array<{ key: string; value: string }>>([]);
  const [submittingInstall, setSubmittingInstall] = useState(false);

  // Live install job status
  const [activeJob, setActiveJob] = useState<AppInstallJobStatus | null>(null);

  // Custom Web App Modal
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customIconUrl, setCustomIconUrl] = useState('');
  const [customCategory, setCustomCategory] = useState('Web Apps');
  const [savingCustom, setSavingCustom] = useState(false);

  // Catalog Source form
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceUrl, setNewSourceUrl] = useState('');
  const [addingSource, setAddingSource] = useState(false);
  const [syncingSourceId, setSyncingSourceId] = useState<string | null>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  // Uninstall / control busy state
  const [busyAppId, setBusyAppId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoadingCatalog(true);
    setActionError('');
    try {
      const [statusRes, catalogRes] = await Promise.allSettled([
        apiRequest<{ docker: DockerHealthStatus }>('/api/apps/status'),
        apiRequest<{ sources: AppCatalogSourceItem[]; apps: CatalogAppItem[]; syncError: string | null }>('/api/apps/catalog'),
      ]);
      if (statusRes.status === 'fulfilled') {
        setDockerHealth(statusRes.value.docker);
      }
      if (catalogRes.status === 'fulfilled') {
        setSources(catalogRes.value.sources || []);
        setCatalogApps(catalogRes.value.apps || []);
        setSyncError(catalogRes.value.syncError || null);
      }
    } finally {
      setLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Poll install progress
  useEffect(() => {
    if (!activeJob || activeJob.status !== 'running') return;
    const timer = window.setInterval(async () => {
      try {
        const res = await apiRequest<{ job: AppInstallJobStatus }>(
          `/api/apps/install-status/${encodeURIComponent(activeJob.jobId)}`
        );
        setActiveJob(res.job);
        if (res.job.status !== 'running') {
          await onAppsChanged();
        }
      } catch {
        // stop polling cleanly on 404/transient
      }
    }, 800);
    return () => window.clearInterval(timer);
  }, [activeJob, onAppsChanged]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const app of catalogApps) {
      if (app.category) set.add(app.category);
    }
    return ['all', ...Array.from(set).sort((a, b) => a.localeCompare(b))];
  }, [catalogApps]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalogApps.filter((app) => {
      if (selectedCategory !== 'all' && app.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        app.name.toLowerCase().includes(q) ||
        app.slug.toLowerCase().includes(q) ||
        app.tagline.toLowerCase().includes(q) ||
        app.description.toLowerCase().includes(q) ||
        app.category.toLowerCase().includes(q)
      );
    });
  }, [catalogApps, searchQuery, selectedCategory]);

  const installedBySlug = useMemo(() => {
    const map = new Map<string, InstalledAppItem>();
    for (const app of installedApps) {
      if (app.appType === 'docker') {
        map.set(app.slug, app);
      }
    }
    return map;
  }, [installedApps]);

  const openInstallConfig = (item: CatalogAppItem) => {
    setActionError('');
    setConfiguringApp(item);
    setCfgWebPort(item.webPort ? String(item.webPort) : '');
    setCfgWebPath(item.webPath || '/');
    setCfgPorts(
      item.defaultPorts.map((p) => ({
        containerPort: p.containerPort,
        hostPort: p.hostPort,
        protocol: p.protocol || 'tcp',
      }))
    );
    setCfgVolumes(
      item.defaultVolumes.map((v) => ({
        containerPath: v.containerPath,
        hostPath: v.hostPath,
      }))
    );
    setCfgEnvs(
      item.defaultEnvs.map((e) => ({
        key: e.key,
        value: e.value,
      }))
    );
  };

  const handleInstallDockerApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!configuringApp) return;
    setSubmittingInstall(true);
    setActionError('');
    try {
      const parsedWebPort = cfgWebPort.trim() ? Number.parseInt(cfgWebPort.trim(), 10) : null;
      const res = await apiRequest<{ jobId: string; app: InstalledAppItem }>('/api/apps/docker/install', {
        method: 'POST',
        body: JSON.stringify({
          slug: configuringApp.slug,
          catalogAppId: configuringApp.id,
          name: configuringApp.name,
          description: configuringApp.description,
          iconUrl: configuringApp.iconUrl,
          category: configuringApp.category,
          rawComposeYaml: configuringApp.rawComposeYaml,
          webPort: parsedWebPort && Number.isFinite(parsedWebPort) ? parsedWebPort : null,
          webPath: cfgWebPath.trim() || '/',
          ports: cfgPorts,
          volumes: cfgVolumes,
          envs: cfgEnvs,
        }),
      });
      setConfiguringApp(null);
      setActiveJob({
        jobId: res.jobId,
        appId: res.app.id,
        slug: res.app.slug,
        name: res.app.name,
        status: 'running',
        progress: 20,
        message: `Installing ${res.app.name}...`,
        error: null,
        updatedAt: new Date().toISOString(),
      });
      await onAppsChanged();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed to start installation.');
    } finally {
      setSubmittingInstall(false);
    }
  };

  const handleCreateCustomWebApp = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCustom(true);
    setActionError('');
    try {
      await apiRequest<{ app: InstalledAppItem }>('/api/apps/webapp', {
        method: 'POST',
        body: JSON.stringify({
          name: customName.trim(),
          targetUrl: customUrl.trim(),
          iconUrl: customIconUrl.trim(),
          category: customCategory.trim() || 'Web Apps',
        }),
      });
      setCustomModalOpen(false);
      setCustomName('');
      setCustomUrl('');
      setCustomIconUrl('');
      setTab('installed');
      await onAppsChanged();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed to create Custom Web App.');
    } finally {
      setSavingCustom(false);
    }
  };

  const handleControlDocker = async (app: InstalledAppItem, action: 'start' | 'stop' | 'restart') => {
    setBusyAppId(app.id);
    setActionError('');
    try {
      await apiRequest(`/api/apps/installed/${encodeURIComponent(app.id)}/control`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      await onAppsChanged();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed container operation.');
    } finally {
      setBusyAppId(null);
    }
  };

  const handleUninstallApp = async (app: InstalledAppItem) => {
    setBusyAppId(app.id);
    setActionError('');
    try {
      await apiRequest(`/api/apps/installed/${encodeURIComponent(app.id)}`, {
        method: 'DELETE',
      });
      setConfirmDeleteId(null);
      await onAppsChanged();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed to uninstall application.');
    } finally {
      setBusyAppId(null);
    }
  };

  const handleAddSourceUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSourceName.trim() || !newSourceUrl.trim()) return;
    setAddingSource(true);
    setActionError('');
    setActionMessage('');
    try {
      await apiRequest('/api/apps/catalogs', {
        method: 'POST',
        body: JSON.stringify({ name: newSourceName.trim(), url: newSourceUrl.trim() }),
      });
      setNewSourceName('');
      setNewSourceUrl('');
      await loadAll();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed to add catalog source.');
    } finally {
      setAddingSource(false);
    }
  };

  const handleSyncSource = async (sourceId: string) => {
    setSyncingSourceId(sourceId);
    setActionError('');
    try {
      await apiRequest(`/api/apps/catalogs/${encodeURIComponent(sourceId)}/sync`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await loadAll();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed to sync catalog.');
    } finally {
      setSyncingSourceId(null);
    }
  };

  const handleUploadZipCatalog = async (file: File) => {
    setActionError('');
    setActionMessage('');
    const fd = new FormData();
    fd.append('name', file.name.replace(/\.zip$/i, ''));
    fd.append('catalog', file);
    const csrf = getApiCsrfToken();
    try {
      const res = await fetch('/api/apps/catalogs/upload', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'MONOLITH',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: fd,
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; appsCount?: number };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to upload CasaOS catalog ZIP.');
      }
      setActionMessage(`Imported ${json.appsCount ?? 0} application(s).`);
      await loadAll();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed to upload catalog ZIP.');
    }
  };

  const handleDeleteSource = async (sourceId: string) => {
    setActionError('');
    try {
      await apiRequest(`/api/apps/catalogs/${encodeURIComponent(sourceId)}`, {
        method: 'DELETE',
      });
      await loadAll();
    } catch (err: unknown) {
      setActionError((err as Error).message || 'Failed to remove catalog source.');
    }
  };

  return (
    <div className="flex h-full flex-col bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 select-none overflow-hidden">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 px-5 py-3.5 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <Store className="w-4 h-4 text-neutral-700 dark:text-neutral-300 shrink-0" />
            <h1 className="text-sm font-semibold tracking-tight truncate">{t('app.app_center')}</h1>
          </div>
          <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mt-0.5 truncate">
            {t('appCenter.subtitle')}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="appcenter-custom-app-btn"
            onClick={() => {
              setActionError('');
              setCustomModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3.5 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('appCenter.customWebApp').replace(/^\+\s*/, '')}</span>
          </button>
        </div>
      </header>

      {/* Sub-Navigation Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/40 px-5 py-2 shrink-0">
        <div className="flex items-center gap-1">
          {(
            [
              { id: 'store' as AppCenterTab, label: t('appCenter.storeTab') },
              { id: 'installed' as AppCenterTab, label: `${t('appCenter.installedTab')} (${installedApps.length})` },
              { id: 'sources' as AppCenterTab, label: t('appCenter.sourcesTab') },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={`appcenter-tab-${item.id}`}
              onClick={() => setTab(item.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === item.id
                  ? 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
                  : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-200/70 dark:hover:bg-neutral-800'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <span className="text-[11px] font-mono text-neutral-500 dark:text-neutral-400">
          {dockerHealth
            ? dockerHealth.available
              ? `Docker · ${dockerHealth.mode === 'debian_helper' ? 'Ready' : dockerHealth.mode}`
              : t('appCenter.dockerInactive')
            : '...'}
        </span>
      </div>

      {/* Main Scroll Area */}
      <div className="flex-1 min-h-0 overflow-y-auto monolith-scrollbar p-5 space-y-4">
        {actionError && (
          <div
            role="alert"
            className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3.5 py-2.5 text-xs text-neutral-900 dark:text-neutral-100"
          >
            {actionError}
          </div>
        )}
        {actionMessage && (
          <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/60 px-3.5 py-2.5 text-xs text-neutral-800 dark:text-neutral-200">
            {actionMessage}
          </div>
        )}

        {/* Active Install Progress Line */}
        {activeJob && (
          <div
            data-testid="appcenter-install-progress"
            className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/90 dark:bg-neutral-900/70 p-4 space-y-2"
          >
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="font-medium truncate">{activeJob.message}</span>
              <span className="font-mono tabular-nums font-semibold shrink-0">{activeJob.progress}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
              <div
                className="h-full rounded-full bg-neutral-900 dark:bg-white transition-[width] duration-300"
                style={{ width: `${activeJob.progress}%` }}
              />
            </div>
            {activeJob.error && (
              <p className="text-[11px] text-neutral-600 dark:text-neutral-400">{activeJob.error}</p>
            )}
          </div>
        )}

        {tab === 'store' && (
          <div className="space-y-4">
            {/* Search & Category Filter */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('appCenter.searchCatalog')}
                  className="w-full rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 pl-9 pr-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                />
              </div>

              <select
                value={selectedCategory}
                onChange={(e) => setSelectedCategory(e.target.value)}
                aria-label={t('appCenter.allCategories')}
                className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
              >
                <option value="all">{t('appCenter.allCategories')}</option>
                {categories
                  .filter((c) => c !== 'all')
                  .map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
              </select>

              <button
                type="button"
                onClick={() => void loadAll()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-neutral-200 dark:border-neutral-800 px-3 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingCatalog ? 'animate-spin' : ''}`} />
                <span>{t('activity.refresh')}</span>
              </button>
            </div>

            {syncError && catalogApps.length === 0 && (
              <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50 px-3.5 py-2.5 text-xs text-neutral-600 dark:text-neutral-400">
                {syncError}
              </div>
            )}

            {loadingCatalog ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <div key={n} className="h-32 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 animate-pulse" />
                ))}
              </div>
            ) : filteredCatalog.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-neutral-300 dark:border-neutral-800 p-10 text-center space-y-3">
                <Store className="w-8 h-8 mx-auto text-neutral-400" strokeWidth={1.5} />
                <p className="text-xs text-neutral-600 dark:text-neutral-400 max-w-md mx-auto">
                  {t('appCenter.noCatalogApps')}
                </p>
                <button
                  type="button"
                  onClick={() => setTab('sources')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                >
                  <span>{t('appCenter.sourcesTab')}</span>
                </button>
              </div>
            ) : (
              <div data-testid="appcenter-catalog-grid" className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
                {filteredCatalog.map((item) => {
                  const installed = installedBySlug.get(item.slug);
                  return (
                    <article
                      key={item.id}
                      data-testid={`catalog-card-${item.slug}`}
                      className="flex flex-col justify-between gap-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-4 hover:border-neutral-400 dark:hover:border-neutral-600 transition-colors"
                    >
                      <div className="flex items-start gap-3">
                        <CatalogIcon iconUrl={item.iconUrl} isDocker />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold truncate">{item.name}</h3>
                            <span className="text-[10px] font-mono text-neutral-500 shrink-0">{item.version}</span>
                          </div>
                          <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                            {item.category} · {item.developer}
                          </p>
                        </div>
                      </div>

                      <p className="text-xs text-neutral-600 dark:text-neutral-400 line-clamp-2 min-h-[32px]">
                        {item.tagline || item.description}
                      </p>

                      <div className="flex items-center justify-between gap-2 pt-1 border-t border-neutral-100 dark:border-neutral-900">
                        <span className="font-mono text-[11px] text-neutral-500 tabular-nums">
                          {item.webPort ? `:${item.webPort}` : 'Container'}
                        </span>
                        {installed ? (
                          <button
                            type="button"
                            onClick={() => onOpenInstalledApp(installed.id)}
                            className="inline-flex items-center gap-1 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>{t('appCenter.openApp')}</span>
                          </button>
                        ) : (
                          isAdmin && (
                            <button
                              type="button"
                              data-testid={`install-catalog-${item.slug}`}
                              onClick={() => openInstallConfig(item)}
                              className="rounded-xl bg-neutral-900 dark:bg-white px-3.5 py-1.5 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90"
                            >
                              {t('appCenter.install')}
                            </button>
                          )
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'installed' && (
          <div data-testid="appcenter-installed-list" className="space-y-3">
            {installedApps.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-neutral-300 dark:border-neutral-800 p-10 text-center space-y-3">
                <Box className="w-8 h-8 mx-auto text-neutral-400" strokeWidth={1.5} />
                <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('appCenter.noInstalled')}</p>
              </div>
            ) : (
              installedApps.map((app) => {
                const isBusy = busyAppId === app.id;
                const endpointDisplay =
                  app.appType === 'webapp'
                    ? app.targetUrl
                    : app.webPort
                      ? `:${app.webPort}${app.webPath}`
                      : app.slug;

                return (
                  <article
                    key={app.id}
                    data-testid={`installed-app-row-${app.id}`}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-4"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <CatalogIcon iconUrl={app.iconUrl} isDocker={app.appType === 'docker'} />
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-semibold truncate">{app.name}</h3>
                          <span className="text-[10px] font-mono uppercase text-neutral-500 dark:text-neutral-400">
                            {app.appType}
                          </span>
                          <span className="text-[10px] text-neutral-400">·</span>
                          <span className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
                            {app.status === 'running'
                              ? t('appCenter.running')
                              : app.status === 'installing'
                                ? t('appCenter.installing')
                                : t('appCenter.stopped')}
                          </span>
                        </div>
                        <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                          {endpointDisplay}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid={`open-installed-${app.id}`}
                        onClick={() => onOpenInstalledApp(app.id)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90"
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>{t('appCenter.openApp')}</span>
                      </button>

                      {app.appType === 'docker' && isAdmin && (
                        <>
                          {app.status === 'running' ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleControlDocker(app, 'stop')}
                              className="inline-flex items-center gap-1 rounded-xl border border-neutral-200 dark:border-neutral-800 px-2.5 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
                            >
                              <Square className="w-3 h-3" />
                              <span>{t('appCenter.stop')}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleControlDocker(app, 'start')}
                              className="inline-flex items-center gap-1 rounded-xl border border-neutral-200 dark:border-neutral-800 px-2.5 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
                            >
                              <Play className="w-3 h-3" />
                              <span>{t('appCenter.start')}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleControlDocker(app, 'restart')}
                            className="inline-flex items-center gap-1 rounded-xl border border-neutral-200 dark:border-neutral-800 px-2.5 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
                          >
                            <RotateCw className="w-3 h-3" />
                            <span>{t('appCenter.restart')}</span>
                          </button>
                        </>
                      )}

                      {(isAdmin || app.appType === 'webapp') &&
                        (confirmDeleteId === app.id ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleUninstallApp(app)}
                              className="rounded-xl bg-neutral-900 dark:bg-white px-2.5 py-1.5 text-xs font-medium text-white dark:text-neutral-950"
                            >
                              {t('appCenter.uninstall')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-xl border border-neutral-200 dark:border-neutral-800 px-2 py-1.5 text-xs"
                            >
                              {t('settings.cancel')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            data-testid={`uninstall-${app.id}`}
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteId(app.id)}
                            aria-label={t('appCenter.uninstall')}
                            className="inline-flex items-center justify-center rounded-xl border border-neutral-200 dark:border-neutral-800 p-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ))}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        )}

        {tab === 'sources' && (
          <div className="space-y-4 max-w-3xl">
            {isAdmin && (
              <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold">{t('appCenter.addSourceUrl')}</h2>
                  <div>
                    <input
                      ref={zipInputRef}
                      type="file"
                      accept=".zip,application/zip"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleUploadZipCatalog(file);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => zipInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>{t('appCenter.uploadZip')}</span>
                    </button>
                  </div>
                </div>

                <form onSubmit={handleAddSourceUrl} className="grid grid-cols-1 sm:grid-cols-[180px_1fr_auto] gap-2">
                  <input
                    type="text"
                    required
                    value={newSourceName}
                    onChange={(e) => setNewSourceName(e.target.value)}
                    placeholder="CasaOS Store"
                    className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                  />
                  <input
                    type="url"
                    required
                    value={newSourceUrl}
                    onChange={(e) => setNewSourceUrl(e.target.value)}
                    placeholder="https://casaos-appstore.paodayag.dev/linuxserver.zip"
                    className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                  />
                  <button
                    type="submit"
                    disabled={addingSource}
                    className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
                  >
                    {t('appCenter.sync')}
                  </button>
                </form>
              </div>
            )}

            <div className="divide-y divide-neutral-200 dark:divide-neutral-800 rounded-2xl border border-neutral-200 dark:border-neutral-800">
              {sources.map((src) => (
                <div key={src.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold">{src.name}</span>
                      <span className="font-mono text-[11px] text-neutral-500 tabular-nums">
                        {src.appsCount} apps
                      </span>
                    </div>
                    {src.sourceUrl && (
                      <p className="font-mono text-[11px] text-neutral-500 truncate">{src.sourceUrl}</p>
                    )}
                  </div>

                  {isAdmin && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={syncingSourceId === src.id}
                        onClick={() => void handleSyncSource(src.id)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-200 dark:border-neutral-800 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
                      >
                        <RefreshCw className={`w-3 h-3 ${syncingSourceId === src.id ? 'animate-spin' : ''}`} />
                        <span>{t('appCenter.sync')}</span>
                      </button>
                      {src.id !== 'casaos-linuxserver' && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteSource(src.id)}
                          aria-label={t('finder.delete')}
                          className="rounded-xl border border-neutral-200 dark:border-neutral-800 p-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-900"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Docker Configure & Install Modal */}
      {configuringApp &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/60 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => setConfiguringApp(null)}
          >
            <form
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleInstallDockerApp}
              className="w-full max-w-xl max-h-[85vh] flex flex-col overflow-hidden rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 px-5 py-3.5">
                <div className="flex items-center gap-2.5">
                  <CatalogIcon iconUrl={configuringApp.iconUrl} isDocker />
                  <div>
                    <h3 className="text-sm font-semibold">{configuringApp.name}</h3>
                    <p className="text-[11px] text-neutral-500">{configuringApp.slug}</p>
                  </div>
                </div>
                <button type="button" onClick={() => setConfiguringApp(null)} className="p-1">
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium mb-1">{t('appCenter.webPort')}</label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={cfgWebPort}
                      onChange={(e) => setCfgWebPort(e.target.value)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="block font-medium mb-1">{t('appCenter.webPath')}</label>
                    <input
                      type="text"
                      value={cfgWebPath}
                      onChange={(e) => setCfgWebPath(e.target.value)}
                      className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                    />
                  </div>
                </div>

                {cfgPorts.length > 0 && (
                  <div className="space-y-2">
                    <p className="font-semibold">{t('appCenter.ports')}</p>
                    {cfgPorts.map((p, idx) => (
                      <div key={idx} className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                        <input
                          type="text"
                          value={p.hostPort}
                          onChange={(e) =>
                            setCfgPorts((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, hostPort: e.target.value } : item))
                            )
                          }
                          className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 font-mono text-xs"
                        />
                        <span className="text-neutral-400">:</span>
                        <input
                          type="text"
                          readOnly
                          value={`${p.containerPort}/${p.protocol}`}
                          className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 px-3 py-1.5 font-mono text-xs text-neutral-500"
                        />
                      </div>
                    ))}
                  </div>
                )}

                {cfgVolumes.length > 0 && (
                  <div className="space-y-2">
                    <p className="font-semibold">{t('appCenter.volumes')}</p>
                    {cfgVolumes.map((v, idx) => (
                      <div key={idx} className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                        <input
                          type="text"
                          value={v.hostPath}
                          onChange={(e) =>
                            setCfgVolumes((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, hostPath: e.target.value } : item))
                            )
                          }
                          placeholder="/opt/monolith-nas/appdata/..."
                          className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 font-mono text-xs"
                        />
                        <span className="text-neutral-400">:</span>
                        <input
                          type="text"
                          readOnly
                          value={v.containerPath}
                          className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 px-3 py-1.5 font-mono text-xs text-neutral-500"
                        />
                      </div>
                    ))}
                  </div>
                )}

                {cfgEnvs.length > 0 && (
                  <div className="space-y-2">
                    <p className="font-semibold">{t('appCenter.envs')}</p>
                    {cfgEnvs.map((ev, idx) => (
                      <div key={idx} className="grid grid-cols-[1fr_1fr] items-center gap-2">
                        <input
                          type="text"
                          readOnly
                          value={ev.key}
                          className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 px-3 py-1.5 font-mono text-xs text-neutral-500"
                        />
                        <input
                          type="text"
                          value={ev.value}
                          onChange={(e) =>
                            setCfgEnvs((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item))
                            )
                          }
                          className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 font-mono text-xs"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-neutral-200 dark:border-neutral-800 px-5 py-3.5">
                <button
                  type="button"
                  onClick={() => setConfiguringApp(null)}
                  className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium"
                >
                  {t('settings.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={submittingInstall}
                  className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
                >
                  {submittingInstall ? t('appCenter.installing') : t('appCenter.installNow')}
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}

      {/* Custom Web App Creation Modal */}
      {customModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/60 p-4 text-neutral-900 dark:text-neutral-100"
            onClick={() => setCustomModalOpen(false)}
          >
            <form
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleCreateCustomWebApp}
              data-testid="custom-webapp-modal"
              className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-4 text-xs"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">{t('appCenter.customWebApp')}</h3>
                <button type="button" onClick={() => setCustomModalOpen(false)} className="p-1">
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div>
                <label className="block font-medium mb-1">{t('appCenter.customName')}</label>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="Portainer / Router Admin"
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                />
              </div>

              <div>
                <label className="block font-medium mb-1">{t('appCenter.customUrl')}</label>
                <input
                  type="url"
                  required
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="http://192.168.1.10:9000"
                  className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium mb-1">{t('appCenter.customIconUrl')}</label>
                  <input
                    type="url"
                    value={customIconUrl}
                    onChange={(e) => setCustomIconUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Category</label>
                  <input
                    type="text"
                    value={customCategory}
                    onChange={(e) => setCustomCategory(e.target.value)}
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCustomModalOpen(false)}
                  className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium"
                >
                  {t('settings.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={savingCustom || !customName.trim() || !customUrl.trim()}
                  className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
                >
                  {savingCustom ? t('settings.saving') : t('appCenter.customCreate')}
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}
    </div>
  );
};
