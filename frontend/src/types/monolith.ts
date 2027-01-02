export type UserRole = 'master_admin' | 'standard';
export type DeviceEnvironment = 'desktop' | 'tablet' | 'mobile';
export type FileScope = 'personal' | 'disk';
export type SystemLanguageCode =
  | 'en-US'
  | 'id'
  | 'fr'
  | 'de'
  | 'ja'
  | 'zh'
  | 'ko'
  | 'hi'
  | 'ar'
  | 'ms'
  | 'es'
  | 'pt';

export type BuiltinAppId =
  | 'finder'
  | 'photos'
  | 'videos'
  | 'music'
  | 'backup'
  | 'activity'
  | 'app_center'
  | 'trash'
  | 'settings';

export type DynamicAppId = `docker:${string}` | `webapp:${string}`;
export type AppId = BuiltinAppId | DynamicAppId;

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
  dockAppIds?: string[];
}

export interface SafeUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  quotaBytes: number;
  usedBytes?: number;
  avatarUrl?: string | null;
  homeScope?: FileScope;
  homeDiskId?: string;
  homeParentPath?: string;
  homeFolderName?: string;
  storageLocationLabel?: string;
  preferences: UserPreferences;
  createdAt: string;
  updatedAt: string;
}

export interface StorageTargetInfo {
  key: string;
  scope: FileScope;
  diskId: string;
  label: string;
  fsType: string;
  mountPoint: string;
  totalBytes: number;
  freeBytes: number;
}

export type MediaCategory = 'folder' | 'image' | 'video' | 'audio' | 'document' | 'archive' | 'other';

export interface FileEntry {
  sizePending?: boolean;
  name: string;
  relPath: string;
  scope: FileScope;
  diskId?: string;
  parentRelPath?: string;
  isDir: boolean;
  isPermanent?: boolean;
  sizeBytes: number;
  mimeType: string;
  category: MediaCategory;
  modifiedAt: string;
  createdAt: string;
  takenAt?: string;
  ownerUserId?: string;
  ownerDisplayName?: string;
  extension: string;
  diskLabel?: string;
}

export interface DiskPartitionInfo {
  id: string;
  label: string;
  device: string;
  mountPoint: string;
  fsType: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  readOnly: boolean;
  removable: boolean;
  transport: string;
  model: string;
}

export interface TrashItem {
  id: string;
  user_id: string;
  original_scope: FileScope;
  original_share: string | null;
  original_rel_path: string;
  filename: string;
  is_dir: number;
  size_bytes: number;
  mime_type: string;
  trash_rel_name: string;
  deleted_at: string;
  owner_username?: string | null;
  owner_display_name?: string | null;
  owner_role?: UserRole | null;
}

export interface ActivityLog {
  id: number;
  user_id: string | null;
  username: string;
  displayName?: string;
  role?: UserRole | null;
  avatarUrl?: string | null;
  isOnline?: boolean;
  category?: 'auth' | 'file' | 'user' | 'system';
  action: string;
  target: string;
  details: string;
  ip_address: string;
  created_at: string;
}

export interface ActivityAccountRow {
  userId: string;
  username: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  avatarUrl?: string | null;
  isOnline: boolean;
  activeSessionCount: number;
  ipAddress: string;
  lastSeenAt: string | null;
  lastLoginAt: string | null;
}

export interface ActiveSession {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl?: string | null;
  ipAddress: string;
  lastSeenAt: string;
}

export interface HardwareTelemetrySnapshot {
  timestamp: string;
  epochMs: number;
  uptimeSeconds: number;
  cpu: {
    usagePercent: number;
    cores: number;
    model: string;
    loadAvg: [number, number, number];
    tempC: number | null;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usagePercent: number;
  };
  network: {
    connected: boolean;
    interfaceName: string;
    ipv4: string;
    rxBytesPerSec: number;
    txBytesPerSec: number;
    totalRxBytes: number;
    totalTxBytes: number;
  };
  battery: {
    present: boolean;
    name: string | null;
    percent: number | null;
    status: string;
    powerWatts: number | null;
    health: string | null;
  };
  power: {
    watts: number;
    source: 'rapl' | 'hwmon' | 'battery_sensor' | 'estimated';
    voltageVolts: number | null;
  };
}

