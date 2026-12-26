import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MonolithPaths } from './config.ts';
import type { MonolithDB } from './db.ts';
import { buildDiskId, formatFsLabel, parseProcMounts, type RawMountEntry } from './diskService.ts';

const execFileAsync = promisify(execFile);

export type SupportedFilesystemId = 'ext4' | 'btrfs' | 'xfs' | 'vfat' | 'exfat' | 'ntfs';
export type DiskHardwareType = 'hdd' | 'ssd' | 'nvme' | 'usb_flash' | 'usb_hdd' | 'usb_ssd' | 'virtual' | 'unknown';
export type AccessMode = 'rw' | 'ro';

export interface LsblkRawNode {
  name?: string;
  kname?: string;
  pkname?: string | null;
  path?: string | null;
  type?: string | null;
  size?: number | string | null;
  model?: string | null;
  serial?: string | null;
  vendor?: string | null;
  tran?: string | null;
  rm?: boolean | number | null;
  rota?: boolean | number | null;
  hotplug?: boolean | number | null;
  fstype?: string | null;
  fsver?: string | null;
  label?: string | null;
  uuid?: string | null;
  partuuid?: string | null;
  parttype?: string | null;
  partn?: number | string | null;
  pttype?: string | null;
  mountpoint?: string | null;
  mountpoints?: Array<string | null> | null;
  ro?: boolean | number | null;
  children?: LsblkRawNode[];
}

export interface FstabEntry {
  spec: string;
  uuid: string | null;
  mountPoint: string;
  fsType: string;
  options: string[];
  managedByMonolith: boolean;
}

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
  partitionTable: 'gpt' | 'dos' | 'none' | string;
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
}

export interface StorageCommandRunner {
  runHelper: (args: string[], extraEnv?: Record<string, string>) => Promise<{ stdout: string; stderr: string }>;
  readLsblk?: () => LsblkRawNode[];
  readMounts?: () => RawMountEntry[];
  readSwaps?: () => string[];
  readFstab?: () => FstabEntry[];
  getCapabilities?: () => StorageCapabilities;
  statFs?: (mountPoint: string) => { totalBytes: number; usedBytes: number; freeBytes: number } | null;
}

const DEFAULT_MNT_BASE = '/mnt/monolith';
const DEFAULT_HELPER_PATH = '/usr/local/sbin/monolith-storage-helper';
const DEFAULT_SUDOERS_PATH = '/etc/sudoers.d/monolith-storage';

const SEARCH_PATH_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];

const FILESYSTEM_SPECS: ReadonlyArray<{
  id: SupportedFilesystemId;
  label: string;
  mkfsTool: string;
  labelTool: string;
  supportsUnixPermissions: boolean;
  maxLabelLength: number;
  packageHint: string;
}> = [
  { id: 'ext4', label: 'EXT4', mkfsTool: 'mkfs.ext4', labelTool: 'e2label', supportsUnixPermissions: true, maxLabelLength: 16, packageHint: 'e2fsprogs' },
  { id: 'btrfs', label: 'BTRFS', mkfsTool: 'mkfs.btrfs', labelTool: 'btrfs', supportsUnixPermissions: true, maxLabelLength: 128, packageHint: 'btrfs-progs' },
  { id: 'xfs', label: 'XFS', mkfsTool: 'mkfs.xfs', labelTool: 'xfs_admin', supportsUnixPermissions: true, maxLabelLength: 12, packageHint: 'xfsprogs' },
  { id: 'vfat', label: 'FAT32', mkfsTool: 'mkfs.vfat', labelTool: 'fatlabel', supportsUnixPermissions: false, maxLabelLength: 11, packageHint: 'dosfstools' },
  { id: 'exfat', label: 'exFAT', mkfsTool: 'mkfs.exfat', labelTool: 'exfatlabel', supportsUnixPermissions: false, maxLabelLength: 15, packageHint: 'exfatprogs' },
  { id: 'ntfs', label: 'NTFS', mkfsTool: 'mkfs.ntfs', labelTool: 'ntfslabel', supportsUnixPermissions: false, maxLabelLength: 32, packageHint: 'ntfs-3g' },
];

const CRITICAL_MOUNT_EXACT = new Set([
  '/',
  '/boot',
  '/efi',
  '/usr',
  '/var',
  '/etc',
  '/opt',
  '/home',
  '/root',
  '/srv',
  '/lib',
  '/lib64',
  '/bin',
  '/sbin',
]);

const CRITICAL_MOUNT_PREFIX = ['/boot/', '/efi/', '/usr/', '/var/', '/etc/', '/opt/', '/home/', '/root/', '/srv/', '/snap/'];

const VALID_DIR_MODES = new Set(['0755', '0750', '0775', '0770']);
const VALID_FILE_MODES = new Set(['0644', '0640', '0664', '0660']);

export function getMountBaseDir(): string {
  return process.env.MONOLITH_MNT_BASE?.trim() || DEFAULT_MNT_BASE;
}

