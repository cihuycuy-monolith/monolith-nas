import React, { useState } from 'react';
import {
  Activity,
  Box,
  Film,
  FolderOpen,
  Globe,
  HardDriveDownload,
  Image,
  Music,
  Settings,
  Store,
} from 'lucide-react';
import { TrashEmptyIcon, TrashFullIcon } from '../components/icons/MonolithIcons';
import { getAppTranslationKey, type TranslationKey } from '../i18n/translations';
import type { AppId, BuiltinAppId, InstalledAppItem, UserRole } from '../types/monolith';

export interface AppDefinition {
  id: AppId;
  name: string;
  category: 'Files' | 'Media' | 'System';
  description: string;
  defaultSize: { width: number; height: number };
  adminOnly?: boolean;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  iconUrl?: string;
  isDynamic?: boolean;
  appType?: 'builtin' | 'docker' | 'webapp';
}

export const APPS: AppDefinition[] = [
  {
    id: 'finder',
    iconUrl: '/icons/finder.png',
    name: 'File Manager',
    category: 'Files',
    description: 'Browse, upload, organize, and preview Monolith OS files and partitions',
    defaultSize: { width: 920, height: 600 },
    icon: FolderOpen,
    appType: 'builtin',
  },
  {
    id: 'photos',
    iconUrl: '/icons/photos.png',
    name: 'Photos',
    category: 'Media',
    description: 'Monochrome and color photo gallery viewer',
    defaultSize: { width: 880, height: 580 },
    icon: Image,
    appType: 'builtin',
  },
  {
    id: 'videos',
    iconUrl: '/icons/videos.png',
    name: 'Videos',
    category: 'Media',
    description: 'Stream browser-compatible MP4 and WEBM video',
    defaultSize: { width: 860, height: 560 },
    icon: Film,
    appType: 'builtin',
  },
  {
    id: 'music',
    iconUrl: '/icons/music.png',
    name: 'Music',
    category: 'Media',
    description: 'Audio library playback and playlists',
    defaultSize: { width: 780, height: 520 },
    icon: Music,
    appType: 'builtin',
  },
  {
    id: 'backup',
    iconUrl: '/icons/backup.png',
    name: 'Backup',
    category: 'System',
    description: 'Additive incremental backup across system storage and connected disks',
    defaultSize: { width: 880, height: 580 },
    adminOnly: true,
    icon: HardDriveDownload,
    appType: 'builtin',
  },
  {
    id: 'activity',
    iconUrl: '/icons/activity.png',
    name: 'Activity Monitor',
    category: 'System',
    description: 'Audit logs, transfers, and active sessions',
    defaultSize: { width: 860, height: 560 },
    adminOnly: true,
    icon: Activity,
    appType: 'builtin',
  },
  {
    id: 'app_center',
    iconUrl: '/icons/app_center.png',
    name: 'App Center',
    category: 'System',
    description: 'Discover Docker apps from CasaOS catalogs and register Custom Web Apps',
    defaultSize: { width: 960, height: 640 },
    adminOnly: true,
    icon: Store,
    appType: 'builtin',
  },
  {
    id: 'settings',
    iconUrl: '/icons/settings.png',
    name: 'Settings',
    category: 'System',
    description: 'Appearance, accounts, network, and system',
    defaultSize: { width: 920, height: 620 },
    icon: Settings,
    appType: 'builtin',
  },
  {
    id: 'trash',
    iconUrl: '/icons/trash.png',
    name: 'Trash',
    category: 'Files',
    description: 'Open Trash in File Manager to recover or purge deleted items',
    defaultSize: { width: 920, height: 600 },
    icon: TrashEmptyIcon,
    appType: 'builtin',
  },
];

export function installedAppToDefinition(item: InstalledAppItem): AppDefinition {
  return {
    id: item.id,
    name: item.name,
    category: 'System',
    description: item.description || item.targetUrl || `Docker App · ${item.slug}`,
    defaultSize: { width: 1024, height: 680 },
    icon: item.appType === 'docker' ? Box : Globe,
    iconUrl: item.iconUrl || undefined,
    isDynamic: true,
    appType: item.appType,
  };
}