export type AnalyticsRange = '1h' | '24h' | '7d' | '30d' | 'all';

export interface SystemAnalyticsData {
  range: AnalyticsRange;
  summary: {
    monitoringSince: string;
    totalSamples: number;
    avgCpuPercent: number;
    peakCpuPercent: number;
    avgRamPercent: number;
    peakRamPercent: number;
    avgPowerWatts: number;
    peakPowerWatts: number;
    totalEstimatedKwh: number;
    avgNetRxBps: number;
    avgNetTxBps: number;
    hasBatteryHistory: boolean;
    latestBatteryPercent: number | null;
    networkIncidentsCount: number;
    openNetworkIssue: boolean;
    powerOutageCount: number;
    batteryOutageCount: number;
    lastBootAt: string;
  };
  series: Array<{
    timestamp: string;
    epochMs: number;
    cpuPercent: number;
    ramPercent: number;
    ramUsedBytes: number;
    ramTotalBytes: number;
    netRxBps: number;
    netTxBps: number;
    netConnected: boolean;
    powerWatts: number;
    batteryPresent: boolean;
    batteryPercent: number | null;
  }>;
  events: Array<{
    id: number;
    eventType: 'network_down' | 'power_loss' | 'battery_depleted' | 'system_boot';
    severity: string;
    status: 'open' | 'resolved';
    startedAt: string;
    endedAt: string | null;
    durationSec: number | null;
    title: string;
    details: string;
    metadata: Record<string, unknown>;
  }>;
}

export interface StorageOverview {
  storageRoot: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usagePercent: number;
  breakdown: {
    usersBytes: number;
    trashBytes: number;
  };
  currentUser: {
    usedBytes: number;
    quotaBytes: number;
  };
  users: Array<{
    id?: string;
    username: string;
    displayName: string;
    avatarUrl?: string | null;
    usedBytes: number;
    quotaBytes: number;
  }>;
  drives?: DrivesOverviewPayload;
}

export interface DriveOverviewItem {
  kind: 'partition' | 'disk';
  id: string;
  diskName: string;
  diskPath: string;
  partName?: string;
  partPath?: string;
  label: string;
  model: string;
  fsType: string;
  sizeBytes: number;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  mounted: boolean;
  mountPoint: string;
  diskId: string | null;
  isFormatted: boolean;
  isSystemDisk: boolean;
  isSystemPartition: boolean;
  deviceTypeLabel: string;
  readOnly: boolean;
}

export interface DrivesOverviewPayload {
  formattedTotalBytes: number;
  formattedUsedBytes: number;
  formattedFreeBytes: number;
  usagePercent: number;
  items: DriveOverviewItem[];
}

export interface SystemInfo {
  version: string;
  systemName: string;
  osRelease: string;
  hostname: string;
  architecture: string;
  nodeVersion: string;
  uptimeSeconds: number;
  processUptimeSeconds: number;
  cpuModel: string;
  cpuCores: number;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  lanIps: string[];
  httpPort: number;
  httpsEnabled: boolean;
  httpsPort?: number;
  databaseStatus: string;
  backendStatus: string;
  storageRoot: string;
  installedOnHost?: boolean;
  powerHelperReady?: boolean;
  powerHelperIssue?: string | null;
  updateFormats?: Array<{
    id: 'legacy_sh' | 'monas';
    extension: '.sh' | '.monas';
    label: string;
    active: boolean;
    plannedVersion: string | null;
    executionModel: 'bash_self_extracting' | 'monolith_structured_package';
  }>;
}

export interface SystemUpdateStatus {
  status: 'idle' | 'running' | 'completed' | 'failed';
  phase: string;
  progress: number;
  targetVersion?: string;
  message: string;
  rebooting?: boolean;
  error?: string | null;
  updatedAt: string;
}

export interface SystemMaintenanceStatus {
  action: 'reset' | 'uninstall' | null;
  status: 'idle' | 'running' | 'completed' | 'failed';
  progress: number;
  message: string;
  logs: string[];
  rebooting: boolean;
  error: string | null;
  updatedAt: string;
}

export interface NetworkConfig {
  mode: 'dhcp' | 'static';
  interfaceName: string;
  ipv4: string;
  subnet: string;
  gateway: string;
  dns: string;
  port: number;
  httpsEnabled?: boolean;
  httpsPort?: number;
  dhcpFallback?: {
    triggeredAt: string;
    reason: string;
  } | null;
}