export function findBinaryOnHost(name: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const envDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const dirs = Array.from(new Set([...envDirs, ...SEARCH_PATH_DIRS]));
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function findAbsoluteStorageSudoBinary(): string | null {
  const envOverride = process.env.MONOLITH_SUDO_PATH?.trim();
  if (envOverride) {
    if (!path.isAbsolute(envOverride)) {
      return null;
    }
    try {
      fs.accessSync(envOverride, fs.constants.X_OK);
      return envOverride;
    } catch {
      return null;
    }
  }
  for (const candidate of ['/usr/bin/sudo', '/bin/sudo']) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function detectStorageCapabilities(): StorageCapabilities {
  const helperPath = process.env.MONOLITH_STORAGE_HELPER_PATH?.trim() || DEFAULT_HELPER_PATH;
  const sudoersPath = process.env.MONOLITH_SUDOERS_PATH?.trim() || DEFAULT_SUDOERS_PATH;
  const helperInstalled = path.isAbsolute(helperPath) && fs.existsSync(helperPath);
  let sudoConfigured = false;
  if (fs.existsSync(sudoersPath)) {
    try {
      const content = fs.readFileSync(sudoersPath, 'utf8');
      sudoConfigured = !/NOPASSWD:\s*ALL\b/.test(content) && content.includes('/usr/local/sbin/monolith-storage-helper');
    } catch {
      // Mode 0440 root:root unreadable to unprivileged service user
      sudoConfigured = true;
    }
  }
  const hasSudo = Boolean(findAbsoluteStorageSudoBinary());

  const filesystems: FilesystemCapability[] = FILESYSTEM_SPECS.map((spec) => ({
    id: spec.id,
    label: spec.label,
    mkfsTool: spec.mkfsTool,
    labelTool: spec.labelTool,
    supported: Boolean(findBinaryOnHost(spec.mkfsTool)),
    canRenameLabel: Boolean(findBinaryOnHost(spec.labelTool)),
    supportsUnixPermissions: spec.supportsUnixPermissions,
    maxLabelLength: spec.maxLabelLength,
    packageHint: spec.packageHint,
  }));

  return {
    helperInstalled,
    sudoConfigured,
    privilegedActionsReady: helperInstalled && sudoConfigured && hasSudo,
    tools: {
      lsblk: Boolean(findBinaryOnHost('lsblk')),
      parted: Boolean(findBinaryOnHost('parted')),
      blkid: Boolean(findBinaryOnHost('blkid')),
      findmnt: Boolean(findBinaryOnHost('findmnt')),
      udevadm: Boolean(findBinaryOnHost('udevadm')),
      eject: Boolean(findBinaryOnHost('eject')),
      setfacl: Boolean(findBinaryOnHost('setfacl')),
      sudo: hasSudo,
    },
    filesystems,
  };
}

export function normalizeRawFsType(fsType: string | null | undefined): string {
  const lower = (fsType || '').trim().toLowerCase();
  if (lower === 'fat32' || lower === 'msdos') return 'vfat';
  if (lower === 'ntfs3' || lower === 'fuseblk') return 'ntfs';
  return lower;
}

export function parseFstabContent(content: string): FstabEntry[] {
  const entries: FstabEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('#');
    const comment = commentIdx >= 0 ? rawLine.slice(commentIdx) : '';
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4) continue;
    const spec = cols[0];
    const mountPoint = cols[1];
    const fsType = cols[2].toLowerCase();
    const options = cols[3].split(',').filter(Boolean);
    const uuidMatch = /^UUID=(.+)$/i.exec(spec);
    entries.push({
      spec,
      uuid: uuidMatch ? uuidMatch[1].trim().replace(/^["']|["']$/g, '') : null,
      mountPoint,
      fsType,
      options,
      managedByMonolith: comment.includes('managed-by-monolith-nas'),
    });
  }
  return entries;
}

export function renderFstabEntryLine(params: {
  uuid: string;
  mountPoint: string;
  fsType: string;
  accessMode: AccessMode;
  uid?: number;
  gid?: number;
  dirMode?: string;
  fileMode?: string;
}): string {
  const normalizedFs = normalizeRawFsType(params.fsType);
  const opts = [params.accessMode === 'ro' ? 'ro' : 'rw', 'nofail', 'x-systemd.device-timeout=30s'];
  if (['vfat', 'exfat', 'ntfs'].includes(normalizedFs)) {
    const uid = params.uid ?? 1000;
    const gid = params.gid ?? 1000;
    opts.push(`uid=${uid}`, `gid=${gid}`, 'dmask=0022', 'fmask=0133');
  }
  return `UUID=${params.uuid} ${params.mountPoint} ${normalizedFs} ${opts.join(',')} 0 0 # managed-by-monolith-nas`;
}

export function parseProcSwaps(content: string): string[] {
  const swapDevices: string[] = [];
  for (const line of content.split(/\r?\n/).slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const first = trimmed.split(/\s+/)[0];
    if (first) swapDevices.push(first);
  }
  return swapDevices;
}

function readHostLsblk(): LsblkRawNode[] {
  const lsblkBin = findBinaryOnHost('lsblk') || 'lsblk';
  try {
    const out = execFileSync(
      lsblkBin,
      [
        '-J',
        '-b',
        '-p',
        '-o',
        'NAME,KNAME,PKNAME,PATH,TYPE,SIZE,MODEL,SERIAL,VENDOR,TRAN,RM,ROTA,HOTPLUG,FSTYPE,FSVER,LABEL,UUID,PARTUUID,PARTTYPE,PARTN,PTTYPE,MOUNTPOINT,MOUNTPOINTS,RO',
      ],
      { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const parsed = JSON.parse(out) as { blockdevices?: LsblkRawNode[] };
    return parsed.blockdevices || [];
  } catch {
    return [];
  }
}

function readHostMounts(): RawMountEntry[] {
  const file = process.env.MONOLITH_DISK_MOUNTS_FILE?.trim() || '/proc/mounts';
  try {
    return parseProcMounts(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

function readHostSwaps(): string[] {
  const file = process.env.MONOLITH_SWAPS_FILE?.trim() || '/proc/swaps';
  try {
    return parseProcSwaps(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

function readHostFstab(): FstabEntry[] {
  const file = process.env.MONOLITH_FSTAB_FILE?.trim() || '/etc/fstab';
  try {
    return parseFstabContent(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

function defaultStatFs(mountPoint: string): { totalBytes: number; usedBytes: number; freeBytes: number } | null {
  try {
    const stats = fs.statfsSync(mountPoint);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return { totalBytes, usedBytes, freeBytes };
  } catch {
    return null;
  }
}

function readSysfsText(kname: string, relFile: string): string {
  try {
    const sysBlockRoot = process.env.MONOLITH_SYS_BLOCK_DIR?.trim() || '/sys/block';
    const full = path.join(sysBlockRoot, kname, relFile);
    if (!fs.existsSync(full)) return '';
    return fs.readFileSync(full, 'utf8').trim();
  } catch {
    return '';
  }
}

function classifyHardwareType(node: LsblkRawNode, transport: string, rotational: boolean, removable: boolean, sizeBytes: number): {
  type: DiskHardwareType;
  label: string;
} {
  const nodeType = (node.type || '').toLowerCase();
  if (nodeType === 'loop') {
    return { type: 'virtual', label: 'Virtual Disk' };
  }
  const t = transport.toLowerCase();
  if (t === 'usb') {
    if (removable && sizeBytes > 0 && sizeBytes <= 256 * 1024 * 1024 * 1024) {
      return { type: 'usb_flash', label: 'USB Flash' };
    }
    return rotational ? { type: 'usb_hdd', label: 'USB HDD / Enclosure' } : { type: 'usb_ssd', label: 'USB SSD' };
  }
  if (t === 'nvme' || (node.name || '').includes('nvme')) {
    return { type: 'nvme', label: 'NVMe SSD' };
  }
  if (!rotational) {
    return { type: 'ssd', label: 'SSD' };
  }
  if (rotational) {
    return { type: 'hdd', label: 'HDD' };
  }
  return { type: 'unknown', label: 'Storage Disk' };
}

export function evaluateSystemMountReasons(
  mountPoints: string[],
  rawFsType: string,
  devPath: string,
  activeSwaps: Set<string>,
  monolithPaths: MonolithPaths
): string[] {
  const reasons: string[] = [];
  const resolvedStorage = path.resolve(monolithPaths.storageRoot);
  const resolvedDb = path.resolve(monolithPaths.dbPath);
  const resolvedApp = path.resolve(process.cwd());

  if (activeSwaps.has(devPath) || (rawFsType === 'swap' && mountPoints.includes('[SWAP]'))) {
    reasons.push('Active Linux swap partition');
  }

  for (const rawMp of mountPoints) {
    if (!rawMp || rawMp === '[SWAP]') continue;
    const mp = path.resolve(rawMp);
    if (mp === '/') {
      reasons.push('OS Root filesystem (/)');
    } else if (mp === '/efi' || mp.startsWith('/efi/') || mp === '/boot/efi' || mp.startsWith('/boot/efi/')) {
      reasons.push(`EFI System Partition (${mp})`);
    } else if (mp === '/boot' || mp.startsWith('/boot/')) {
      reasons.push(`Boot partition (${mp})`);
    } else if (CRITICAL_MOUNT_EXACT.has(mp) || CRITICAL_MOUNT_PREFIX.some((p) => mp.startsWith(p))) {
      reasons.push(`Critical OS directory (${mp})`);
    }

    if (mp !== '/' && (mp === resolvedStorage || resolvedStorage.startsWith(mp + path.sep))) {
      reasons.push('Hosts MONOLITH NAS primary storage');
    }
    if (mp !== '/' && (mp === path.dirname(resolvedDb) || resolvedDb.startsWith(mp + path.sep))) {
      reasons.push('Hosts MONOLITH NAS database');
    }
    if (mp !== '/' && (mp === resolvedApp || resolvedApp.startsWith(mp + path.sep))) {
      reasons.push('Hosts MONOLITH NAS application');
    }
  }

  return Array.from(new Set(reasons));
}

function flattenPartitionNodes(nodes: LsblkRawNode[] | undefined, parentDiskPath: string): LsblkRawNode[] {
  const out: LsblkRawNode[] = [];
  if (!nodes) return out;
  for (const child of nodes) {
    const t = (child.type || '').toLowerCase();
    if (t === 'part' || t === 'crypt' || t === 'lvm') {
      out.push(child);
    }
    if (child.children && child.children.length > 0) {
      out.push(...flattenPartitionNodes(child.children, parentDiskPath));
    }
  }
  return out;
}

export function createDefaultCommandRunner(): StorageCommandRunner {
  return {
    runHelper: async (args: string[], extraEnv?: Record<string, string>) => {
      const helperPath = process.env.MONOLITH_STORAGE_HELPER_PATH?.trim() || DEFAULT_HELPER_PATH;
      if (!path.isAbsolute(helperPath)) {
        throw new Error(`Security violation: storage helper path must be absolute (${helperPath}).`);
      }
      if (!fs.existsSync(helperPath)) {
        throw new Error(`Host storage helper is unavailable (${helperPath} missing).`);
      }
      try {
        const stat = fs.statSync(helperPath);
        if (!stat.isFile() || stat.size === 0) {
          throw new Error(`Host storage helper is incomplete (${helperPath} is empty).`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('Host storage helper')) {
          throw err;
        }
        throw new Error(`Host storage helper is unavailable (${helperPath}).`);
      }

      const sudoBin = findAbsoluteStorageSudoBinary();
      if (!sudoBin || !path.isAbsolute(sudoBin)) {
        throw new Error(
          'Sudo binary (/usr/bin/sudo) is unavailable on this host. Direct non-sudo execution of storage helper is forbidden.'
        );
      }

      try {
        const res = await execFileAsync(sudoBin, ['-n', helperPath, ...args], {
          timeout: 180_000,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, ...(extraEnv || {}) },
        });
        return { stdout: res.stdout || '', stderr: res.stderr || '' };
      } catch (err: unknown) {
        const e = err as { stderr?: string; stdout?: string; message?: string };
        const msg = (e.stderr || e.stdout || e.message || 'Storage helper command failed.').trim();
        throw new Error(msg);
      }
    },
    readLsblk: readHostLsblk,
    readMounts: readHostMounts,
    readSwaps: readHostSwaps,
    readFstab: readHostFstab,
    getCapabilities: detectStorageCapabilities,
    statFs: defaultStatFs,
  };
}

export function scanStorageInventory(paths: MonolithPaths, runner?: StorageCommandRunner): StorageInventory {
  const effectiveRunner = runner || createDefaultCommandRunner();
  const capabilities = (effectiveRunner.getCapabilities || detectStorageCapabilities)();
  const lsblkNodes = (effectiveRunner.readLsblk || readHostLsblk)();
  const procMounts = (effectiveRunner.readMounts || readHostMounts)();
  const activeSwaps = new Set((effectiveRunner.readSwaps || readHostSwaps)());
  const fstabEntries = (effectiveRunner.readFstab || readHostFstab)();
  const statFsFn = effectiveRunner.statFs || defaultStatFs;
  const includeLoop = process.env.MONOLITH_INCLUDE_LOOP_DEVICES === '1';

  const mountsByDevice = new Map<string, RawMountEntry[]>();
  for (const m of procMounts) {
    const arr = mountsByDevice.get(m.device) || [];
    arr.push(m);
    mountsByDevice.set(m.device, arr);
  }
  const fstabByUuid = new Map<string, FstabEntry>();
  for (const entry of fstabEntries) {
    if (entry.uuid) {
      fstabByUuid.set(entry.uuid.toLowerCase(), entry);
    }
  }

  const disks: StorageDiskInfo[] = [];

  for (const node of lsblkNodes) {
    const devType = (node.type || '').toLowerCase();
    if (devType !== 'disk' && !(includeLoop && devType === 'loop')) {
      continue;
    }

    const diskPath = node.path || (node.name?.startsWith('/dev/') ? node.name : `/dev/${node.name || ''}`);
    const kname = (node.kname || path.basename(diskPath)).replace(/^\/dev\//, '');
    if (kname.startsWith('zram') || kname.startsWith('ram')) continue;

    const sizeBytes = Number(node.size) || 0;
    const rawChildren = flattenPartitionNodes(node.children, diskPath);

    // Filter unused empty loopback slots if size === 0
    if (devType === 'loop' && sizeBytes === 0 && rawChildren.length === 0) continue;

    const sysfsRemovable = readSysfsText(kname, 'removable');
    const sysfsRota = readSysfsText(kname, 'queue/rotational');
    const removable = Boolean(node.rm) || sysfsRemovable === '1' || (node.tran || '').toLowerCase() === 'usb';
    const rotational = node.rota !== undefined && node.rota !== null ? Boolean(node.rota) : sysfsRota !== '0';
    const transport = (node.tran || (devType === 'loop' ? 'loop' : 'sata')).trim().toLowerCase();
    const model = (node.model || readSysfsText(kname, 'device/model') || (devType === 'loop' ? 'Loopback Disk Image' : 'Disk Drive')).trim();
    const vendor = (node.vendor || readSysfsText(kname, 'device/vendor') || '').trim();
    const serial = (node.serial || '').trim();

    const diskMountsFromProc = mountsByDevice.get(diskPath) || [];
    const directMountPoints = Array.from(
      new Set(
        [
          ...(Array.isArray(node.mountpoints) ? node.mountpoints : []),
          node.mountpoint,
          ...diskMountsFromProc.map((m) => m.mountPoint),
        ].filter((mp): mp is string => Boolean(mp && mp !== '[SWAP]'))
      )
    );

    const diskSelfReasons = evaluateSystemMountReasons(
      directMountPoints,
      (node.fstype || '').toLowerCase(),
      diskPath,
      activeSwaps,
      paths
    );

    const partitions: PartitionInfo[] = [];
    for (let idx = 0; idx < rawChildren.length; idx++) {
      const pNode = rawChildren[idx];
      const partPath = pNode.path || (pNode.name?.startsWith('/dev/') ? pNode.name : `/dev/${pNode.name || ''}`);
      const partKname = (pNode.kname || path.basename(partPath)).replace(/^\/dev\//, '');
      const procPartMounts = mountsByDevice.get(partPath) || [];
      const partMountPoints = Array.from(
        new Set(
          [
            ...(Array.isArray(pNode.mountpoints) ? pNode.mountpoints : []),
            pNode.mountpoint,
            ...procPartMounts.map((m) => m.mountPoint),
          ].filter((mp): mp is string => Boolean(mp))
        )
      );
      const activeMountEntries = procPartMounts.filter((m) => m.mountPoint !== '[SWAP]');
      const realMountPoints = partMountPoints.filter((mp) => mp !== '[SWAP]');
      const primaryMount = realMountPoints[0] || '';
      const rawFs = normalizeRawFsType(pNode.fstype || activeMountEntries[0]?.fsType || '');
      const fsLabel = rawFs ? formatFsLabel(rawFs) : 'Unformatted';
      const uuid = (pNode.uuid || '').trim();
      const fstabMatch = uuid ? fstabByUuid.get(uuid.toLowerCase()) : undefined;

      const partSystemReasons = evaluateSystemMountReasons(partMountPoints, rawFs, partPath, activeSwaps, paths);
      const isSystemPartition = partSystemReasons.length > 0;
      const mounted = realMountPoints.length > 0;

      const primaryMountEntry = activeMountEntries.find((m) => path.resolve(m.mountPoint) === path.resolve(primaryMount));
      const isRo = Boolean(pNode.ro) || Boolean(primaryMountEntry?.options.includes('ro')) || rawFs === 'iso9660';

      let pTotal = Number(pNode.size) || 0;
      let pUsed = 0;
      let pFree = 0;
      if (mounted && primaryMount) {
        const st = statFsFn(primaryMount);
        if (st) {
          pTotal = st.totalBytes || pTotal;
          pUsed = st.usedBytes;
          pFree = st.freeBytes;
        }
      }

      const partNumParsed = Number(pNode.partn);
      const numMatch = /(\d+)$/.exec(partKname);
      const partNumber = Number.isFinite(partNumParsed) && partNumParsed > 0 ? partNumParsed : numMatch ? Number(numMatch[1]) : idx + 1;

      partitions.push({
        name: path.basename(partPath),
        kname: partKname,
        path: partPath,
        parentDiskPath: diskPath,
        partNumber,
        sizeBytes: Number(pNode.size) || 0,
        fsType: fsLabel,
        rawFsType: rawFs,
        fsVersion: (pNode.fsver || '').trim(),
        label: (pNode.label || '').trim(),
        uuid,
        partUuid: (pNode.partuuid || '').trim(),
        mounted,
        mountPoint: primaryMount,
        mountPoints: realMountPoints,
        diskId: mounted && primaryMount ? buildDiskId(partPath, primaryMount) : null,
        totalBytes: pTotal,
        usedBytes: pUsed,
        freeBytes: pFree,
        readOnly: isRo,
        accessMode: isRo ? 'ro' : 'rw',
        autoMount: Boolean(fstabMatch),
        autoMountPoint: fstabMatch?.mountPoint || null,
        isSystemPartition,
        systemReasons: partSystemReasons,
        isFormatted: Boolean(rawFs),
        canMount: false, // computed after disk-level system evaluation
        canUnmount: false,
        canFormat: false,
        canDelete: false,
        canEditPermissions: false,
        canConfigureAutoMount: false,
      });
    }

    const aggregatedReasons = Array.from(
      new Set([...diskSelfReasons, ...partitions.flatMap((p) => p.systemReasons)])
    );
    const isSystemDisk = aggregatedReasons.length > 0;
    const hasMountedPartitions = partitions.some((p) => p.mounted) || directMountPoints.length > 0;
    const hw = classifyHardwareType(node, transport, rotational, removable, sizeBytes);
    const ptType = (node.pttype || '').trim().toLowerCase() || (partitions.length > 0 ? 'gpt' : 'none');

    for (const part of partitions) {
      part.canMount = !isSystemDisk && !part.mounted && part.isFormatted && capabilities.privilegedActionsReady;
      part.canUnmount = !isSystemDisk && !part.isSystemPartition && part.mounted && capabilities.privilegedActionsReady;
      part.canFormat = !isSystemDisk && !part.isSystemPartition && !part.mounted && capabilities.privilegedActionsReady;
      part.canDelete = !isSystemDisk && !part.isSystemPartition && !part.mounted && capabilities.privilegedActionsReady;
      part.canEditPermissions = !isSystemDisk && !part.isSystemPartition && part.mounted && capabilities.privilegedActionsReady;
      part.canConfigureAutoMount = !isSystemDisk && !part.isSystemPartition && Boolean(part.uuid) && part.isFormatted && capabilities.privilegedActionsReady;
    }

    disks.push({
      name: path.basename(diskPath),
      kname,
      path: diskPath,
      model,
      vendor,
      serial,
      transport,
      deviceType: hw.type,
      deviceTypeLabel: hw.label,
      removable,
      hotplug: Boolean(node.hotplug) || removable,
      rotational,
      sizeBytes,
      partitionTable: ptType,
      isSystemDisk,
      systemReasons: aggregatedReasons,
      hasMountedPartitions,
      isUnpartitioned: partitions.length === 0,
      partitions,
      canCreatePartitionTable: !isSystemDisk && !hasMountedPartitions && capabilities.privilegedActionsReady,
      canCreatePartition: !isSystemDisk && capabilities.privilegedActionsReady,
      canEject: !isSystemDisk && (removable || transport === 'usb') && capabilities.privilegedActionsReady,
    });
  }

  // Sort: System disks first or external first? Put System Disks first for clear visibility, then external alphabetical
  disks.sort((a, b) => {
    if (a.isSystemDisk !== b.isSystemDisk) return a.isSystemDisk ? -1 : 1;
    return a.path.localeCompare(b.path, undefined, { numeric: true });
  });

  const revisionSource = JSON.stringify(
    disks.map((d) => ({
      path: d.path,
      size: d.sizeBytes,
      pt: d.partitionTable,
      sys: d.isSystemDisk,
      parts: d.partitions.map((p) => ({
        path: p.path,
        fs: p.rawFsType,
        lbl: p.label,
        mp: p.mountPoint,
        ro: p.readOnly,
        am: p.autoMount,
      })),
    }))
  );
  const revision = crypto.createHash('sha1').update(revisionSource).digest('hex').slice(0, 12);

  return {
    revision,
    scannedAt: new Date().toISOString(),
    mountBase: getMountBaseDir(),
    capabilities,
    disks,
  };
}

export function sanitizeMountFolderName(raw: string, fallback = 'volume'): string {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

export function validateVolumeLabelForFs(label: string, fsType: SupportedFilesystemId): string {
  const clean = String(label || '').trim();
  if (/[\r\n\0]/.test(clean) || !/^[A-Za-z0-9._ -]{0,64}$/.test(clean)) {
    throw new Error('Volume label may only contain letters, numbers, spaces, dots, hyphens, and underscores.');
  }
  const spec = FILESYSTEM_SPECS.find((s) => s.id === fsType);
  if (!spec) {
    throw new Error(`Unsupported filesystem: ${fsType}`);
  }
  if (clean.length > spec.maxLabelLength) {
    throw new Error(`${spec.label} volume label cannot exceed ${spec.maxLabelLength} characters.`);
  }
  return clean;
}

export function assertValidModes(dirMode = '0755', fileMode = '0644'): { dirMode: string; fileMode: string } {
  const d = dirMode.startsWith('0') ? dirMode : `0${dirMode}`;
  const f = fileMode.startsWith('0') ? fileMode : `0${fileMode}`;
  if (!VALID_DIR_MODES.has(d)) {
    throw new Error('Directory permissions must be 0755, 0750, 0775, or 0770 (world-writable 0777 is forbidden).');
  }
  if (!VALID_FILE_MODES.has(f)) {
    throw new Error('File permissions must be 0644, 0640, 0664, or 0660.');
  }
  return { dirMode: d, fileMode: f };
}

export class StorageManagerService {
  private paths: MonolithPaths;
  private runner: StorageCommandRunner;
  private db?: MonolithDB;
  private manuallyUnmountedUuids = new Set<string>();
  private reconcileInFlight: Promise<{ mounted: string[]; repaired: string[] }> | null = null;

  constructor(paths: MonolithPaths, runner?: StorageCommandRunner, db?: MonolithDB) {
    this.paths = paths;
    this.runner = runner || createDefaultCommandRunner();
    this.db = db;
  }

  public getInventory(): StorageInventory {
    const inv = scanStorageInventory(this.paths, this.runner);
    if (!this.db) return inv;

    const dbByUuid = new Map(this.db.listStorageAutoMounts().map((entry) => [entry.uuid.toLowerCase(), entry]));
    if (dbByUuid.size === 0) return inv;

    for (const disk of inv.disks) {
      for (const part of disk.partitions) {
        if (!part.autoMount && part.uuid) {
          const saved = dbByUuid.get(part.uuid.toLowerCase());
          if (saved) {
            part.autoMount = true;
            part.autoMountPoint = saved.mountPoint;
          }
        }
      }
    }
    return inv;
  }

  private getDiskOrThrow(diskNameOrPath: string): StorageDiskInfo {
    const clean = diskNameOrPath.startsWith('/dev/') ? diskNameOrPath : `/dev/${diskNameOrPath.replace(/^\/+/, '')}`;
    const inv = this.getInventory();
    const disk = inv.disks.find((d) => d.path === clean || d.name === diskNameOrPath);
    if (!disk) {
      throw new Error(`Storage disk not found: ${diskNameOrPath}`);
    }
    return disk;
  }

  private getPartitionOrThrow(partNameOrPath: string): { disk: StorageDiskInfo; partition: PartitionInfo } {
    const clean = partNameOrPath.startsWith('/dev/') ? partNameOrPath : `/dev/${partNameOrPath.replace(/^\/+/, '')}`;
    const inv = this.getInventory();
    for (const disk of inv.disks) {
      const part = disk.partitions.find((p) => p.path === clean || p.name === partNameOrPath);
      if (part) {
        return { disk, partition: part };
      }
    }
    throw new Error(`Partition not found: ${partNameOrPath}`);
  }

  private assertNotSystemDisk(disk: StorageDiskInfo, actionLabel: string): void {
    if (disk.isSystemDisk) {
      const reason = disk.systemReasons.join(', ') || 'Protected System Disk';
      const err = new Error(`Blocked ${actionLabel}: "${disk.path}" is a System Disk (${reason}).`) as Error & { statusCode?: number };
      err.statusCode = 403;
      throw err;
    }
  }

  private assertSupportedFilesystem(fsType: string): SupportedFilesystemId {
    const normalized = normalizeRawFsType(fsType) as SupportedFilesystemId;
    const caps = (this.runner.getCapabilities || detectStorageCapabilities)();
    const found = caps.filesystems.find((f) => f.id === normalized);
    if (!found) {
      throw new Error(`Unsupported filesystem "${fsType}". Supported: EXT4, BTRFS, XFS, FAT32, exFAT, NTFS.`);
    }
    if (!found.supported) {
      throw new Error(`Filesystem tool ${found.mkfsTool} is missing on host. Install Debian package "${found.packageHint}".`);
    }
    return found.id;
  }

  private envForHelper(): Record<string, string> {
    return {
      MONOLITH_STORAGE_ROOT: this.paths.storageRoot,
      MONOLITH_DB_PATH: this.paths.dbPath,
      MONOLITH_MNT_BASE: getMountBaseDir(),
    };
  }

  private pickAutoMountTarget(partition: PartitionInfo, preferredFolder?: string): { folder: string; mountPoint: string } {
    const mntBase = path.resolve(getMountBaseDir());
    const currentMp = partition.mountPoint ? path.resolve(partition.mountPoint) : '';
    const isUnderMntBase =
      Boolean(currentMp) &&
      currentMp.startsWith(mntBase + path.sep) &&
      !/\s/.test(currentMp);

    if (isUnderMntBase) {
      return {
        folder: path.basename(currentMp),
        mountPoint: currentMp,
      };
    }

    const baseFolder = sanitizeMountFolderName(preferredFolder || partition.label || partition.name, partition.name);
    const fstabEntries = (this.runner.readFstab || readHostFstab)();
    const dbEntries = this.db?.listStorageAutoMounts() || [];
    const currentUuidLower = partition.uuid.toLowerCase();

    const isClaimedByOtherUuid = (candidateMp: string): boolean => {
      const fstabConflict = fstabEntries.some(
        (e) => path.resolve(e.mountPoint) === path.resolve(candidateMp) && (e.uuid || '').toLowerCase() !== currentUuidLower
      );
      const dbConflict = dbEntries.some(
        (e) => path.resolve(e.mountPoint) === path.resolve(candidateMp) && e.uuid.toLowerCase() !== currentUuidLower
      );
      return fstabConflict || dbConflict;
    };

    const primaryMp = path.join(mntBase, baseFolder);
    if (!isClaimedByOtherUuid(primaryMp)) {
      return { folder: baseFolder, mountPoint: primaryMp };
    }

    const fallbackFolder = sanitizeMountFolderName(`${baseFolder}-${partition.name}`, partition.name);
    return {
      folder: fallbackFolder,
      mountPoint: path.join(mntBase, fallbackFolder),
    };
  }

  private async cleanupOldUuidAutoMount(oldUuid: string | undefined): Promise<void> {
    const cleanUuid = (oldUuid || '').trim();
    if (!cleanUuid) return;
    this.manuallyUnmountedUuids.delete(cleanUuid.toLowerCase());
    this.db?.removeStorageAutoMount(cleanUuid);
    try {
      await this.runner.runHelper(['fstab-remove', cleanUuid], this.envForHelper());
    } catch {
      // ignore if helper absent or fstab already clean
    }
  }

  public async initializeGpt(diskName: string): Promise<StorageInventory> {
    const disk = this.getDiskOrThrow(diskName);
    this.assertNotSystemDisk(disk, 'GPT partition table creation');
    if (disk.hasMountedPartitions) {
      throw new Error(`Unmount all active partitions on ${disk.path} before creating a new GPT partition table.`);
    }
    for (const part of disk.partitions) {
      await this.cleanupOldUuidAutoMount(part.uuid);
    }
    await this.runner.runHelper(['gpt-init', disk.path], this.envForHelper());
    return this.getInventory();
  }

  public async createPartitions(params: {
    diskName: string;
    mode: 'full' | 'custom' | 'split';
    sizeMb?: number;
    partitions?: Array<{ percent: number; fsType?: SupportedFilesystemId; label?: string }>;
    initGptIfNeeded?: boolean;
    fsType?: SupportedFilesystemId;
    label?: string;
    autoMountAfter?: boolean;
  }): Promise<StorageInventory> {
    const disk = this.getDiskOrThrow(params.diskName);
    this.assertNotSystemDisk(disk, 'partition creation');

    if (disk.partitionTable === 'none' || params.initGptIfNeeded) {
      if (disk.hasMountedPartitions) {
        throw new Error(`Unmount all partitions on ${disk.path} before initializing GPT.`);
      }
      await this.runner.runHelper(['gpt-init', disk.path], this.envForHelper());
    }

    const slices: Array<{ start: string; end: string; fsType?: SupportedFilesystemId; label?: string }> = [];

    if (params.mode === 'full') {
      slices.push({
        start: '1MiB',
        end: '100%',
        fsType: params.fsType,
        label: params.label,
      });
    } else if (params.mode === 'custom') {
      const mb = Math.floor(Number(params.sizeMb) || 0);
      if (mb < 16) {
        throw new Error('Custom partition size must be at least 16 MB.');
      }
      const totalMb = Math.floor(disk.sizeBytes / (1024 * 1024));
      if (totalMb > 0 && mb > totalMb) {
        throw new Error(`Requested size (${mb} MB) exceeds disk capacity (${totalMb} MB).`);
      }
      const usedExistingMb = disk.partitions.reduce((s, p) => s + Math.ceil(p.sizeBytes / (1024 * 1024)), 0);
      const startMb = Math.max(1, usedExistingMb + 1);
      const endMb = startMb + mb;
      if (totalMb > 0 && endMb > totalMb) {
        throw new Error('Insufficient unallocated space remaining on disk for requested partition size.');
      }
      slices.push({
        start: `${startMb}MiB`,
        end: `${endMb}MiB`,
        fsType: params.fsType,
        label: params.label,
      });
    } else if (params.mode === 'split') {
      const specs = Array.isArray(params.partitions) ? params.partitions : [];
      if (specs.length < 2 || specs.length > 6) {
        throw new Error('Split mode supports between 2 and 6 partitions.');
      }
      const totalPct = specs.reduce((s, item) => s + Number(item.percent || 0), 0);
      if (totalPct <= 0 || totalPct > 100) {
        throw new Error('Split partition percentages must total between 1% and 100%.');
      }
      let cursor = 0;
      for (let i = 0; i < specs.length; i++) {
        const pct = Math.max(1, Math.round(Number(specs[i].percent)));
        const nextCursor = i === specs.length - 1 && totalPct === 100 ? 100 : Math.min(100, cursor + pct);
        slices.push({
          start: cursor === 0 ? '1MiB' : `${cursor}%`,
          end: `${nextCursor}%`,
          fsType: specs[i].fsType,
          label: specs[i].label,
        });
        cursor = nextCursor;
      }
    } else {
      throw new Error('Invalid partition creation mode.');
    }

    for (const slice of slices) {
      const fsHint = slice.fsType ? this.assertSupportedFilesystem(slice.fsType) : 'ext4';
      await this.runner.runHelper(['part-create', disk.path, slice.start, slice.end, fsHint], this.envForHelper());
    }

    // If filesystem specified, format newly created unformatted partitions cleanly
    let inv = this.getInventory();
    const refreshedDisk = inv.disks.find((d) => d.path === disk.path);
    if (refreshedDisk) {
      const existingPaths = new Set(disk.partitions.map((p) => p.path));
      const createdParts = refreshedDisk.partitions.filter((p) => !existingPaths.has(p.path));
      for (let i = 0; i < createdParts.length; i++) {
        const newPart = createdParts[i];
        const targetSpec = slices[i] || slices[0];
        if (targetSpec?.fsType && !newPart.mounted) {
          const validFs = this.assertSupportedFilesystem(targetSpec.fsType);
          const validLabel = validateVolumeLabelForFs(targetSpec.label || '', validFs);
          await this.runner.runHelper(['format', newPart.path, validFs, validLabel], this.envForHelper());
          if (params.autoMountAfter) {
            const folderName = sanitizeMountFolderName(validLabel || newPart.name, newPart.name);
            await this.runner.runHelper(['mount', newPart.path, folderName, validFs, 'rw', process.env.MONOLITH_SERVICE_USER || 'monolith'], this.envForHelper());
          }
        }
      }
      inv = this.getInventory();
    }
    return inv;
  }

  public async deletePartition(partName: string): Promise<StorageInventory> {
    const { disk, partition } = this.getPartitionOrThrow(partName);
    this.assertNotSystemDisk(disk, 'partition deletion');
    if (partition.isSystemPartition) {
      throw new Error(`Blocked: ${partition.path} is a protected System Partition.`);
    }
    if (partition.mounted) {
      throw new Error(`Partition ${partition.path} is mounted at ${partition.mountPoint}. Unmount it before deleting.`);
    }
    await this.cleanupOldUuidAutoMount(partition.uuid);
    await this.runner.runHelper(['part-delete', partition.path], this.envForHelper());
    return this.getInventory();
  }

  public async formatPartition(params: {
    partName: string;
    fsType: string;
    label?: string;
    mountAfter?: boolean;
    mountFolder?: string;
    accessMode?: AccessMode;
  }): Promise<StorageInventory> {
    const { disk, partition } = this.getPartitionOrThrow(params.partName);
    this.assertNotSystemDisk(disk, 'formatting');
    if (partition.isSystemPartition) {
      throw new Error(`Blocked: ${partition.path} is a System Partition.`);
    }
    if (partition.mounted) {
      throw new Error(`Unmount ${partition.path} (${partition.mountPoint}) before formatting.`);
    }
    await this.cleanupOldUuidAutoMount(partition.uuid);
    const validFs = this.assertSupportedFilesystem(params.fsType);
    const validLabel = validateVolumeLabelForFs(params.label || '', validFs);
    await this.runner.runHelper(['format', partition.path, validFs, validLabel], this.envForHelper());

    if (params.mountAfter) {
      const folder = sanitizeMountFolderName(params.mountFolder || validLabel || partition.name, partition.name);
      const mode: AccessMode = params.accessMode === 'ro' ? 'ro' : 'rw';
      const serviceUser = process.env.MONOLITH_SERVICE_USER || 'monolith';
      await this.runner.runHelper(['mount', partition.path, folder, validFs, mode, serviceUser], this.envForHelper());
    }
    return this.getInventory();
  }

  public async mountPartition(params: {
    partName: string;
    mountFolder?: string;
    accessMode?: AccessMode;
  }): Promise<{ mountPoint: string; inventory: StorageInventory }> {
    const { disk, partition } = this.getPartitionOrThrow(params.partName);
    this.assertNotSystemDisk(disk, 'mounting');
    if (partition.mounted) {
      throw new Error(`Partition ${partition.path} is already mounted at ${partition.mountPoint}.`);
    }
    if (!partition.isFormatted || !partition.rawFsType) {
      throw new Error(`Partition ${partition.path} is unformatted. Format it before mounting.`);
    }
    const folder = sanitizeMountFolderName(params.mountFolder || partition.label || partition.name, partition.name);
    const mode: AccessMode = params.accessMode === 'ro' ? 'ro' : 'rw';
    const serviceUser = process.env.MONOLITH_SERVICE_USER || 'monolith';
    const res = await this.runner.runHelper(
      ['mount', partition.path, folder, partition.rawFsType, mode, serviceUser],
      this.envForHelper()
    );
    if (partition.uuid) {
      this.manuallyUnmountedUuids.delete(partition.uuid.toLowerCase());
    }
    const mountPoint = res.stdout.trim() || path.join(getMountBaseDir(), folder);
    return { mountPoint, inventory: this.getInventory() };
  }

  public async unmountPartition(partName: string): Promise<StorageInventory> {
    const { disk, partition } = this.getPartitionOrThrow(partName);
    this.assertNotSystemDisk(disk, 'unmounting');
    if (partition.isSystemPartition) {
      throw new Error(`Blocked: ${partition.path} is a System Partition.`);
    }
    if (!partition.mounted) {
      throw new Error(`Partition ${partition.path} is not currently mounted.`);
    }
    try {
      await this.runner.runHelper(['unmount', partition.path], this.envForHelper());
    } catch (err: unknown) {
      const msg = (err as Error)?.message || '';
      if (/busy|in use|still using/i.test(msg)) {
        const conflict = new Error(msg) as Error & { statusCode?: number };
        conflict.statusCode = 409;
        throw conflict;
      }
      throw err;
    }
    if (partition.uuid) {
      this.manuallyUnmountedUuids.add(partition.uuid.toLowerCase());
    }
    return this.getInventory();
  }

  public async setPartitionLabel(partName: string, label: string): Promise<StorageInventory> {
    const { disk, partition } = this.getPartitionOrThrow(partName);
    this.assertNotSystemDisk(disk, 'label rename');
    if (!partition.isFormatted || !partition.rawFsType) {
      throw new Error(`Partition ${partition.path} is unformatted.`);
    }
    const validFs = normalizeRawFsType(partition.rawFsType) as SupportedFilesystemId;
    const validLabel = validateVolumeLabelForFs(label, validFs);
    await this.runner.runHelper(['set-label', partition.path, validFs, validLabel], this.envForHelper());
    return this.getInventory();
  }

  public async setPartitionPermissions(params: {
    partName: string;
    accessMode: AccessMode;
    ownerUser?: string;
    dirMode?: string;
    fileMode?: string;
  }): Promise<StorageInventory> {
    const { disk, partition } = this.getPartitionOrThrow(params.partName);
    this.assertNotSystemDisk(disk, 'permission change');
    if (!partition.mounted || !partition.mountPoint) {
      throw new Error(`Mount ${partition.path} first before changing active directory permissions.`);
    }
    const mode: AccessMode = params.accessMode === 'ro' ? 'ro' : 'rw';
    const owner = (params.ownerUser || process.env.MONOLITH_SERVICE_USER || 'monolith').trim();
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(owner)) {
      throw new Error('Invalid Linux owner username.');
    }
    const { dirMode, fileMode } = assertValidModes(params.dirMode || '0755', params.fileMode || '0644');
    await this.runner.runHelper(
      ['remount-perms', partition.mountPoint, mode, owner, dirMode, fileMode],
      this.envForHelper()
    );
    return this.getInventory();
  }

  public async setAutoMount(params: {
    partName: string;
    enabled: boolean;
    mountFolder?: string;
    accessMode?: AccessMode;
  }): Promise<StorageInventory> {
    const { disk, partition } = this.getPartitionOrThrow(params.partName);
    this.assertNotSystemDisk(disk, 'auto-mount configuration');
    if (!partition.uuid) {
      throw new Error(`Partition ${partition.path} has no UUID yet. Format it before enabling UUID auto-mount.`);
    }

    const serviceUser = process.env.MONOLITH_SERVICE_USER || 'monolith';
    if (params.enabled) {
      const { folder, mountPoint: targetMp } = this.pickAutoMountTarget(partition, params.mountFolder);
      const fsType = normalizeRawFsType(partition.rawFsType);
      const mode: AccessMode = params.accessMode === 'ro' ? 'ro' : partition.accessMode;

      await this.runner.runHelper(['fstab-set', partition.uuid, targetMp, fsType, mode, serviceUser], this.envForHelper());
      this.manuallyUnmountedUuids.delete(partition.uuid.toLowerCase());
      this.db?.upsertStorageAutoMount({
        uuid: partition.uuid,
        partName: partition.name,
        mountFolder: folder,
        mountPoint: targetMp,
        fsType,
        accessMode: mode,
        label: partition.label || '',
      });

      // If unmounted when user enables Auto-mount on boot (UUID), mount immediately so the drive becomes active at once.
      if (!partition.mounted && partition.isFormatted) {
        await this.runner.runHelper(['mount', partition.path, folder, fsType, mode, serviceUser], this.envForHelper());
      }
    } else {
      await this.runner.runHelper(['fstab-remove', partition.uuid], this.envForHelper());
      this.db?.removeStorageAutoMount(partition.uuid);
    }
    return this.getInventory();
  }

  public async reconcileAutoMounts(): Promise<{ mounted: string[]; repaired: string[] }> {
    if (this.reconcileInFlight) {
      return this.reconcileInFlight;
    }

    this.reconcileInFlight = (async () => {
      const mounted: string[] = [];
      const repaired: string[] = [];
      const inv = this.getInventory();
      if (!inv.capabilities.privilegedActionsReady) {
        return { mounted, repaired };
      }

      const presentUuids = new Set<string>();
      const partByUuid = new Map<string, { disk: StorageDiskInfo; part: PartitionInfo }>();
      for (const d of inv.disks) {
        for (const p of d.partitions) {
          if (p.uuid) {
            const key = p.uuid.toLowerCase();
            presentUuids.add(key);
            partByUuid.set(key, { disk: d, part: p });
          }
        }
      }

      // If a manually unmounted external drive is physically disconnected, allow future hotplug to auto-mount it again.
      for (const uuidKey of Array.from(this.manuallyUnmountedUuids)) {
        if (!presentUuids.has(uuidKey)) {
          this.manuallyUnmountedUuids.delete(uuidKey);
        }
      }

      const fstabEntries = (this.runner.readFstab || readHostFstab)();
      const fstabByUuid = new Map<string, FstabEntry>();
      for (const entry of fstabEntries) {
        if (entry.uuid) {
          fstabByUuid.set(entry.uuid.toLowerCase(), entry);
        }
      }

      // Seed existing managed fstab entries into DB so upgrades from v1.1.4 retain protection.
      if (this.db) {
        const existingDb = new Set(this.db.listStorageAutoMounts().map((r) => r.uuid.toLowerCase()));
        for (const entry of fstabEntries) {
          if (entry.managedByMonolith && entry.uuid && !existingDb.has(entry.uuid.toLowerCase())) {
            const match = partByUuid.get(entry.uuid.toLowerCase());
            this.db.upsertStorageAutoMount({
              uuid: entry.uuid,
              partName: match?.part.name || '',
              mountFolder: path.basename(entry.mountPoint) || match?.part.name || 'volume',
              mountPoint: entry.mountPoint,
              fsType: normalizeRawFsType(entry.fsType || match?.part.rawFsType || 'ext4'),
              accessMode: entry.options.includes('ro') ? 'ro' : 'rw',
              label: match?.part.label || '',
            });
          }
        }
      }

      const serviceUser = process.env.MONOLITH_SERVICE_USER || 'monolith';

      // Repair missing fstab entries from DB or legacy 5s timeout lines when partition is present
      const dbEntries = this.db?.listStorageAutoMounts() || [];
      for (const saved of dbEntries) {
        const key = saved.uuid.toLowerCase();
        const existingFstab = fstabByUuid.get(key);
        const needsFstabSync =
          !existingFstab ||
          (existingFstab.managedByMonolith && existingFstab.options.includes('x-systemd.device-timeout=5s'));
        if (needsFstabSync && partByUuid.has(key)) {
          const found = partByUuid.get(key)!;
          if (found.disk.isSystemDisk || found.part.isSystemPartition) continue;
          try {
            await this.runner.runHelper(
              ['fstab-set', saved.uuid, saved.mountPoint, normalizeRawFsType(saved.fsType), saved.accessMode, serviceUser],
              this.envForHelper()
            );
            repaired.push(saved.uuid);
          } catch {
            // non-fatal
          }
        }
      }

      // Collect unmounted plugged-in external partitions that have auto-mount enabled
      const toMount: Array<{ part: PartitionInfo; mountFolder: string; accessMode: AccessMode }> = [];
      for (const d of inv.disks) {
        if (d.isSystemDisk) continue;
        for (const p of d.partitions) {
          if (p.isSystemPartition || !p.isFormatted || p.mounted || !p.uuid) continue;
          if (!p.autoMount) continue;
          const key = p.uuid.toLowerCase();
          if (this.manuallyUnmountedUuids.has(key)) continue;

          const fstabMatch = fstabByUuid.get(key);
          const dbMatch = dbEntries.find((r) => r.uuid.toLowerCase() === key);
          const folder = sanitizeMountFolderName(
            dbMatch?.mountFolder || (fstabMatch?.mountPoint ? path.basename(fstabMatch.mountPoint) : p.label || p.name),
            p.name
          );
          const mode: AccessMode =
            fstabMatch?.options.includes('ro') || dbMatch?.accessMode === 'ro' ? 'ro' : 'rw';
          toMount.push({ part: p, mountFolder: folder, accessMode: mode });
        }
      }

      if (toMount.length === 0) {
        return { mounted, repaired };
      }

      try {
        const res = await this.runner.runHelper(['automount-reconcile'], this.envForHelper());
        const outLines = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        mounted.push(...outLines);
        // Check if any DB-tracked drive still needs fallback mount (e.g. fstab wasn't updated)
        const afterInv = this.getInventory();
        for (const item of toMount) {
          const stillUnmounted = afterInv.disks
            .flatMap((d) => d.partitions)
            .some((p) => p.path === item.part.path && !p.mounted);
          if (stillUnmounted) {
            try {
              const mRes = await this.runner.runHelper(
                ['mount', item.part.path, item.mountFolder, item.part.rawFsType, item.accessMode, serviceUser],
                this.envForHelper()
              );
              mounted.push(mRes.stdout.trim() || path.join(getMountBaseDir(), item.mountFolder));
            } catch {
              // ignore individual failure
            }
          }
        }
      } catch (err: unknown) {
        const msg = (err as Error)?.message || '';
        // Fallback when upgraded via Web UI .sh from v1.1.4 whose root helper supports `mount` but not `automount-reconcile` yet
        if (/unknown storage helper command/i.test(msg)) {
          for (const item of toMount) {
            try {
              const mRes = await this.runner.runHelper(
                ['mount', item.part.path, item.mountFolder, item.part.rawFsType, item.accessMode, serviceUser],
                this.envForHelper()
              );
              mounted.push(mRes.stdout.trim() || path.join(getMountBaseDir(), item.mountFolder));
            } catch {
              // ignore individual failure
            }
          }
        }
      }

      return { mounted, repaired };
    })().finally(() => {
      this.reconcileInFlight = null;
    });

    return this.reconcileInFlight;
  }

  public async ejectDisk(diskName: string): Promise<StorageInventory> {
    const disk = this.getDiskOrThrow(diskName);
    this.assertNotSystemDisk(disk, 'eject');
    if (!disk.removable && disk.transport !== 'usb') {
      throw new Error(`Disk ${disk.path} is an internal non-removable drive and cannot be USB-ejected.`);
    }
    for (const part of disk.partitions) {
      if (part.uuid) {
        this.manuallyUnmountedUuids.add(part.uuid.toLowerCase());
      }
    }
    await this.runner.runHelper(['eject', disk.path], this.envForHelper());
    return this.getInventory();
  }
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

export function buildDrivesOverviewPayload(
  inventory: StorageInventory | null,
  fallback: {
    storageRoot: string;
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
  }
): DrivesOverviewPayload {
  const items: DriveOverviewItem[] = [];
  const countedMountPoints = new Set<string>();
  let formattedTotalBytes = 0;
  let formattedUsedBytes = 0;
  let formattedFreeBytes = 0;

  for (const disk of inventory?.disks || []) {
    if (disk.partitions.length > 0) {
      for (const part of disk.partitions) {
        if (part.rawFsType === 'swap' || part.fsType === 'swap') {
          continue;
        }
        if (part.isFormatted) {
          const hasMountedSizes = part.mounted && part.totalBytes > 0;
          const totalBytes = hasMountedSizes ? part.totalBytes : part.sizeBytes;
          const usedBytes = hasMountedSizes ? part.usedBytes : 0;
          const freeBytes = hasMountedSizes ? part.freeBytes : part.sizeBytes;

          items.push({
            kind: 'partition',
            id: part.path,
            diskName: disk.name,
            diskPath: disk.path,
            partName: part.name,
            partPath: part.path,
            label: part.label || part.name,
            model: disk.model,
            fsType: part.fsType || part.rawFsType || 'unknown',
            sizeBytes: part.sizeBytes,
            totalBytes,
            usedBytes,
            freeBytes,
            mounted: part.mounted,
            mountPoint: part.mountPoint || '',
            diskId: part.diskId,
            isFormatted: true,
            isSystemDisk: disk.isSystemDisk,
            isSystemPartition: part.isSystemPartition,
            deviceTypeLabel: disk.deviceTypeLabel,
            readOnly: part.readOnly,
          });

          const mpKey = part.mounted && part.mountPoint ? part.mountPoint : null;
          if (!mpKey || !countedMountPoints.has(mpKey)) {
            if (mpKey) countedMountPoints.add(mpKey);
            formattedTotalBytes += totalBytes;
            formattedUsedBytes += usedBytes;
            formattedFreeBytes += freeBytes;
          }
        } else {
          items.push({
            kind: 'partition',
            id: part.path,
            diskName: disk.name,
            diskPath: disk.path,
            partName: part.name,
            partPath: part.path,
            label: part.label || part.name,
            model: disk.model,
            fsType: 'unformatted',
            sizeBytes: part.sizeBytes,
            totalBytes: part.sizeBytes,
            usedBytes: 0,
            freeBytes: 0,
            mounted: false,
            mountPoint: '',
            diskId: null,
            isFormatted: false,
            isSystemDisk: disk.isSystemDisk,
            isSystemPartition: part.isSystemPartition,
            deviceTypeLabel: disk.deviceTypeLabel,
            readOnly: part.readOnly,
          });
        }
      }
    } else if (disk.sizeBytes > 0 && disk.isUnpartitioned) {
      items.push({
        kind: 'disk',
        id: disk.path,
        diskName: disk.name,
        diskPath: disk.path,
        label: disk.model || disk.name,
        model: disk.model,
        fsType: 'unformatted',
        sizeBytes: disk.sizeBytes,
        totalBytes: disk.sizeBytes,
        usedBytes: 0,
        freeBytes: 0,
        mounted: false,
        mountPoint: '',
        diskId: null,
        isFormatted: false,
        isSystemDisk: disk.isSystemDisk,
        isSystemPartition: false,
        deviceTypeLabel: disk.deviceTypeLabel,
        readOnly: false,
      });
    }
  }

  if (!items.some((item) => item.isFormatted)) {
    items.unshift({
      kind: 'partition',
      id: 'system-root',
      diskName: 'system',
      diskPath: fallback.storageRoot,
      label: 'System Storage',
      model: 'Host Volume',
      fsType: 'ext4',
      sizeBytes: fallback.totalBytes,
      totalBytes: fallback.totalBytes,
      usedBytes: fallback.usedBytes,
      freeBytes: fallback.freeBytes,
      mounted: true,
      mountPoint: fallback.storageRoot,
      diskId: null,
      isFormatted: true,
      isSystemDisk: true,
      isSystemPartition: true,
      deviceTypeLabel: 'System',
      readOnly: false,
    });
    formattedTotalBytes = fallback.totalBytes;
    formattedUsedBytes = fallback.usedBytes;
    formattedFreeBytes = fallback.freeBytes;
  }

  const usagePercent =
    formattedTotalBytes > 0 ? Math.round((formattedUsedBytes / formattedTotalBytes) * 1000) / 10 : 0;

  return {
    formattedTotalBytes,
    formattedUsedBytes,
    formattedFreeBytes,
    usagePercent,
    items,
  };
}

