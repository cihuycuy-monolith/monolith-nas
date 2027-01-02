import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Box, ExternalLink, Globe, MoreHorizontal, Play, RotateCw, Settings, Square, Trash2, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { AppId, AppInstallJobStatus, InstalledAppItem } from '../../types/monolith';
import { apiRequest } from '../../utils/api';
import { HostPathPicker } from './HostPathPicker';

interface AppsSectionProps {
  installedApps: InstalledAppItem[];
  onAppsChanged: () => Promise<void> | void;
  onOpenInstalledApp?: (appId: AppId) => void;
}

interface AppConfig {
  name: string;
  webPort: number | null;
  webPath: string;
  ports: Array<{ containerPort: string; hostPort: string; protocol: string }>;
  volumes: Array<{ containerPath: string; hostPath: string }>;
  envs: Array<{ key: string; value: string }>;
  composeYaml: string;
}

type ControlAction = 'start' | 'stop' | 'restart';

const FIELD =
  'w-full min-w-0 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 font-mono text-xs';
const MENU_ITEM =
  'flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40';

const AppIcon: React.FC<{ app: InstalledAppItem }> = ({ app }) => {
  const [failed, setFailed] = useState(false);
  const Fallback = app.appType === 'docker' ? Box : Globe;
  return (
    <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900">
      {app.iconUrl && !failed ? (
        <img src={app.iconUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="h-full w-full object-cover p-1" />
      ) : (
        <Fallback className="w-5 h-5 text-neutral-600 dark:text-neutral-300" />
      )}
    </div>
  );
};

export const AppsSection: React.FC<AppsSectionProps> = ({ installedApps, onAppsChanged, onOpenInstalledApp }) => {
  const { t } = useI18n();
  const [menu, setMenu] = useState<{ app: InstalledAppItem; top: number; right: number } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [removing, setRemoving] = useState<InstalledAppItem | null>(null);
  const [editing, setEditing] = useState<{ app: InstalledAppItem; config: AppConfig } | null>(null);
  const [mode, setMode] = useState<'form' | 'yaml'>('form');
  const [job, setJob] = useState<AppInstallJobStatus | null>(null);

  useEffect(() => {
    void onAppsChanged();
  }, [onAppsChanged]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  // Follow the job that recreates the container after a settings change.
  useEffect(() => {
    if (!job || job.status !== 'running') return;
    const timer = window.setInterval(async () => {
      try {
        const res = await apiRequest<{ job: AppInstallJobStatus }>(`/api/apps/install-status/${encodeURIComponent(job.jobId)}`);
        setJob(res.job);
        if (res.job.status !== 'running') {
          if (res.job.status === 'completed') setMessage(t('apps.applied'));
          else setError(res.job.error || res.job.message);
          await onAppsChanged();
        }
      } catch {
        setJob(null);
      }
    }, 900);
    return () => window.clearInterval(timer);
  }, [job, onAppsChanged, t]);

  const run = async (app: InstalledAppItem, task: () => Promise<unknown>) => {
    setMenu(null);
    setBusyId(app.id);
    setError('');
    setMessage('');
    try {
      await task();
      await onAppsChanged();
    } catch (err: unknown) {
      setError((err as Error).message || 'Operation failed.');
    } finally {
      setBusyId(null);
    }
  };

  const control = (app: InstalledAppItem, action: ControlAction) =>
    run(app, () =>
      apiRequest(`/api/apps/installed/${encodeURIComponent(app.id)}/control`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      })
    );

  const uninstall = (app: InstalledAppItem) => {
    setRemoving(null);
    void run(app, () => apiRequest(`/api/apps/installed/${encodeURIComponent(app.id)}`, { method: 'DELETE' }));
  };

  const configure = (app: InstalledAppItem) =>
    run(app, async () => {
      const res = await apiRequest<{ config: AppConfig }>(`/api/apps/installed/${encodeURIComponent(app.id)}/config`);
      setMode('form');
      setEditing({ app, config: res.config });
    });

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const { app, config } = editing;
    void run(app, async () => {
      const res = await apiRequest<{ jobId: string }>(`/api/apps/installed/${encodeURIComponent(app.id)}/config`, {
        method: 'PUT',
        body: JSON.stringify({
          ...config,
          mode,
          ports: config.ports.filter((p) => p.containerPort.trim()),
          volumes: config.volumes.filter((v) => v.containerPath.trim()),
          envs: config.envs.filter((v) => v.key.trim()),
        }),
      });
      setEditing(null);
      setJob({
        jobId: res.jobId,
        appId: app.id,
        slug: app.slug,
        name: config.name,
        status: 'running',
        progress: 30,
        message: t('apps.applying'),
        error: null,
        updatedAt: new Date().toISOString(),
      });
    });
  };

  const patch = (changes: Partial<AppConfig>) =>
    setEditing((current) => current && { ...current, config: { ...current.config, ...changes } });

  // One editable list (ports, volumes, or environment variables).
  const rows = <K extends 'ports' | 'volumes' | 'envs'>(
    kind: K,
    title: string,
    fields: Array<[keyof AppConfig[K][number] & string, string]>,
    empty: AppConfig[K][number]
  ) => {
    if (!editing) return null;
    const list = editing.config[kind] as unknown as Array<Record<string, string>>;
    const update = (next: Array<Record<string, string>>) => patch({ [kind]: next } as unknown as Partial<AppConfig>);
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="font-semibold">{title}</p>
          <button
            type="button"
            data-testid={`apps-add-${kind}`}
            onClick={() => update([...list, { ...(empty as unknown as Record<string, string>) }])}
            className="rounded-lg border border-neutral-300 dark:border-neutral-700 px-2 py-0.5 text-[11px] font-medium"
          >
            + {t('apps.add')}
          </button>
        </div>
        {list.map((item, index) => (
          <div key={index} className="flex items-center gap-2">
            {fields.map(([field, placeholder]) =>
              field === 'hostPath' ? (
                <HostPathPicker
                  key={field}
                  value={item[field] ?? ''}
                  onChange={(next) => update(list.map((row, i) => (i === index ? { ...row, [field]: next } : row)))}
                />
              ) : (
              <input
                key={field}
                type="text"
                value={item[field] ?? ''}
                placeholder={placeholder}
                aria-label={placeholder}
                onChange={(e) => update(list.map((row, i) => (i === index ? { ...row, [field]: e.target.value } : row)))}
                className={FIELD}
              />
              )
            )}
            <button type="button" aria-label={t('finder.delete')} onClick={() => update(list.filter((_, i) => i !== index))} className="p-1 shrink-0">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    );
  };

  const statusLabel = (app: InstalledAppItem) =>
    app.status === 'running' ? t('appCenter.running') : app.status === 'installing' ? t('appCenter.installing') : t('appCenter.stopped');

  // Pengaturan aplikasi tampil di dalam jendela Settings, menggantikan daftar.
  if (editing) {
    return (
      <div className="space-y-4 max-w-2xl" data-testid="settings-apps">
        <button
          type="button"
          data-testid="apps-config-back"
          onClick={() => {
            setError('');
            setEditing(null);
          }}
          className="monolith-btn inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          {t('settings.apps')}
        </button>
        <form
          onSubmit={save}
          data-testid="apps-config"
          className="flex flex-col overflow-hidden rounded-2xl border border-neutral-200 dark:border-neutral-800"
        >
          <div className="flex items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 px-5 py-3.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <AppIcon app={editing.app} />
              <div className="min-w-0">
                <h3 className="text-sm font-semibold truncate">{t('apps.configure')}</h3>
                <p className="text-[11px] text-neutral-500 truncate">{editing.app.slug}</p>
              </div>
            </div>
            <div className="flex items-center gap-1">
              {(['form', 'yaml'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  data-testid={`apps-mode-${item}`}
                  onClick={() => setMode(item)}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                    mode === item ? 'monolith-accent' : 'text-neutral-500'
                  }`}
                >
                  {item === 'form' ? t('apps.formTab') : 'YAML'}
                </button>
              ))}
              <button type="button" aria-label={t('settings.cancel')} onClick={() => setEditing(null)} className="p-1">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="p-5 space-y-4 text-xs">
            <div className="grid grid-cols-3 gap-2">
              <label className="space-y-1">
                <span className="font-medium">{t('apps.name')}</span>
                <input type="text" required value={editing.config.name} onChange={(e) => patch({ name: e.target.value })} className={FIELD} />
              </label>
              <label className="space-y-1">
                <span className="font-medium">{t('appCenter.webPort')}</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={editing.config.webPort ?? ''}
                  onChange={(e) => patch({ webPort: e.target.value ? Number(e.target.value) : null })}
                  className={FIELD}
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium">{t('appCenter.webPath')}</span>
                <input type="text" value={editing.config.webPath} onChange={(e) => patch({ webPath: e.target.value })} className={FIELD} />
              </label>
            </div>

            {mode === 'form' ? (
              <>
                {rows('ports', t('appCenter.ports'), [['hostPort', 'Host'], ['containerPort', 'Container'], ['protocol', 'tcp / udp']], {
                  hostPort: '',
                  containerPort: '',
                  protocol: 'tcp',
                })}
                {rows('volumes', t('appCenter.volumes'), [['hostPath', '/DATA/...'], ['containerPath', 'Container']], {
                  hostPath: '',
                  containerPath: '',
                })}
                {rows('envs', t('appCenter.envs'), [['key', 'KEY'], ['value', 'value']], { key: '', value: '' })}
              </>
            ) : (
              <textarea
                value={editing.config.composeYaml}
                onChange={(e) => patch({ composeYaml: e.target.value })}
                spellCheck={false}
                rows={18}
                aria-label="docker-compose.yml"
                className={`${FIELD} whitespace-pre`}
              />
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-neutral-200 dark:border-neutral-800 px-5 py-3.5">
            <button type="button" onClick={() => setEditing(null)} className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium">
              {t('settings.cancel')}
            </button>
            <button
              type="submit"
              disabled={busyId !== null}
              className="monolith-accent rounded-xl px-4 py-2 text-xs font-medium hover:opacity-90 disabled:opacity-40"
            >
              {t('apps.save')}
            </button>
          </div>
          {error && <p className="border-t border-neutral-200 dark:border-neutral-800 px-5 py-2 text-xs break-words">{error}</p>}
        </form>
      </div>
    );
  }

  return (
    <div className="space-y-4 max-w-2xl" data-testid="settings-apps">
      <h2 className="text-base font-semibold">{t('settings.apps')}</h2>

      {error && (
        <div role="alert" className="rounded-xl border border-neutral-400 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3.5 py-2.5 text-xs break-words">
          {error}
        </div>
      )}
      {message && (
        <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/60 px-3.5 py-2.5 text-xs">{message}</div>
      )}
      {job?.status === 'running' && (
        <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 px-3.5 py-2.5 text-xs">{t('apps.applying')}</div>
      )}

      {installedApps.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-neutral-300 dark:border-neutral-800 p-10 text-center space-y-3">
          <Box className="w-8 h-8 mx-auto text-neutral-400" strokeWidth={1.5} />
          <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('apps.empty')}</p>
        </div>
      ) : (
        <div className="divide-y divide-neutral-200 dark:divide-neutral-800 rounded-2xl border border-neutral-200 dark:border-neutral-800">
          {installedApps.map((app) => (
            <div key={app.id} data-testid={`installed-app-row-${app.id}`} className="flex items-center gap-3 p-3.5">
              <AppIcon app={app} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold truncate">{app.name}</p>
                <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                  {statusLabel(app)} ·{' '}
                  <span className="font-mono">{app.appType === 'webapp' ? app.targetUrl : app.webPort ? `:${app.webPort}${app.webPath}` : app.slug}</span>
                </p>
              </div>
              <button
                type="button"
                data-testid={`apps-menu-${app.id}`}
                disabled={busyId === app.id || app.status === 'installing'}
                aria-label={`${t('apps.menu')}: ${app.name}`}
                aria-haspopup="menu"
                onClick={(e) => {
                  const box = e.currentTarget.getBoundingClientRect();
                  const top = Math.min(box.bottom + 4, window.innerHeight - 230);
                  setMenu(menu?.app.id === app.id ? null : { app, top, right: window.innerWidth - box.right });
                }}
                className="monolith-btn rounded-xl border border-neutral-200 dark:border-neutral-800 p-2 hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            </div>
          ))}
        </div>
      )}

      {menu &&
        createPortal(
          <div className="fixed inset-0 z-[1100] text-neutral-900 dark:text-neutral-100" onClick={() => setMenu(null)}>
            <div
              role="menu"
              data-testid="apps-menu"
              onClick={(e) => e.stopPropagation()}
              style={{ top: menu.top, right: menu.right }}
              className="absolute w-44 overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 py-1 shadow-2xl"
            >
              <button
                type="button"
                role="menuitem"
                className={MENU_ITEM}
                disabled={!onOpenInstalledApp}
                onClick={() => {
                  setMenu(null);
                  onOpenInstalledApp?.(menu.app.id);
                }}
              >
                <ExternalLink className="w-3.5 h-3.5" />
                {t('appCenter.openApp')}
              </button>
              {menu.app.appType === 'docker' && (
                <>
                  {menu.app.status === 'running' ? (
                    <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => void control(menu.app, 'stop')}>
                      <Square className="w-3.5 h-3.5" />
                      {t('appCenter.stop')}
                    </button>
                  ) : (
                    <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => void control(menu.app, 'start')}>
                      <Play className="w-3.5 h-3.5" />
                      {t('appCenter.start')}
                    </button>
                  )}
                  <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => void control(menu.app, 'restart')}>
                    <RotateCw className="w-3.5 h-3.5" />
                    {t('appCenter.restart')}
                  </button>
                  <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => void configure(menu.app)}>
                    <Settings className="w-3.5 h-3.5" />
                    {t('apps.configure')}
                  </button>
                </>
              )}
              <button
                type="button"
                role="menuitem"
                className={MENU_ITEM}
                onClick={() => {
                  setRemoving(menu.app);
                  setMenu(null);
                }}
              >
                <Trash2 className="w-3.5 h-3.5" />
                {t('appCenter.uninstall')}
              </button>
            </div>
          </div>,
          document.body
        )}

      {removing &&
        createPortal(
          <div className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/60 p-4 text-neutral-900 dark:text-neutral-100">
            <div role="alertdialog" className="w-full max-w-sm space-y-4 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl">
              <p className="text-sm">{t('apps.confirmUninstall', { name: removing.name })}</p>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setRemoving(null)} className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium">
                  {t('settings.cancel')}
                </button>
                <button
                  type="button"
                  data-testid="apps-confirm-uninstall"
                  onClick={() => uninstall(removing)}
                  className="monolith-accent rounded-xl px-4 py-2 text-xs font-medium"
                >
                  {t('appCenter.uninstall')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

    </div>
  );
};
