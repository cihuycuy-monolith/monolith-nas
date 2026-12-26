import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { MonolithPaths } from './config.ts';

export type UserRole = 'master_admin' | 'standard';

export const DEFAULT_DOCK_APP_IDS: string[] = [
  'finder',
  'photos',
  'videos',
  'music',
  'backup',
  'activity',
  'app_center',
  'settings',
  'trash',
];

export interface UserPreferences {
  theme: 'light' | 'dark' | 'system';
  wallpaper: string;
  wallpaperFit: 'cover' | 'contain' | 'center';
  dockPosition: 'bottom' | 'left' | 'right';
  dockAutoHide: boolean;
  reducedMotion: boolean;
  interfaceMode: 'auto' | 'desktop' | 'tablet' | 'mobile';
  dockAppIds: string[];
}

export interface UserRecord {
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  disabled: number;
  password_hash: string;
  quota_bytes: number;
  avatar_filename: string;
  home_scope: 'personal' | 'disk';
  home_disk_id: string;
  home_parent_path: string;
  home_folder_name: string;
  preferences_json: string;
  created_at: string;
  updated_at: string;
}

export interface SafeUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  quotaBytes: number;
  avatarUrl: string | null;
  homeScope: 'personal' | 'disk';
  homeDiskId: string;
  homeParentPath: string;
  homeFolderName: string;
  preferences: UserPreferences;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: 'dark',
  wallpaper: 'obsidian',
  wallpaperFit: 'cover',
  dockPosition: 'bottom',
  dockAutoHide: false,
  reducedMotion: false,
  interfaceMode: 'auto',
  dockAppIds: [...DEFAULT_DOCK_APP_IDS],
};

function sanitizeDockAppIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_DOCK_APP_IDS];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean.length > 96 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

export function parseUserPreferences(jsonStr: string | null | undefined): UserPreferences {
  if (!jsonStr) return { ...DEFAULT_USER_PREFERENCES, dockAppIds: [...DEFAULT_DOCK_APP_IDS] };
  try {
    const parsed = JSON.parse(jsonStr);
    return {
      theme: parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system' ? parsed.theme : 'dark',
      wallpaper: typeof parsed.wallpaper === 'string' && parsed.wallpaper ? parsed.wallpaper : 'obsidian',
      wallpaperFit: parsed.wallpaperFit === 'contain' || parsed.wallpaperFit === 'center' ? parsed.wallpaperFit : 'cover',
      dockPosition: parsed.dockPosition === 'left' || parsed.dockPosition === 'right' ? parsed.dockPosition : 'bottom',
      dockAutoHide: Boolean(parsed.dockAutoHide),
      reducedMotion: Boolean(parsed.reducedMotion),
      interfaceMode:
        parsed.interfaceMode === 'desktop' || parsed.interfaceMode === 'tablet' || parsed.interfaceMode === 'mobile'
          ? parsed.interfaceMode
          : 'auto',
      dockAppIds: sanitizeDockAppIds(parsed.dockAppIds),
    };
  } catch {
    return { ...DEFAULT_USER_PREFERENCES, dockAppIds: [...DEFAULT_DOCK_APP_IDS] };
  }
}

export function buildUserAvatarUrl(userId: string, avatarFilename?: string | null): string | null {
  if (!avatarFilename) return null;
  return `/api/users/avatar/${encodeURIComponent(userId)}?v=${encodeURIComponent(avatarFilename)}`;
}

export interface StorageAutoMountRecord {
  uuid: string;
  partName: string;
  mountFolder: string;
  mountPoint: string;
  fsType: string;
  accessMode: 'rw' | 'ro';
  label: string;
  updatedAt: string;
}

export type BackupScheduleType = 'manual' | 'daily' | 'weekly';
export type BackupTaskStatus = 'idle' | 'running' | 'completed' | 'failed';

export interface BackupTaskRecord {
  id: string;
  name: string;
  sourcePath: string;
  destPath: string;
  schedule: BackupScheduleType;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: BackupTaskStatus;
  lastMessage: string;
  lastBytesTransferred: number;
  lastDurationMs: number;
  createdAt: string;
  updatedAt: string;
}

export type InstalledAppType = 'docker' | 'webapp';
export type InstalledAppStatus = 'running' | 'stopped' | 'installing' | 'error';

