import React, { useState } from 'react';
import { Box, ExternalLink } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { AppId, CatalogAppItem, InstalledAppItem } from '../../types/monolith';

interface StoreProps {
  isAdmin: boolean;
  busy: boolean;
  installed: Map<string, InstalledAppItem>;
  onSelect: (app: CatalogAppItem) => void;
  onInstall: (app: CatalogAppItem) => void;
  onOpen: (appId: AppId) => void;
}

const Icon: React.FC<{ url: string; size?: string }> = ({ url, size = 'h-14 w-14' }) => {
  const [failed, setFailed] = useState(false);
  return (
    <div
      className={`${size} flex shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-neutral-100 dark:bg-neutral-900`}
    >
      {url && !failed ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-contain"
        />
      ) : (
        <Box className="h-6 w-6 text-neutral-500" />
      )}
    </div>
  );
};

const Picture: React.FC<{ url: string; className: string }> = ({ url, className }) => {
  const [failed, setFailed] = useState(false);
  if (!url || failed) return null;
  return (
    <img
      src={url}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={className}
    />
  );
};

const ActionButton: React.FC<StoreProps & { app: CatalogAppItem; label: string; testId?: string }> = ({
  app,
  label,
  testId,
  isAdmin,
  busy,
  installed,
  onInstall,
  onOpen,
}) => {
  const { t } = useI18n();
  const existing = installed.get(app.slug);
  if (!existing && !isAdmin) return null;
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={!existing && busy}
      onClick={(e) => {
        e.stopPropagation();
        if (existing) onOpen(existing.id);
        else onInstall(app);
      }}
      className={`shrink-0 rounded-full px-4 py-1.5 text-xs font-semibold disabled:opacity-40 ${
        existing
          ? 'bg-neutral-200 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100'
          : 'bg-neutral-900 text-white dark:bg-white dark:text-neutral-950'
      }`}
    >
      {existing ? t('appCenter.openApp') : label}
    </button>
  );
};

