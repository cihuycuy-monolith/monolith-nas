import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, ChevronLeft, ChevronRight, ExternalLink, X } from 'lucide-react';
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
          : 'monolith-accent'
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

// Aplikasi unggulan: satu per layar, bergeser sendiri, bisa digeser dengan panah.
const Featured: React.FC<{ apps: CatalogAppItem[]; onSelect: (app: CatalogAppItem) => void }> = ({ apps, onSelect }) => {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const count = apps.length;
  const current = index % count;
  const move = (step: number) => setIndex((i) => ((i % count) + step + count) % count);

  useEffect(() => {
    if (paused || count < 2) return;
    const timer = setTimeout(() => setIndex((i) => (i + 1) % count), 5000);
    return () => clearTimeout(timer);
  }, [index, paused, count]);

  const arrow =
    'monolith-btn absolute top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-full border border-neutral-200 dark:border-neutral-700 opacity-90 hover:opacity-100';
  return (
    <div
      data-testid="appstore-featured"
      className="relative overflow-hidden rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <div className="flex transition-transform duration-500 ease-out" style={{ transform: `translateX(-${current * 100}%)` }}>
        {apps.map((app, i) => (
          <button
            key={app.id}
            type="button"
            tabIndex={i === current ? 0 : -1}
            aria-hidden={i !== current}
            onClick={() => onSelect(app)}
            className="w-full shrink-0 text-left"
          >
            <div className="h-44 @lg:h-56">
              <Picture url={app.thumbnail || app.screenshots[0]} className="h-full w-full object-cover" />
            </div>
            <div className="flex items-center gap-3 bg-white dark:bg-neutral-950 px-4 py-3">
              <Icon url={app.iconUrl} size="h-10 w-10" />
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold">{app.name}</span>
                <span className="block truncate text-[11px] text-neutral-500">{app.tagline}</span>
              </span>
            </div>
          </button>
        ))}
      </div>
      {count > 1 && (
        <>
          <button type="button" data-testid="featured-prev" aria-label="Previous" onClick={() => move(-1)} className={`${arrow} left-2`}>
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button type="button" data-testid="featured-next" aria-label="Next" onClick={() => move(1)} className={`${arrow} right-2`}>
            <ChevronRight className="h-4 w-4" />
          </button>
          <div className="absolute bottom-3 right-4 flex gap-1.5">
            {apps.map((app, i) => (
              <button
                key={app.id}
                type="button"
                aria-label={app.name}
                onClick={() => setIndex(i)}
                className={`h-1.5 rounded-full transition-all ${i === current ? 'w-4 bg-accent' : 'w-1.5 bg-neutral-300 dark:bg-neutral-700'}`}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
};

// Screenshot diperbesar; panah atau tombol keyboard untuk berpindah.
const Lightbox: React.FC<{ urls: string[]; start: number; onClose: () => void }> = ({ urls, start, onClose }) => {
  const [index, setIndex] = useState(start);
  const move = useCallback((step: number) => setIndex((i) => (i + step + urls.length) % urls.length), [urls.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft') move(-1);
      if (e.key === 'ArrowRight') move(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [move, onClose]);

  const arrow = 'absolute top-1/2 -translate-y-1/2 rounded-full bg-black/60 p-2 text-white hover:bg-accent';
  return createPortal(
    <div data-testid="screenshot-viewer" role="dialog" aria-modal="true" className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/85 p-4" onClick={onClose}>
      <img src={urls[index]} alt="" referrerPolicy="no-referrer" className="max-h-full max-w-full rounded-lg" onClick={(e) => e.stopPropagation()} />
      <button type="button" aria-label="Close" onClick={onClose} className="absolute right-4 top-4 rounded-full bg-black/60 p-2 text-white hover:bg-accent">
        <X className="h-5 w-5" />
      </button>
      {urls.length > 1 && (
        <>
          <button type="button" aria-label="Previous screenshot" onClick={(e) => { e.stopPropagation(); move(-1); }} className={`${arrow} left-4`}>
            <ChevronLeft className="h-5 w-5" />
          </button>
          <button type="button" aria-label="Next screenshot" onClick={(e) => { e.stopPropagation(); move(1); }} className={`${arrow} right-4`}>
            <ChevronRight className="h-5 w-5" />
          </button>
        </>
      )}
    </div>,
    document.body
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
          <Featured apps={featured} onSelect={props.onSelect} />
        </section>
      )}
      {recommended.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">{t('store.recommended')}</h2>
          <div className="grid grid-cols-1 gap-x-4 gap-y-1 @lg:grid-cols-2 @3xl:grid-cols-3">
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
    <div data-testid="appcenter-catalog-grid" className="grid grid-cols-1 gap-x-4 gap-y-1 @lg:grid-cols-2 @3xl:grid-cols-3">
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
  const [zoomed, setZoomed] = useState<number | null>(null);
  const closeZoom = useCallback(() => setZoomed(null), []);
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
                className="monolith-btn rounded-full border border-neutral-300 dark:border-neutral-700 px-4 py-1.5 text-xs font-medium"
              >
                {t('store.customInstall')}
              </button>
            )}
          </div>
        </div>
      </div>

      {customForm}

      <dl className="grid grid-cols-2 gap-3 border-y border-neutral-200 dark:border-neutral-800 py-3 @lg:grid-cols-4">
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
            {app.screenshots.map((url, i) => (
              <button
                key={url}
                type="button"
                data-testid="screenshot-thumb"
                aria-label={`${t('store.screenshots')} ${i + 1}`}
                onClick={() => setZoomed(i)}
                className="shrink-0 cursor-zoom-in"
              >
                <Picture url={url} className="h-48 w-auto rounded-xl" />
              </button>
            ))}
          </div>
        </section>
      )}

      {zoomed !== null && <Lightbox urls={app.screenshots} start={zoomed} onClose={closeZoom} />}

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