export interface InstalledAppRecord {
  id: string;
  appType: InstalledAppType;
  slug: string;
  name: string;
  description: string;
  iconUrl: string;
  category: string;
  targetUrl: string;
  webPort: number | null;
  webPath: string;
  composeYaml: string;
  composeDir: string;
  status: InstalledAppStatus;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppCatalogSourceRecord {
  id: string;
  name: string;
  sourceType: 'url' | 'zip';
  sourceUrl: string;
  cachePath: string;
  appsCount: number;
  lastSyncedAt: string | null;
  createdAt: string;
}

export function toSafeUser(row: UserRecord): SafeUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    disabled: Boolean(row.disabled),
    quotaBytes: row.quota_bytes,
    avatarUrl: buildUserAvatarUrl(row.id, row.avatar_filename),
    homeScope: row.home_scope === 'disk' ? 'disk' : 'personal',
    homeDiskId: row.home_disk_id || '',
    homeParentPath: row.home_parent_path || '',
    homeFolderName: row.home_folder_name || '',
    preferences: parseUserPreferences(row.preferences_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class MonolithDB {
  public db: DatabaseSync;
  private paths: MonolithPaths;

  constructor(paths: MonolithPaths) {
    this.paths = paths;
    this.db = new DatabaseSync(paths.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    this.seedDefaults();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('master_admin', 'standard')),
        disabled INTEGER NOT NULL DEFAULT 0,
        password_hash TEXT NOT NULL,
        quota_bytes INTEGER NOT NULL DEFAULT 0,
        avatar_filename TEXT NOT NULL DEFAULT '',
        home_scope TEXT NOT NULL DEFAULT 'personal',
        home_disk_id TEXT NOT NULL DEFAULT '',
        home_parent_path TEXT NOT NULL DEFAULT '',
        home_folder_name TEXT NOT NULL DEFAULT '',
        preferences_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        csrf_token TEXT NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS trash_items (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        original_scope TEXT NOT NULL CHECK(original_scope IN ('personal', 'disk')),
        original_share TEXT,
        original_rel_path TEXT NOT NULL,
        filename TEXT NOT NULL,
        is_dir INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        trash_rel_name TEXT NOT NULL,
        deleted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        username TEXT,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        details TEXT DEFAULT '',
        ip_address TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hardware_metrics_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recorded_at TEXT NOT NULL,
        epoch_ms INTEGER NOT NULL,
        cpu_percent REAL NOT NULL,
        ram_percent REAL NOT NULL,
        ram_used_bytes INTEGER NOT NULL,
        ram_total_bytes INTEGER NOT NULL,
        net_rx_bps INTEGER NOT NULL,
        net_tx_bps INTEGER NOT NULL,
        net_connected INTEGER NOT NULL,
        power_watts REAL NOT NULL,
        battery_present INTEGER NOT NULL DEFAULT 0,
        battery_percent REAL,
        battery_status TEXT DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_hw_metrics_epoch ON hardware_metrics_history(epoch_ms);

      CREATE TABLE IF NOT EXISTS system_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL CHECK(event_type IN ('network_down', 'power_loss', 'battery_depleted', 'system_boot')),
        severity TEXT NOT NULL DEFAULT 'warning',
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_sec INTEGER,
        title TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_sys_events_started ON system_events(started_at DESC);

      CREATE TABLE IF NOT EXISTS storage_automounts (
        uuid TEXT PRIMARY KEY,
        part_name TEXT NOT NULL DEFAULT '',
        mount_folder TEXT NOT NULL,
        mount_point TEXT NOT NULL,
        fs_type TEXT NOT NULL,
        access_mode TEXT NOT NULL DEFAULT 'rw' CHECK(access_mode IN ('rw', 'ro')),
        label TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backup_tasks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_path TEXT NOT NULL,
        dest_path TEXT NOT NULL,
        schedule TEXT NOT NULL DEFAULT 'manual' CHECK(schedule IN ('manual', 'daily', 'weekly')),
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'idle' CHECK(last_status IN ('idle', 'running', 'completed', 'failed')),
        last_message TEXT NOT NULL DEFAULT '',
        last_bytes_transferred INTEGER NOT NULL DEFAULT 0,
        last_duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS installed_apps (
        id TEXT PRIMARY KEY,
        app_type TEXT NOT NULL CHECK(app_type IN ('docker', 'webapp')),
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon_url TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'Utilities',
        target_url TEXT NOT NULL DEFAULT '',
        web_port INTEGER,
        web_path TEXT NOT NULL DEFAULT '/',
        compose_yaml TEXT NOT NULL DEFAULT '',
        compose_dir TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running', 'stopped', 'installing', 'error')),
        created_by_user_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_installed_apps_type_slug ON installed_apps(app_type, slug);

      CREATE TABLE IF NOT EXISTS app_catalog_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_type TEXT NOT NULL CHECK(source_type IN ('url', 'zip')),
        source_url TEXT NOT NULL DEFAULT '',
        cache_path TEXT NOT NULL DEFAULT '',
        apps_count INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT,
        created_at TEXT NOT NULL
      );
    `);

    const userColumns = this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
    const existingColNames = new Set(userColumns.map((c) => c.name));
    if (!existingColNames.has('avatar_filename')) {
      this.db.exec("ALTER TABLE users ADD COLUMN avatar_filename TEXT NOT NULL DEFAULT ''");
    }
    if (!existingColNames.has('home_scope')) {
      this.db.exec("ALTER TABLE users ADD COLUMN home_scope TEXT NOT NULL DEFAULT 'personal'");
    }
    if (!existingColNames.has('home_disk_id')) {
      this.db.exec("ALTER TABLE users ADD COLUMN home_disk_id TEXT NOT NULL DEFAULT ''");
    }
    if (!existingColNames.has('home_parent_path')) {
      this.db.exec("ALTER TABLE users ADD COLUMN home_parent_path TEXT NOT NULL DEFAULT ''");
    }
    if (!existingColNames.has('home_folder_name')) {
      this.db.exec("ALTER TABLE users ADD COLUMN home_folder_name TEXT NOT NULL DEFAULT ''");
    }

    const trashSchemaRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trash_items'")
      .get() as { sql?: string } | undefined;
    if (trashSchemaRow?.sql && !trashSchemaRow.sql.includes("'disk'")) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE trash_items_migrated (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          original_scope TEXT NOT NULL CHECK(original_scope IN ('personal', 'shared', 'disk')),
          original_share TEXT,
          original_rel_path TEXT NOT NULL,
          filename TEXT NOT NULL,
          is_dir INTEGER NOT NULL,
          size_bytes INTEGER NOT NULL,
          mime_type TEXT NOT NULL,
          trash_rel_name TEXT NOT NULL,
          deleted_at TEXT NOT NULL
        );
        INSERT INTO trash_items_migrated
          (id, user_id, original_scope, original_share, original_rel_path, filename, is_dir, size_bytes, mime_type, trash_rel_name, deleted_at)
        SELECT id, user_id, original_scope, original_share, original_rel_path, filename, is_dir, size_bytes, mime_type, trash_rel_name, deleted_at
        FROM trash_items;
        DROP TABLE trash_items;
        ALTER TABLE trash_items_migrated RENAME TO trash_items;
        COMMIT;
      `);
    }
  }

  private seedDefaults(): void {
    const defaults: Record<string, string> = {
      systemName: 'MONOLITH',
      language: 'en-US',
      maxUploadMb: '2048',
      defaultQuotaGb: '0',
      httpPort: process.env.PORT || '80',
      httpsEnabled: 'false',
      networkMode: 'dhcp',
      networkInterface: '',
      staticIpv4: '',
      staticSubnet: '',
      staticGateway: '',
      staticDns: '',
      systemFirstLiveAt: new Date().toISOString(),
      runtimeCleanShutdown: '1',
      runtimeLastHeartbeatAt: '',
      runtimeLastBatteryPresent: '0',
      runtimeLastBatteryPercent: '',
      runtimeLastBatteryStatus: '',
      runtimeLastNetConnected: '1',
    };
    const insertSetting = this.db.prepare('INSERT OR IGNORE INTO system_settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(defaults)) {
      insertSetting.run(key, value);
    }
  }

  public isSetupRequired(): boolean {
    const row = this.db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'master_admin'").get() as { count: number };
    return row.count === 0;
  }

  public getSetting(key: string, fallback = ''): string {
    const row = this.db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : fallback;
  }

  public getAllSettings(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM system_settings').all() as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  public setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  public logActivity(params: {
    userId?: string | null;
    username?: string | null;
    action: string;
    target: string;
    details?: string;
    ipAddress?: string;
  }): void {
    this.db
      .prepare(
        'INSERT INTO activity_logs (user_id, username, action, target, details, ip_address, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        params.userId ?? null,
        params.username ?? 'system',
        params.action,
        params.target,
        params.details ?? '',
        params.ipAddress ?? '',
        new Date().toISOString()
      );
  }

  public pruneExpiredSessions(): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
  }