const Row: React.FC<StoreProps & { app: CatalogAppItem; testIds?: boolean }> = ({ testIds, ...props }) => {
  const { t } = useI18n();
  const { app, onSelect } = props;
  return (
    <div
      data-testid={testIds ? `catalog-card-${app.slug}` : undefined}
      className="flex items-center gap-3 rounded-2xl p-2 hover:bg-neutral-100 dark:hover:bg-neutral-900"
    >
      <button type="button" onClick={() => onSelect(app)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
        <Icon url={app.iconUrl} />
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold">{app.name}</span>
          <span className="block truncate text-[11px] text-neutral-500 dark:text-neutral-400">
            {app.tagline || app.description}
          </span>
          <span className="block truncate text-[10px] text-neutral-400">{app.category}</span>
        </span>
      </button>
      <ActionButton {...props} label={t('store.get')} testId={testIds ? `install-catalog-${app.slug}` : undefined} />
    </div>
  );
};

// Halaman depan toko: aplikasi unggulan dan rekomendasi.
export const StoreHome: React.FC<StoreProps & { apps: CatalogAppItem[] }> = ({ apps, ...props }) => {
  const { t } = useI18n();
  const featured = apps
    .filter((app) => app.featured)
    .sort((a, b) => (a.featured || 0) - (b.featured || 0))
    .slice(0, 8);
  const recommended = apps
    .filter((app) => app.recommended)
    .sort((a, b) => (a.recommended || 0) - (b.recommended || 0))
    .slice(0, 6);
  return (
    <>
      {featured.length > 0 && (
        <section className="space-y-2.5">
          <h2 className="text-sm font-semibold">{t('store.featured')}</h2>
          <div data-testid="appstore-featured" className="monolith-scrollbar flex gap-3 overflow-x-auto pb-2">
            {featured.map((app) => (
              <button
                key={app.id}
                type="button"
                onClick={() => props.onSelect(app)}
                className="w-64 shrink-0 overflow-hidden rounded-2xl border border-neutral-200 dark:border-neutral-800 text-left"
              >
                <div className="h-32 bg-neutral-100 dark:bg-neutral-900">
                  <Picture url={app.thumbnail || app.screenshots[0]} className="h-full w-full object-cover" />
                </div>
                <div className="flex items-center gap-2.5 p-3">
                  <Icon url={app.iconUrl} size="h-9 w-9" />
                  <span className="min-w-0">
                    <span className="block truncate text-xs font-semibold">{app.name}</span>
                    <span className="block truncate text-[11px] text-neutral-500">{app.tagline}</span>
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}
      {recommended.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">{t('store.recommended')}</h2>
          <div className="grid grid-cols-1 gap-x-4 gap-y-1 md:grid-cols-2 lg:grid-cols-3">
            {recommended.map((app) => (
              <Row key={app.id} {...props} app={app} />
            ))}
          </div>
        </section>
      )}
    </>
  );
};

export const StoreList: React.FC<StoreProps & { title: string; apps: CatalogAppItem[] }> = ({
  title,
  apps,
  ...props
}) => (
  <section className="space-y-2">
    <h2 className="text-sm font-semibold">
      {title} <span className="font-normal text-neutral-400">{apps.length}</span>
    </h2>
    <div data-testid="appcenter-catalog-grid" className="grid grid-cols-1 gap-x-4 gap-y-1 md:grid-cols-2 lg:grid-cols-3">
      {apps.map((app) => (
        <Row key={app.id} {...props} app={app} testIds />
      ))}
    </div>
  </section>
);

// Deskripsi toko memakai markdown sederhana: judul, daftar, dan paragraf.
const Markdown: React.FC<{ text: string }> = ({ text }) => {
  const plain = (line: string) => line.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '');
  return (
    <div className="space-y-1.5 text-xs leading-relaxed text-neutral-700 dark:text-neutral-300">
      {text.split('\n').map((raw, i) => {
        const line = raw.trim();
        if (!line || /^[-=*]{3,}$/.test(line) || line.startsWith('!')) return null;
        const heading = line.match(/^#{1,6}\s+(.*)/);
        if (heading) {
          return (
            <h3 key={i} className="pt-2 text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">
              {plain(heading[1])}
            </h3>
          );
        }
        const item = line.match(/^(?:[-*+]|\d+\.)\s+(.*)/);
        if (item) {
          return (
            <p key={i} className="pl-4 -indent-3">
              • {plain(item[1])}
            </p>
          );
        }
        return <p key={i}>{plain(line)}</p>;
      })}
    </div>
  );
};

export const StoreDetail: React.FC<
  StoreProps & { app: CatalogAppItem; onCustomize: () => void; customForm: React.ReactNode }
> = ({ app, onCustomize, customForm, ...props }) => {
  const { t } = useI18n();
  const facts = [
    [t('store.category'), app.category],
    [t('store.developer'), app.developer],
    [t('store.version'), app.version],
    [t('appCenter.webPort'), app.webPort ? String(app.webPort) : '—'],
  ];
  const links = [
    [t('store.website'), app.website],
    [t('store.documentation'), app.docs],
    [t('store.source'), app.repository],
  ].filter(([, url]) => url);
  return (
    <article data-testid="appstore-detail" className="space-y-5">
      <div className="flex items-center gap-4">
        <Icon url={app.iconUrl} size="h-20 w-20" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold">{app.name}</h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">{app.tagline}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ActionButton {...props} app={app} label={t('appCenter.install')} testId="appstore-detail-install" />
            {props.isAdmin && !props.installed.has(app.slug) && (
              <button
                type="button"
                data-testid="appstore-customize"
                onClick={onCustomize}
                className="rounded-full border border-neutral-300 dark:border-neutral-700 px-4 py-1.5 text-xs font-medium"
              >
                {t('store.customInstall')}
              </button>
            )}
          </div>
        </div>
      </div>

      {customForm}

      <dl className="grid grid-cols-2 gap-3 border-y border-neutral-200 dark:border-neutral-800 py-3 md:grid-cols-4">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0 text-center">
            <dt className="text-[10px] uppercase tracking-wide text-neutral-400">{label}</dt>
            <dd className="truncate text-xs font-semibold">{value}</dd>
          </div>
        ))}
      </dl>

      {app.screenshots.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">{t('store.screenshots')}</h3>
          <div className="monolith-scrollbar flex gap-3 overflow-x-auto pb-2">
            {app.screenshots.map((url) => (
              <Picture key={url} url={url} className="h-48 w-auto shrink-0 rounded-xl" />
            ))}
          </div>
        </section>
      )}

      {app.tips && (
        <section className="space-y-2 rounded-2xl border border-neutral-300 dark:border-neutral-700 p-4">
          <h3 className="text-sm font-semibold">{t('store.tips')}</h3>
          <Markdown text={app.tips} />
        </section>
      )}

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">{t('store.overview')}</h3>
        <Markdown text={app.description} />
      </section>

      {links.length > 0 && (
        <div className="flex flex-wrap gap-4">
          {links.map(([label, url]) => (
            <a
              key={label}
              href={url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs font-medium underline"
            >
              {label}
              <ExternalLink className="h-3 w-3" />
            </a>
          ))}
        </div>
      )}
    </article>
  );
};