export type SettingsSectionId = 'general' | 'appearance' | 'apps' | 'users' | 'storage' | 'network' | 'update' | 'system' | 'about';

export interface StorageFormatTarget {
  kind: 'partition' | 'disk';
  diskName: string;
  diskPath: string;
  partName?: string;
  partPath?: string;
  label?: string;
  requestNonce?: number;
}

export interface WindowState {
  id: string;
  appId: AppId;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  maximized: boolean;
  zIndex: number;
  launchContext?: {
    scope?: FileScope;
    diskId?: string;
    view?: 'files' | 'trash';
    path?: string;
    highlightRelPath?: string;
    settingsSection?: SettingsSectionId;
    formatTarget?: StorageFormatTarget;
    mediaMode?: 'gallery' | 'viewer';
    mediaEntry?: FileEntry;
    mediaPlaylist?: FileEntry[];
    requestNonce?: number;
  };
}

export interface UploadFailureItem {
  path: string;
  name: string;
  reason: string;
}

export interface UploadJob {
  id: string;
  direction?: 'upload' | 'download';
  title: string;
  destinationLabel: string;
  scope: FileScope;
  diskId?: string;
  targetRelPath: string;
  status: 'uploading' | 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  totalBytes: number;
  uploadedBytes: number;
  currentFileName: string;
  speedBytesPerSec: number;
  failures: UploadFailureItem[];
  startedAt: number;
  finishedAt?: number;
}

export interface DownloadActivityPayload {
  name: string;
  scope: FileScope;
  diskId?: string;
  diskLabel?: string;
  relPath: string;
  sizeBytes?: number;
}

export interface NetworkTelemetry {
  connected: boolean;
  interfaceName: string;
  ipv4: string;
  interfaces: Array<{ name: string; ipv4: string; mac: string }>;
  rxBytesPerSec: number;
  txBytesPerSec: number;
  totalRxBytes: number;
  totalTxBytes: number;
  timestamp: number;
}

export interface UploadEnqueueItem {
  file: File;
  relativePath: string;
}

export interface UploadEnqueuePayload {
  /** Berkas bernama sama ditimpa; yang lama masuk Trash. */
  conflict?: 'replace';
  scope: FileScope;
  diskId?: string;
  diskLabel?: string;
  targetRelPath: string;
  items: UploadEnqueueItem[];
  dirs: string[];
  preFailures?: UploadFailureItem[];
  label?: string;
}

export type SupportedFilesystemId = 'ext4' | 'btrfs' | 'xfs' | 'vfat' | 'exfat' | 'ntfs';
export type DiskHardwareType = 'hdd' | 'ssd' | 'nvme' | 'usb_flash' | 'usb_hdd' | 'usb_ssd' | 'virtual' | 'unknown';
export type AccessMode = 'rw' | 'ro';

export interface FilesystemCapability {
  id: SupportedFilesystemId;
  label: string;
  mkfsTool: string;
  labelTool: string;
  supported: boolean;
  canRenameLabel: boolean;
  supportsUnixPermissions: boolean;
  maxLabelLength: number;
  packageHint: string;
}

export interface PartitionInfo {
  name: string;
  kname: string;
  path: string;
  parentDiskPath: string;
  partNumber: number | null;
  sizeBytes: number;
  fsType: string;
  rawFsType: string;
  fsVersion: string;
  label: string;
  uuid: string;
  partUuid: string;
  mounted: boolean;
  mountPoint: string;
  mountPoints: string[];
  diskId: string | null;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  readOnly: boolean;
  accessMode: AccessMode;
  autoMount: boolean;
  autoMountPoint: string | null;
  isSystemPartition: boolean;
  systemReasons: string[];
  isFormatted: boolean;
  canMount: boolean;
  canUnmount: boolean;
  canFormat: boolean;
  canDelete: boolean;
  canEditPermissions: boolean;
  canConfigureAutoMount: boolean;
}