  public listStorageAutoMounts(): StorageAutoMountRecord[] {
    const rows = this.db
      .prepare(
        'SELECT uuid, part_name, mount_folder, mount_point, fs_type, access_mode, label, updated_at FROM storage_automounts ORDER BY updated_at ASC'
      )
      .all() as Array<{
      uuid: string;
      part_name: string;
      mount_folder: string;
      mount_point: string;
      fs_type: string;
      access_mode: 'rw' | 'ro';
      label: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      uuid: r.uuid,
      partName: r.part_name,
      mountFolder: r.mount_folder,
      mountPoint: r.mount_point,
      fsType: r.fs_type,
      accessMode: r.access_mode === 'ro' ? 'ro' : 'rw',
      label: r.label,
      updatedAt: r.updated_at,
    }));
  }

  public upsertStorageAutoMount(entry: Omit<StorageAutoMountRecord, 'updatedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO storage_automounts (uuid, part_name, mount_folder, mount_point, fs_type, access_mode, label, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(uuid) DO UPDATE SET
           part_name = excluded.part_name,
           mount_folder = excluded.mount_folder,
           mount_point = excluded.mount_point,
           fs_type = excluded.fs_type,
           access_mode = excluded.access_mode,
           label = excluded.label,
           updated_at = excluded.updated_at`
      )
      .run(
        entry.uuid,
        entry.partName,
        entry.mountFolder,
        entry.mountPoint,
        entry.fsType,
        entry.accessMode === 'ro' ? 'ro' : 'rw',
        entry.label || '',
        new Date().toISOString()
      );
  }

  public removeStorageAutoMount(uuid: string): void {
    this.db.prepare('DELETE FROM storage_automounts WHERE LOWER(uuid) = LOWER(?)').run(uuid);
  }

  private mapBackupTaskRow(row: {
    id: string;
    name: string;
    source_path: string;
    dest_path: string;
    schedule: string;
    enabled: number;
    last_run_at: string | null;
    last_status: string;
    last_message: string;
    last_bytes_transferred: number;
    last_duration_ms: number;
    created_at: string;
    updated_at: string;
  }): BackupTaskRecord {
    const schedule: BackupScheduleType =
      row.schedule === 'daily' || row.schedule === 'weekly' ? row.schedule : 'manual';
    const lastStatus: BackupTaskStatus =
      row.last_status === 'running' || row.last_status === 'completed' || row.last_status === 'failed'
        ? row.last_status
        : 'idle';
    return {
      id: row.id,
      name: row.name,
      sourcePath: row.source_path,
      destPath: row.dest_path,
      schedule,
      enabled: Boolean(row.enabled),
      lastRunAt: row.last_run_at,
      lastStatus,
      lastMessage: row.last_message || '',
      lastBytesTransferred: Number(row.last_bytes_transferred) || 0,
      lastDurationMs: Number(row.last_duration_ms) || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public listBackupTasks(): BackupTaskRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM backup_tasks ORDER BY created_at DESC')
      .all() as Array<{
      id: string;
      name: string;
      source_path: string;
      dest_path: string;
      schedule: string;
      enabled: number;
      last_run_at: string | null;
      last_status: string;
      last_message: string;
      last_bytes_transferred: number;
      last_duration_ms: number;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => this.mapBackupTaskRow(r));
  }

  public getBackupTaskById(id: string): BackupTaskRecord | null {
    const row = this.db.prepare('SELECT * FROM backup_tasks WHERE id = ?').get(id) as
      | {
          id: string;
          name: string;
          source_path: string;
          dest_path: string;
          schedule: string;
          enabled: number;
          last_run_at: string | null;
          last_status: string;
          last_message: string;
          last_bytes_transferred: number;
          last_duration_ms: number;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    return row ? this.mapBackupTaskRow(row) : null;
  }

  public createBackupTask(input: {
    id: string;
    name: string;
    sourcePath: string;
    destPath: string;
    schedule: BackupScheduleType;
    enabled?: boolean;
  }): BackupTaskRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO backup_tasks (id, name, source_path, dest_path, schedule, enabled, last_status, last_message, last_bytes_transferred, last_duration_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', '', 0, 0, ?, ?)`
      )
      .run(
        input.id,
        input.name,
        input.sourcePath,
        input.destPath,
        input.schedule,
        input.enabled === false ? 0 : 1,
        now,
        now
      );
    return this.getBackupTaskById(input.id)!;
  }

  public updateBackupTask(
    id: string,
    patch: {
      name?: string;
      sourcePath?: string;
      destPath?: string;
      schedule?: BackupScheduleType;
      enabled?: boolean;
    }
  ): BackupTaskRecord | null {
    const existing = this.getBackupTaskById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE backup_tasks
         SET name = ?, source_path = ?, dest_path = ?, schedule = ?, enabled = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.sourcePath ?? existing.sourcePath,
        patch.destPath ?? existing.destPath,
        patch.schedule ?? existing.schedule,
        patch.enabled === undefined ? (existing.enabled ? 1 : 0) : patch.enabled ? 1 : 0,
        now,
        id
      );
    return this.getBackupTaskById(id);
  }

  public updateBackupTaskRunState(
    id: string,
    patch: {
      lastRunAt?: string | null;
      lastStatus: BackupTaskStatus;
      lastMessage?: string;
      lastBytesTransferred?: number;
      lastDurationMs?: number;
    }
  ): BackupTaskRecord | null {
    const existing = this.getBackupTaskById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE backup_tasks
         SET last_run_at = ?, last_status = ?, last_message = ?, last_bytes_transferred = ?, last_duration_ms = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.lastRunAt === undefined ? existing.lastRunAt : patch.lastRunAt,
        patch.lastStatus,
        patch.lastMessage ?? existing.lastMessage,
        patch.lastBytesTransferred ?? existing.lastBytesTransferred,
        patch.lastDurationMs ?? existing.lastDurationMs,
        now,
        id
      );
    return this.getBackupTaskById(id);
  }

  public deleteBackupTask(id: string): boolean {
    const res = this.db.prepare('DELETE FROM backup_tasks WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  public resetInterruptedBackupTasks(): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE backup_tasks
         SET last_status = 'failed', last_message = 'Backup interrupted by system restart.', updated_at = ?
         WHERE last_status = 'running'`
      )
      .run(now);
  }

  private mapInstalledAppRow(row: {
    id: string;
    app_type: string;
    slug: string;
    name: string;
    description: string;
    icon_url: string;
    category: string;
    target_url: string;
    web_port: number | null;
    web_path: string;
    compose_yaml: string;
    compose_dir: string;
    status: string;
    created_by_user_id: string;
    created_at: string;
    updated_at: string;
  }): InstalledAppRecord {
    const appType: InstalledAppType = row.app_type === 'docker' ? 'docker' : 'webapp';
    const status: InstalledAppStatus =
      row.status === 'stopped' || row.status === 'installing' || row.status === 'error'
        ? row.status
        : 'running';
    return {
      id: row.id,
      appType,
      slug: row.slug,
      name: row.name,
      description: row.description || '',
      iconUrl: row.icon_url || '',
      category: row.category || 'Utilities',
      targetUrl: row.target_url || '',
      webPort: row.web_port !== null && row.web_port !== undefined ? Number(row.web_port) : null,
      webPath: row.web_path || '/',
      composeYaml: row.compose_yaml || '',
      composeDir: row.compose_dir || '',
      status,
      createdByUserId: row.created_by_user_id || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public listInstalledApps(): InstalledAppRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM installed_apps ORDER BY created_at ASC')
      .all() as Array<{
      id: string;
      app_type: string;
      slug: string;
      name: string;
      description: string;
      icon_url: string;
      category: string;
      target_url: string;
      web_port: number | null;
      web_path: string;
      compose_yaml: string;
      compose_dir: string;
      status: string;
      created_by_user_id: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => this.mapInstalledAppRow(r));
  }

  public getInstalledApp(id: string): InstalledAppRecord | null {
    const row = this.db.prepare('SELECT * FROM installed_apps WHERE id = ?').get(id) as
      | {
          id: string;
          app_type: string;
          slug: string;
          name: string;
          description: string;
          icon_url: string;
          category: string;
          target_url: string;
          web_port: number | null;
          web_path: string;
          compose_yaml: string;
          compose_dir: string;
          status: string;
          created_by_user_id: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    return row ? this.mapInstalledAppRow(row) : null;
  }

  public getInstalledAppBySlug(appType: InstalledAppType, slug: string): InstalledAppRecord | null {
    const row = this.db
      .prepare('SELECT * FROM installed_apps WHERE app_type = ? AND slug = ?')
      .get(appType, slug) as
      | {
          id: string;
          app_type: string;
          slug: string;
          name: string;
          description: string;
          icon_url: string;
          category: string;
          target_url: string;
          web_port: number | null;
          web_path: string;
          compose_yaml: string;
          compose_dir: string;
          status: string;
          created_by_user_id: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    return row ? this.mapInstalledAppRow(row) : null;
  }

  public upsertInstalledApp(
    record: Omit<InstalledAppRecord, 'createdAt' | 'updatedAt'> & { createdAt?: string; updatedAt?: string }
  ): InstalledAppRecord {
    const now = new Date().toISOString();
    const createdAt = record.createdAt || now;
    const updatedAt = record.updatedAt || now;
    this.db
      .prepare(
        `INSERT INTO installed_apps (
           id, app_type, slug, name, description, icon_url, category,
           target_url, web_port, web_path, compose_yaml, compose_dir,
           status, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           icon_url = excluded.icon_url,
           category = excluded.category,
           target_url = excluded.target_url,
           web_port = excluded.web_port,
           web_path = excluded.web_path,
           compose_yaml = excluded.compose_yaml,
           compose_dir = excluded.compose_dir,
           status = excluded.status,
           updated_at = excluded.updated_at`
      )
      .run(
        record.id,
        record.appType,
        record.slug,
        record.name,
        record.description,
        record.iconUrl,
        record.category,
        record.targetUrl,
        record.webPort,
        record.webPath || '/',
        record.composeYaml,
        record.composeDir,
        record.status,
        record.createdByUserId,
        createdAt,
        updatedAt
      );
    return this.getInstalledApp(record.id)!;
  }

  public updateInstalledAppStatus(id: string, status: InstalledAppStatus): InstalledAppRecord | null {
    const existing = this.getInstalledApp(id);
    if (!existing) return null;
    this.db
      .prepare('UPDATE installed_apps SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, new Date().toISOString(), id);
    return this.getInstalledApp(id);
  }

  public deleteInstalledApp(id: string): boolean {
    const res = this.db.prepare('DELETE FROM installed_apps WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }

  public removeAppFromAllUsersDock(fullAppId: string): void {
    const users = this.db
      .prepare('SELECT id, preferences_json FROM users')
      .all() as Array<{ id: string; preferences_json: string }>;
    const now = new Date().toISOString();
    for (const u of users) {
      const prefs = parseUserPreferences(u.preferences_json);
      if (prefs.dockAppIds.includes(fullAppId)) {
        prefs.dockAppIds = prefs.dockAppIds.filter((id) => id !== fullAppId);
        this.db
          .prepare('UPDATE users SET preferences_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(prefs), now, u.id);
      }
    }
  }

  public listCatalogSources(): AppCatalogSourceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM app_catalog_sources ORDER BY created_at ASC')
      .all() as Array<{
      id: string;
      name: string;
      source_type: 'url' | 'zip';
      source_url: string;
      cache_path: string;
      apps_count: number;
      last_synced_at: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      sourceType: r.source_type === 'zip' ? 'zip' : 'url',
      sourceUrl: r.source_url || '',
      cachePath: r.cache_path || '',
      appsCount: Number(r.apps_count) || 0,
      lastSyncedAt: r.last_synced_at,
      createdAt: r.created_at,
    }));
  }

  public upsertCatalogSource(
    src: Omit<AppCatalogSourceRecord, 'createdAt'> & { createdAt?: string }
  ): AppCatalogSourceRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_catalog_sources (id, name, source_type, source_url, cache_path, apps_count, last_synced_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           source_type = excluded.source_type,
           source_url = excluded.source_url,
           cache_path = excluded.cache_path,
           apps_count = excluded.apps_count,
           last_synced_at = excluded.last_synced_at`
      )
      .run(
        src.id,
        src.name,
        src.sourceType,
        src.sourceUrl,
        src.cachePath,
        src.appsCount,
        src.lastSyncedAt,
        src.createdAt || now
      );
    return this.listCatalogSources().find((c) => c.id === src.id)!;
  }

  public deleteCatalogSource(id: string): boolean {
    const res = this.db.prepare('DELETE FROM app_catalog_sources WHERE id = ?').run(id);
    return Number(res.changes || 0) > 0;
  }
}