export function getVisibleApps(role: UserRole, installedApps: InstalledAppItem[] = []): AppDefinition[] {
  const builtins = APPS.filter((app) => !app.adminOnly || role === 'master_admin');
  const dynamic = installedApps.map(installedAppToDefinition);
  return [...builtins, ...dynamic];
}

export function isDynamicAppId(id: string): id is `docker:${string}` | `webapp:${string}` {
  return id.startsWith('docker:') || id.startsWith('webapp:');
}

export function getAppById(id: AppId, installedApps: InstalledAppItem[] = []): AppDefinition {
  const builtin = APPS.find((a) => a.id === id);
  if (builtin) return builtin;
  const installed = installedApps.find((item) => item.id === id);
  if (installed) return installedAppToDefinition(installed);
  return {
    id,
    name: id.replace(/^(docker:|webapp:)/, ''),
    category: 'System',
    description: '',
    defaultSize: { width: 960, height: 640 },
    icon: id.startsWith('docker:') ? Box : Globe,
    isDynamic: isDynamicAppId(id),
    appType: id.startsWith('docker:') ? 'docker' : 'webapp',
  };
}

export function getAppDisplayName(
  appId: AppId,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
  installedApps: InstalledAppItem[] = []
): string {
  if (isDynamicAppId(appId)) {
    const installed = installedApps.find((item) => item.id === appId);
    return installed?.name || appId.replace(/^(docker:|webapp:)/, '');
  }
  return t(getAppTranslationKey(appId as BuiltinAppId));
}

export const MonolithAppTile: React.FC<{
  app: AppDefinition;
  size?: 'sm' | 'md' | 'lg';
  active?: boolean;
  trashFull?: boolean;
}> = ({ app, size = 'md', active = false, trashFull = false }) => {
  const [imgFailed, setImgFailed] = useState(false);
  const Icon = app.id === 'trash' && trashFull ? TrashFullIcon : app.icon;
  const sizeClass =
    size === 'sm'
      ? 'w-10 h-10 rounded-xl'
      : size === 'lg'
        ? 'w-16 h-16 rounded-[18px]'
        : 'w-12 h-12 rounded-[14px]';
  const iconClass = size === 'sm' ? 'w-5 h-5' : size === 'lg' ? 'w-7 h-7' : 'w-6 h-6';
  const showImage = Boolean(app.iconUrl && !imgFailed);
  const iconSrc = app.id === 'trash' && trashFull ? '/icons/trash_full.png' : app.iconUrl;

  // Built-in icons already carry their own shape, so they are drawn without the tile frame.
  if (showImage && !app.isDynamic) {
    return (
      <div
        data-trash-state={app.id === 'trash' ? (trashFull ? 'full' : 'empty') : undefined}
        className={`${sizeClass} relative flex items-center justify-center`}
      >
        <img src={iconSrc} alt="" onError={() => setImgFailed(true)} className="h-full w-full scale-110 object-contain" />
      </div>
    );
  }

  return (
    <div
      data-trash-state={app.id === 'trash' ? (trashFull ? 'full' : 'empty') : undefined}
      className={`${sizeClass} relative flex items-center justify-center overflow-hidden border transition-colors ${
        active
          ? 'bg-neutral-900 text-white border-neutral-700 dark:bg-white dark:text-neutral-950 dark:border-neutral-300 shadow-md'
          : 'bg-neutral-100/95 text-neutral-900 border-neutral-300/80 dark:bg-neutral-900/95 dark:text-neutral-100 dark:border-neutral-700/80 shadow-sm'
      }`}
    >
      {showImage ? (
        <img
          src={app.iconUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover p-1.5 rounded-[inherit]"
        />
      ) : (
        <Icon className={iconClass} strokeWidth={1.75} />
      )}
    </div>
  );
};