export interface StorageDiskInfo {
  name: string;
  kname: string;
  path: string;
  model: string;
  vendor: string;
  serial: string;
  transport: string;
  deviceType: DiskHardwareType;
  deviceTypeLabel: string;
  removable: boolean;
  hotplug: boolean;
  rotational: boolean;
  sizeBytes: number;
  partitionTable: string;
  isSystemDisk: boolean;
  systemReasons: string[];
  hasMountedPartitions: boolean;
  isUnpartitioned: boolean;
  partitions: PartitionInfo[];
  canCreatePartitionTable: boolean;
  canCreatePartition: boolean;
  canEject: boolean;
}

export interface StorageCapabilities {
  helperInstalled: boolean;
  sudoConfigured: boolean;
  privilegedActionsReady: boolean;
  tools: {
    lsblk: boolean;
    parted: boolean;
    blkid: boolean;
    findmnt: boolean;
    udevadm: boolean;
    eject: boolean;
    setfacl: boolean;
    sudo: boolean;
  };
  filesystems: FilesystemCapability[];
}

export interface StorageInventory {
  revision: string;
  scannedAt: string;
  mountBase: string;
  capabilities: StorageCapabilities;
  disks: StorageDiskInfo[];
  raid?: Array<{ name: string; level: string; state: string; members: string[]; degraded: number; action: string; progress: number; sizeBytes: number }>;
  raidAvailable?: boolean;
}

export type BackupScheduleType = 'manual' | 'daily' | 'weekly';
export type BackupTaskStatus = 'idle' | 'running' | 'completed' | 'failed';

export interface BackupRootEntry {
  id: string;
  label: string;
  kind: 'nas_storage' | 'disk';
  path: string;
  fsType: string;
  totalBytes: number;
  freeBytes: number;
}

export interface BackupBrowseResult {
  currentPath: string;
  rootPath: string;
  parentPath: string | null;
  breadcrumbs: Array<{ label: string; path: string }>;
  directories: Array<{ name: string; path: string }>;
  freeBytes: number;
  totalBytes: number;
}

export interface BackupLiveProgress {
  running: boolean;
  percent: number;
  speed: string;
  bytesTransferred: number;
  filesTransferred: number;
  currentMessage: string;
  startedAt: string | null;
}

export interface BackupTask {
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
  liveProgress: BackupLiveProgress;
}

export interface SmartSearchFileHit {
  name: string;
  relPath: string;
  parentRelPath: string;
  virtualPath: string;
  scope: FileScope;
  diskId?: string;
  diskLabel?: string;
  isDir: boolean;
  category: MediaCategory;
  sizeBytes: number;
  modifiedAt: string;
}

export type InstalledAppType = 'docker' | 'webapp';
export type InstalledAppStatus = 'running' | 'stopped' | 'installing' | 'error';

export interface InstalledAppItem {
  id: DynamicAppId;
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
  /** Port HTTPS perantara agar aplikasi Docker tampil di dalam jendela. */
  proxyPort?: number;
  status: InstalledAppStatus;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppCatalogSourceItem {
  id: string;
  name: string;
  sourceType: 'url' | 'zip';
  sourceUrl: string;
  appsCount: number;
  lastSyncedAt: string | null;
  createdAt: string;
}

export interface CatalogAppPortSpec {
  containerPort: string;
  hostPort: string;
  protocol: string;
  description: string;
}

export interface CatalogAppVolumeSpec {
  containerPath: string;
  hostPath: string;
  description: string;
}

export interface CatalogAppEnvSpec {
  key: string;
  value: string;
  description: string;
}

export interface CatalogAppItem {
  id: string;
  sourceId: string;
  sourceName: string;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  iconUrl: string;
  category: string;
  developer: string;
  version: string;
  webPort: number | null;
  webPath: string;
  scheme: 'http' | 'https';
  defaultPorts: CatalogAppPortSpec[];
  defaultVolumes: CatalogAppVolumeSpec[];
  defaultEnvs: CatalogAppEnvSpec[];
  screenshots: string[];
  thumbnail: string;
  tips: string;
  website: string;
  repository: string;
  docs: string;
  featured?: number;
  recommended?: number;
}

export interface DockerHealthStatus {
  available: boolean;
  installedOnHost: boolean;
  helperReady: boolean;
  mode: 'debian_helper' | 'dry_run' | 'local_docker' | 'preview_inactive';
  message: string;
}

export interface AppInstallJobStatus {
  jobId: string;
  appId: string;
  slug: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  progress: number;
  message: string;
  error: string | null;
  updatedAt: string;
}

