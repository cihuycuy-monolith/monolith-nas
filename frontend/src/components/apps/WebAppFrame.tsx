import React, { useMemo, useState } from 'react';
import { Box, ExternalLink, Globe, Play, RefreshCw } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { InstalledAppItem } from '../../types/monolith';
import { apiRequest } from '../../utils/api';

interface WebAppFrameProps {
  app: InstalledAppItem;
  isAdmin?: boolean;
  onAppUpdated?: () => Promise<void> | void;
}

export function resolveInstalledAppUrl(app: InstalledAppItem): string {
  if (app.appType === 'webapp') {
    return app.targetUrl || '';
  }
  if (!app.webPort || app.webPort <= 0) {
    return '';
  }
  const cleanPath = app.webPath ? (app.webPath.startsWith('/') ? app.webPath : `/${app.webPath}`) : '/';
  if (typeof window === 'undefined') {
    return `http://localhost:${app.webPort}${cleanPath}`;
  }
  // Lewat HTTPS, aplikasi diambil dari port perantara monolithd.
  if (window.location.protocol === 'https:' && app.proxyPort) {
    return `https://${window.location.hostname}:${app.proxyPort}${cleanPath}`;
  }
  return `http://${window.location.hostname}:${app.webPort}${cleanPath}`;
}

export const WebAppFrame: React.FC<WebAppFrameProps> = ({
  app,
  isAdmin = false,
  onAppUpdated,
}) => {
  const { t } = useI18n();
  const [imgFailed, setImgFailed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [starting, setStarting] = useState(false);
  const [controlError, setControlError] = useState('');

  const resolvedUrl = useMemo(() => resolveInstalledAppUrl(app), [app]);
  const isDockerStopped = app.appType === 'docker' && app.status !== 'running';

  const handleStartDocker = async () => {
    setStarting(true);
    setControlError('');
    try {
      await apiRequest(`/api/apps/installed/${encodeURIComponent(app.id)}/control`, {
        method: 'POST',
        body: JSON.stringify({ action: 'start' }),
      });
      await onAppUpdated?.();
      setReloadNonce((n) => n + 1);
    } catch (err: unknown) {
      setControlError((err as Error).message || 'Failed to start container.');
    } finally {
      setStarting(false);
    }
  };

  return (
    <div data-testid={`webapp-frame-${app.id}`} className="flex h-full w-full flex-col bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50/90 dark:bg-neutral-900/80 px-3.5 text-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950">
            {app.iconUrl && !imgFailed ? (
              <img
                src={app.iconUrl}
                alt=""
                referrerPolicy="no-referrer"
                onError={() => setImgFailed(true)}
                className="h-full w-full object-cover"
              />
            ) : app.appType === 'docker' ? (
              <Box className="w-3.5 h-3.5 text-neutral-600 dark:text-neutral-300" />
            ) : (
              <Globe className="w-3.5 h-3.5 text-neutral-600 dark:text-neutral-300" />
            )}
          </div>
          <span className="font-semibold truncate">{app.name}</span>
          {resolvedUrl && (
            <span className="hidden sm:inline font-mono text-[11px] text-neutral-500 dark:text-neutral-400 truncate max-w-[320px]">
              {resolvedUrl}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isDockerStopped && (
            <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
              {t('appCenter.stopped')}
            </span>
          )}
          {resolvedUrl && (
            <a
              data-testid="webapp-frame-open-tab"
              href={resolvedUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t('appCenter.openApp')}
              title={t('appCenter.openApp')}
              className="inline-flex items-center rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
          <button
            type="button"
            data-testid="webapp-frame-reload"
            onClick={() => setReloadNonce((n) => n + 1)}
            aria-label={t('appCenter.refreshFrame')}
            title={t('appCenter.refreshFrame')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 px-2.5 py-1 text-[11px] font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <RefreshCw className="w-3 h-3" />
            <span className="hidden sm:inline">{t('appCenter.refreshFrame')}</span>
          </button>
        </div>
      </div>

      {controlError && (
        <div role="alert" className="border-b border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 px-3.5 py-2 text-xs">
          {controlError}
        </div>
      )}

      {isDockerStopped ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <Box className="w-10 h-10 text-neutral-400" strokeWidth={1.5} />
          <p className="text-sm font-semibold">{app.name}</p>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 max-w-sm">
            {t('appCenter.stopped')}
          </p>
          {isAdmin && (
            <button
              type="button"
              disabled={starting}
              onClick={() => void handleStartDocker()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{t('appCenter.start')}</span>
            </button>
          )}
        </div>
      ) : resolvedUrl && resolvedUrl.startsWith('http:') && window.location.protocol === 'https:' ? (
        // Browser menolak halaman HTTP di dalam halaman HTTPS, jadi dibuka di tab baru.
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <Globe className="w-9 h-9 text-neutral-400" strokeWidth={1.5} />
          <p className="text-sm font-semibold">{app.name}</p>
          <a
            href={resolvedUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{resolvedUrl}</span>
          </a>
        </div>
      ) : resolvedUrl ? (
        <iframe
          key={`${app.id}-${reloadNonce}`}
          src={resolvedUrl}
          title={app.name}
          sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
          allow="fullscreen; clipboard-read; clipboard-write; autoplay"
          className="flex-1 w-full border-0 bg-white dark:bg-neutral-950"
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-neutral-500 dark:text-neutral-400">
          <Globe className="w-9 h-9 text-neutral-400" strokeWidth={1.5} />
          <p className="font-medium text-neutral-800 dark:text-neutral-200">{app.name}</p>
          <p>No Web UI port or target URL configured for this application.</p>
        </div>
      )}
    </div>
  );
};
