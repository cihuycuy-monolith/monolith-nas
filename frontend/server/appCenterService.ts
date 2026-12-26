import AdmZip from 'adm-zip';
import * as yaml from 'js-yaml';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isInstalledInstance, type MonolithPaths } from './config.ts';
import type {
  AppCatalogSourceRecord,
  InstalledAppRecord,
  InstalledAppStatus,
  MonolithDB,
  SafeUser,
} from './db.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_CASAOS_CATALOG_ID = 'casaos-linuxserver';
export const DEFAULT_CASAOS_CATALOG_NAME = 'LinuxServer (CasaOS)';
export const DEFAULT_CASAOS_CATALOG_URL = 'https://casaos-appstore.paodayag.dev/linuxserver.zip';

const MAX_CATALOG_ZIP_BYTES = 45 * 1024 * 1024;
const SLUG_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface CasaOsPortSpec {
  containerPort: string;
  hostPort: string;
  protocol: string;
  description: string;
}

export interface CasaOsVolumeSpec {
  containerPath: string;
  hostPath: string;
  description: string;
}

export interface CasaOsEnvSpec {
  key: string;
  value: string;
  description: string;
}

export interface CasaOsCatalogApp {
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
  defaultPorts: CasaOsPortSpec[];
  defaultVolumes: CasaOsVolumeSpec[];
  defaultEnvs: CasaOsEnvSpec[];
  rawComposeYaml: string;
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

export function validateDockerSlug(raw: string): string {
  const clean = String(raw || '')
    .trim()
    .toLowerCase();
  if (!SLUG_REGEX.test(clean) || clean.includes('..')) {
    throw new Error('Invalid application identifier.');
  }
  return clean;
}

export function slugifyAppName(rawName: string): string {
  const base = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `app-${crypto.randomBytes(3).toString('hex')}`;
}

export function sanitizeHttpUrl(raw: unknown, allowEmpty = false): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    if (allowEmpty) return '';
    throw new Error('Valid http:// or https:// URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid URL format.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  return parsed.toString();
}

export function validateWebAppInput(input: {
  name?: unknown;
  targetUrl?: unknown;
  iconUrl?: unknown;
  category?: unknown;
  description?: unknown;
}): {
  name: string;
  targetUrl: string;
  iconUrl: string;
  category: string;
  description: string;
} {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) {
    throw new Error('Application name must be between 1 and 80 characters.');
  }
  const targetUrl = sanitizeHttpUrl(input.targetUrl, false);
  let iconUrl = '';
  if (typeof input.iconUrl === 'string' && input.iconUrl.trim()) {
    iconUrl = sanitizeHttpUrl(input.iconUrl, true);
  }
  const category =
    typeof input.category === 'string' && input.category.trim()
      ? input.category.trim().slice(0, 40)
      : 'Web Apps';
  const description =
    typeof input.description === 'string' ? input.description.trim().slice(0, 300) : '';
  return { name, targetUrl, iconUrl, category, description };
}

function pickLocalizedText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const preferred = obj.en_us ?? obj.en_US ?? obj.en ?? Object.values(obj)[0];
    if (typeof preferred === 'string') return preferred.trim();
  }
  return '';
}

function isZipEntryUnsafe(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return true;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return true;
  const normalized = entryName.replace(/\\/g, '/');
  const segments = normalized.split('/');
  return segments.some((seg) => seg === '..');
}

function parsePortMapping(rawPort: unknown): CasaOsPortSpec | null {
  if (typeof rawPort === 'number' && Number.isFinite(rawPort)) {
    const p = String(Math.trunc(rawPort));
    return { containerPort: p, hostPort: p, protocol: 'tcp', description: '' };
  }
  if (typeof rawPort === 'string') {
    const clean = rawPort.trim();
    if (!clean) return null;
    const [addrPart, protoPart] = clean.split('/');
    const protocol = protoPart === 'udp' ? 'udp' : 'tcp';
    const pieces = addrPart.split(':');
    const containerPort = pieces[pieces.length - 1]?.trim() || '';
    const hostPort = pieces.length >= 2 ? pieces[pieces.length - 2]?.trim() || containerPort : containerPort;
    if (!containerPort) return null;
    return { containerPort, hostPort, protocol, description: '' };
  }
  if (rawPort && typeof rawPort === 'object') {
    const obj = rawPort as Record<string, unknown>;
    const containerPort = String(obj.target ?? obj.container ?? obj.containerPort ?? '').trim();
    const hostPort = String(obj.published ?? obj.host ?? obj.hostPort ?? containerPort).trim();
    const protocol = obj.protocol === 'udp' ? 'udp' : 'tcp';
    const description = pickLocalizedText(obj.description);
    if (!containerPort) return null;
    return { containerPort, hostPort: hostPort || containerPort, protocol, description };
  }
  return null;
}

function parseVolumeMapping(rawVol: unknown): CasaOsVolumeSpec | null {
  if (typeof rawVol === 'string') {
    const clean = rawVol.trim();
    if (!clean) return null;
    const parts = clean.split(':');
    if (parts.length === 1) {
      return { hostPath: '', containerPath: parts[0].trim(), description: '' };
    }
    const hostPath = parts[0].trim();
    const containerPath = parts[1].trim();
    if (!containerPath) return null;
    return { hostPath, containerPath, description: '' };
  }
  if (rawVol && typeof rawVol === 'object') {
    const obj = rawVol as Record<string, unknown>;
    const containerPath = String(obj.target ?? obj.container ?? obj.containerPath ?? '').trim();
    const hostPath = String(obj.source ?? obj.host ?? obj.hostPath ?? '').trim();
    const description = pickLocalizedText(obj.description);
    if (!containerPath) return null;
    return { hostPath, containerPath, description };
  }
  return null;
}

function parseEnvList(rawEnv: unknown): CasaOsEnvSpec[] {
  const out: CasaOsEnvSpec[] = [];
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      if (typeof item === 'string') {
        const eqIdx = item.indexOf('=');
        if (eqIdx > 0) {
          out.push({
            key: item.slice(0, eqIdx).trim(),
            value: item.slice(eqIdx + 1),
            description: '',
          });
        }
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const key = String(obj.container ?? obj.key ?? obj.name ?? '').trim();
        if (key) {
          out.push({
            key,
            value: String(obj.default ?? obj.value ?? ''),
            description: pickLocalizedText(obj.description),
          });
        }
      }
    }
  } else if (rawEnv && typeof rawEnv === 'object') {
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (!k.trim()) continue;
      out.push({
        key: k.trim(),
        value: v === undefined || v === null ? '' : String(v),
        description: '',
      });
    }
  }
  return out;
}

export function parseCasaOsCatalogZip(
  zipBuffer: Buffer,
  sourceId: string,
  sourceName = 'CasaOS'
): CasaOsCatalogApp[] {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    throw new Error('Catalog ZIP archive is empty.');
  }
  if (zipBuffer.length > MAX_CATALOG_ZIP_BYTES) {
    throw new Error('Catalog ZIP archive exceeds 45 MB limit.');
  }

  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries();

  // Security pass: reject any zip-slip / traversal entry
  for (const entry of entries) {
    if (isZipEntryUnsafe(entry.entryName)) {
      throw new Error(`Unsafe ZIP archive path rejected: ${entry.entryName}`);
    }
  }

  const apps: CasaOsCatalogApp[] = [];
  const seenSlugs = new Set<string>();

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const normalized = entry.entryName.replace(/\\/g, '/');
    const baseName = path.posix.basename(normalized).toLowerCase();
    if (baseName !== 'docker-compose.yml' && baseName !== 'docker-compose.yaml') {
      continue;
    }

    const segments = normalized.split('/').filter(Boolean);
    if (segments.length < 2) continue;
    const rawFolderName = segments[segments.length - 2];
    const slug = slugifyAppName(rawFolderName);
    if (!slug || seenSlugs.has(slug)) continue;

    let rawComposeYaml = '';
    let doc: Record<string, unknown> | null = null;
    try {
      rawComposeYaml = entry.getData().toString('utf8');
      const loaded = yaml.load(rawComposeYaml);
      if (!loaded || typeof loaded !== 'object') continue;
      doc = loaded as Record<string, unknown>;
    } catch {
      continue;
    }

    const servicesMap =
      doc.services && typeof doc.services === 'object'
        ? (doc.services as Record<string, Record<string, unknown>>)
        : {};
    const serviceNames = Object.keys(servicesMap);
    if (serviceNames.length === 0) continue;

    const rootMeta =
      doc['x-casaos'] && typeof doc['x-casaos'] === 'object'
        ? (doc['x-casaos'] as Record<string, unknown>)
        : {};
    const mainServiceKey =
      (typeof rootMeta.main === 'string' && servicesMap[rootMeta.main] ? rootMeta.main : serviceNames[0]) ||
      serviceNames[0];
    const mainService = servicesMap[mainServiceKey] || {};
    const serviceMeta =
      mainService['x-casaos'] && typeof mainService['x-casaos'] === 'object'
        ? (mainService['x-casaos'] as Record<string, unknown>)
        : {};

    const name =
      pickLocalizedText(rootMeta.title) ||
      pickLocalizedText(doc.name) ||
      rawFolderName;
    const tagline = pickLocalizedText(rootMeta.tagline) || '';
    const description =
      pickLocalizedText(rootMeta.description) ||
      tagline ||
      `Docker container application (${mainService.image || slug})`;

    let iconUrl = '';
    try {
      iconUrl = sanitizeHttpUrl(rootMeta.icon, true);
    } catch {
      iconUrl = '';
    }

    const category = pickLocalizedText(rootMeta.category) || 'Utilities';
    const developer = pickLocalizedText(rootMeta.developer || rootMeta.author) || 'CasaOS Community';

    const imageStr = typeof mainService.image === 'string' ? mainService.image : '';
    const tagMatch = /:([A-Za-z0-9._-]+)$/.exec(imageStr);
    const version = tagMatch?.[1] || 'latest';

    // Extract ports, volumes, env and merge x-casaos descriptions
    const metaPorts = Array.isArray(serviceMeta.ports) ? serviceMeta.ports : [];
    const portDescMap = new Map<string, string>();
    for (const mp of metaPorts) {
      if (mp && typeof mp === 'object') {
        const obj = mp as Record<string, unknown>;
        const containerKey = String(obj.container ?? '').trim();
        if (containerKey) portDescMap.set(containerKey, pickLocalizedText(obj.description));
      }
    }

    const defaultPorts: CasaOsPortSpec[] = [];
    if (Array.isArray(mainService.ports)) {
      for (const p of mainService.ports) {
        const parsed = parsePortMapping(p);
        if (!parsed) continue;
        parsed.description = parsed.description || portDescMap.get(parsed.containerPort) || '';
        defaultPorts.push(parsed);
      }
    }

    const metaVols = Array.isArray(serviceMeta.volumes) ? serviceMeta.volumes : [];
    const volDescMap = new Map<string, string>();
    for (const mv of metaVols) {
      if (mv && typeof mv === 'object') {
        const obj = mv as Record<string, unknown>;
        const containerKey = String(obj.container ?? '').trim();
        if (containerKey) volDescMap.set(containerKey, pickLocalizedText(obj.description));
      }
    }

    const defaultVolumes: CasaOsVolumeSpec[] = [];
    if (Array.isArray(mainService.volumes)) {
      for (const v of mainService.volumes) {
        const parsed = parseVolumeMapping(v);
        if (!parsed) continue;
        parsed.description = parsed.description || volDescMap.get(parsed.containerPath) || '';
        defaultVolumes.push(parsed);
      }
    }

    const metaEnvs = Array.isArray(serviceMeta.envs) ? serviceMeta.envs : [];
    const envDescMap = new Map<string, string>();
    for (const me of metaEnvs) {
      if (me && typeof me === 'object') {
        const obj = me as Record<string, unknown>;
        const key = String(obj.container ?? '').trim();
        if (key) envDescMap.set(key, pickLocalizedText(obj.description));
      }
    }

    const defaultEnvs = parseEnvList(mainService.environment).map((ev) => ({
      ...ev,
      description: ev.description || envDescMap.get(ev.key) || '',
    }));

    const portMapNum = Number.parseInt(String(rootMeta.port_map ?? ''), 10);
    let webPort: number | null =
      Number.isInteger(portMapNum) && portMapNum > 0 && portMapNum <= 65535 ? portMapNum : null;
    if (!webPort && defaultPorts.length > 0) {
      const firstHostNum = Number.parseInt(defaultPorts[0].hostPort, 10);
      if (Number.isInteger(firstHostNum) && firstHostNum > 0 && firstHostNum <= 65535) {
        webPort = firstHostNum;
      }
    }

    const rawIndex = typeof rootMeta.index === 'string' && rootMeta.index.trim() ? rootMeta.index.trim() : '/';
    const webPath = rawIndex.startsWith('/') ? rawIndex : `/${rawIndex}`;
    const scheme = rootMeta.scheme === 'https' ? 'https' : 'http';

    seenSlugs.add(slug);
    apps.push({
      id: `${sourceId}:${slug}`,
      sourceId,
      sourceName,
      slug,
      name,
      tagline,
      description,
      iconUrl,
      category,
      developer,
      version,
      webPort,
      webPath,
      scheme,
      defaultPorts,
      defaultVolumes,
      defaultEnvs,
      rawComposeYaml,
    });
  }

  apps.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return apps;
}

export function buildCustomizedComposeYaml(
  rawComposeYaml: string,
  slug: string,
  overrides?: {
    ports?: Array<{ containerPort: string; hostPort: string; protocol?: string }>;
    volumes?: Array<{ containerPath: string; hostPath: string }>;
    envs?: Array<{ key: string; value: string }>;
    appsDataRoot?: string;
    webPort?: number | null;
  }
): { composeYaml: string; primaryHostPort: number | null } {
  const safeSlug = validateDockerSlug(slug);
  const loaded = yaml.load(rawComposeYaml);
  if (!loaded || typeof loaded !== 'object') {
    throw new Error('Invalid docker-compose.yml structure.');
  }
  const doc = loaded as Record<string, unknown>;
  const servicesMap =
    doc.services && typeof doc.services === 'object'
      ? (doc.services as Record<string, Record<string, unknown>>)
      : null;
  if (!servicesMap || Object.keys(servicesMap).length === 0) {
    throw new Error('docker-compose.yml must define at least one service.');
  }

  const rootMeta =
    doc['x-casaos'] && typeof doc['x-casaos'] === 'object'
      ? (doc['x-casaos'] as Record<string, unknown>)
      : {};
  const serviceNames = Object.keys(servicesMap);
  const mainKey =
    typeof rootMeta.main === 'string' && servicesMap[rootMeta.main] ? rootMeta.main : serviceNames[0];
  const mainService = { ...servicesMap[mainKey] };
  servicesMap[mainKey] = mainService;

  // Apply custom port mappings if provided
  let primaryHostPort: number | null =
    overrides?.webPort && overrides.webPort > 0 && overrides.webPort <= 65535 ? overrides.webPort : null;

  if (Array.isArray(overrides?.ports) && overrides.ports.length > 0) {
    const cleanPorts: string[] = [];
    for (const p of overrides.ports) {
      const cPort = String(p.containerPort || '').trim();
      const hPort = String(p.hostPort || cPort).trim();
      const proto = p.protocol === 'udp' ? 'udp' : 'tcp';
      if (!/^\d{1,5}$/.test(cPort) || !/^\d{1,5}$/.test(hPort)) {
        throw new Error(`Invalid port number mapping: ${hPort}:${cPort}`);
      }
      const hNum = Number(hPort);
      const cNum = Number(cPort);
      if (hNum < 1 || hNum > 65535 || cNum < 1 || cNum > 65535) {
        throw new Error(`Port out of range: ${hPort}:${cPort}`);
      }
      if (primaryHostPort === null) {
        primaryHostPort = hNum;
      }
      cleanPorts.push(proto === 'udp' ? `${hNum}:${cNum}/udp` : `${hNum}:${cNum}`);
    }
    mainService.ports = cleanPorts;
  } else if (primaryHostPort === null && Array.isArray(mainService.ports) && mainService.ports.length > 0) {
    const parsed = parsePortMapping(mainService.ports[0]);
    const hNum = parsed ? Number.parseInt(parsed.hostPort, 10) : NaN;
    if (Number.isInteger(hNum) && hNum >= 1 && hNum <= 65535) {
      primaryHostPort = hNum;
    }
  }

  // Apply or sanitize volume mappings under appsDataRoot when pointing to /DATA/AppData or blank
  const appDataBase = path.posix.join(
    (overrides?.appsDataRoot || '/opt/monolith-nas/appdata').replace(/\\/g, '/'),
    safeSlug
  );

  const normalizeHostVolumePath = (hostRaw: string, idx: number): string => {
    const trimmed = hostRaw.trim();
    if (trimmed.includes('..') || trimmed.includes('\0')) {
      throw new Error(`Invalid host volume path: ${trimmed}`);
    }
    if (!trimmed || trimmed.startsWith('/DATA/AppData') || trimmed.startsWith('./')) {
      const sub = trimmed.replace(/^\/DATA\/AppData\/[^/]+\/?/, '').replace(/^\.\//, '') || `vol-${idx}`;
      return path.posix.join(appDataBase, sub);
    }
    return trimmed;
  };

  if (Array.isArray(overrides?.volumes) && overrides.volumes.length > 0) {
    const cleanVols: string[] = [];
    overrides.volumes.forEach((v, idx) => {
      const containerPath = String(v.containerPath || '').trim();
      if (!containerPath || containerPath.includes('..') || containerPath.includes('\0')) {
        throw new Error(`Invalid container volume path: ${containerPath}`);
      }
      const hostPath = normalizeHostVolumePath(String(v.hostPath || ''), idx);
      cleanVols.push(`${hostPath}:${containerPath}`);
    });
    mainService.volumes = cleanVols;
  } else if (Array.isArray(mainService.volumes)) {
    mainService.volumes = mainService.volumes.map((rawVol, idx) => {
      const parsed = parseVolumeMapping(rawVol);
      if (!parsed) return rawVol;
      const hostPath = normalizeHostVolumePath(parsed.hostPath, idx);
      return `${hostPath}:${parsed.containerPath}`;
    });
  }

  // Apply environment variables if overridden
  if (Array.isArray(overrides?.envs)) {
    const envRecord: Record<string, string> = {};
    for (const item of overrides.envs) {
      const key = String(item.key || '').trim();
      if (!key) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable key: ${key}`);
      }
      envRecord[key] = String(item.value ?? '');
    }
    mainService.environment = envRecord;
  }

  const composeYaml = yaml.dump(doc, { noRefs: true, lineWidth: 120 });
  return { composeYaml, primaryHostPort };
}

export class AppCenterService {
  private db: MonolithDB;
  private paths: MonolithPaths;
  private catalogsDir: string;
  private appsBase: string;
  private appDataRoot: string;
  private helperPath: string;
  private installJobs = new Map<string, AppInstallJobStatus>();

  constructor(paths: MonolithPaths, db: MonolithDB) {
    this.paths = paths;
    this.db = db;

    const dataDir = path.dirname(paths.dbPath);
    this.catalogsDir = path.join(dataDir, 'app-center-catalogs');
    fs.mkdirSync(this.catalogsDir, { recursive: true });

    const testRoot = process.env.MONOLITH_TEST_ROOTFS?.trim();
    if (process.env.MONOLITH_APPS_BASE?.trim()) {
      this.appsBase = path.resolve(process.env.MONOLITH_APPS_BASE.trim());
    } else if (testRoot) {
      this.appsBase = path.join(testRoot.replace(/\/+$/, ''), 'opt', 'monolith-nas', 'apps');
    } else if (isInstalledInstance(paths)) {
      this.appsBase = '/opt/monolith-nas/apps';
    } else {
      this.appsBase = path.join(dataDir, 'apps');
    }
    fs.mkdirSync(this.appsBase, { recursive: true });

    if (process.env.MONOLITH_APPDATA_ROOT?.trim()) {
      this.appDataRoot = path.resolve(process.env.MONOLITH_APPDATA_ROOT.trim());
    } else if (testRoot) {
      this.appDataRoot = path.join(testRoot.replace(/\/+$/, ''), 'opt', 'monolith-nas', 'appdata');
    } else if (isInstalledInstance(paths)) {
      this.appDataRoot = '/opt/monolith-nas/appdata';
    } else {
      this.appDataRoot = path.join(paths.storageRoot, 'AppData');
    }
    fs.mkdirSync(this.appDataRoot, { recursive: true });

    this.helperPath =
      process.env.MONOLITH_DOCKER_HELPER_PATH?.trim() || '/usr/local/sbin/monolith-docker-helper';

    this.seedDefaultCatalogSource();
  }

  public getAppsBase(): string {
    return this.appsBase;
  }

  public getAppDataRoot(): string {
    return this.appDataRoot;
  }

  public seedDefaultCatalogSource(): AppCatalogSourceRecord {
    const existing = this.db.listCatalogSources();
    const defaultSrc = existing.find((s) => s.id === DEFAULT_CASAOS_CATALOG_ID);
    if (defaultSrc) return defaultSrc;
    return this.db.upsertCatalogSource({
      id: DEFAULT_CASAOS_CATALOG_ID,
      name: DEFAULT_CASAOS_CATALOG_NAME,
      sourceType: 'url',
      sourceUrl: DEFAULT_CASAOS_CATALOG_URL,
      cachePath: path.join(this.catalogsDir, `${DEFAULT_CASAOS_CATALOG_ID}.zip`),
      appsCount: 0,
      lastSyncedAt: null,
    });
  }

  private async runDockerHelper(args: string[]): Promise<string> {
    const isDryRunTest = Boolean(
      process.env.MONOLITH_DOCKER_DRY_RUN === '1' && process.env.MONOLITH_TEST_ROOTFS?.trim()
    );
    const useSudo = !isDryRunTest && process.getuid?.() !== 0;
    const cmd = useSudo ? 'sudo' : this.helperPath;
    const finalArgs = useSudo ? ['-n', this.helperPath, ...args] : args;

    const { stdout } = await execFileAsync(cmd, finalArgs, {
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        MONOLITH_APPS_BASE: this.appsBase,
      },
    });
    return stdout.trim();
  }

  public async checkDockerHealth(): Promise<DockerHealthStatus> {
    const installedOnHost = isInstalledInstance(this.paths);
    const isDryRunTest = Boolean(
      process.env.MONOLITH_DOCKER_DRY_RUN === '1' && process.env.MONOLITH_TEST_ROOTFS?.trim()
    );

    if (isDryRunTest && fs.existsSync(this.helperPath)) {
      try {
        await this.runDockerHelper(['check']);
        return {
          available: true,
          installedOnHost,
          helperReady: true,
          mode: 'dry_run',
          message: 'Docker helper verified in isolated dry-run mode.',
        };
      } catch (err: unknown) {
        return {
          available: false,
          installedOnHost,
          helperReady: false,
          mode: 'dry_run',
          message: (err as Error).message || 'Docker helper check failed.',
        };
      }
    }

    if (installedOnHost) {
      try {
        await this.runDockerHelper(['check']);
        return {
          available: true,
          installedOnHost: true,
          helperReady: true,
          mode: 'debian_helper',
          message: 'Docker Engine active via monolith-docker-helper.',
        };
      } catch (err: unknown) {
        return {
          available: false,
          installedOnHost: true,
          helperReady: false,
          mode: 'debian_helper',
          message:
            (err as Error).message ||
            'Docker Engine or docker-compose plugin unavailable on Debian host.',
        };
      }
    }

    try {
      await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], {
        timeout: 4000,
      });
      return {
        available: true,
        installedOnHost: false,
        helperReady: fs.existsSync(this.helperPath),
        mode: 'local_docker',
        message: 'Local Docker daemon detected.',
      };
    } catch {
      return {
        available: false,
        installedOnHost: false,
        helperReady: false,
        mode: 'preview_inactive',
        message:
          'Docker daemon is not running in this local preview environment. Debian host installs run containers automatically.',
      };
    }
  }

  public listCatalogSources(): AppCatalogSourceRecord[] {
    this.seedDefaultCatalogSource();
    return this.db.listCatalogSources();
  }

  public async addCatalogUrl(name: string, url: string): Promise<AppCatalogSourceRecord> {
    const cleanName = String(name || '').trim().slice(0, 64);
    if (!cleanName) throw new Error('Catalog source name is required.');
    const cleanUrl = sanitizeHttpUrl(url, false);
    const id = `url-${slugifyAppName(cleanName)}-${crypto.randomBytes(2).toString('hex')}`;
    const cachePath = path.join(this.catalogsDir, `${id}.zip`);

    const source = this.db.upsertCatalogSource({
      id,
      name: cleanName,
      sourceType: 'url',
      sourceUrl: cleanUrl,
      cachePath,
      appsCount: 0,
      lastSyncedAt: null,
    });
    return this.syncCatalogSource(source.id);
  }

  public uploadCatalogZip(name: string, zipBuffer: Buffer): { source: AppCatalogSourceRecord; apps: CasaOsCatalogApp[] } {
    const cleanName = String(name || 'Uploaded Catalog').trim().slice(0, 64) || 'Uploaded Catalog';
    const id = `zip-${slugifyAppName(cleanName)}-${crypto.randomBytes(2).toString('hex')}`;
    const apps = parseCasaOsCatalogZip(zipBuffer, id, cleanName);
    const cachePath = path.join(this.catalogsDir, `${id}.zip`);
    fs.writeFileSync(cachePath, zipBuffer);

    const source = this.db.upsertCatalogSource({
      id,
      name: cleanName,
      sourceType: 'zip',
      sourceUrl: '',
      cachePath,
      appsCount: apps.length,
      lastSyncedAt: new Date().toISOString(),
    });
    return { source, apps };
  }

  public async syncCatalogSource(sourceId: string): Promise<AppCatalogSourceRecord> {
    const source = this.db.listCatalogSources().find((s) => s.id === sourceId);
    if (!source) {
      throw new Error('Catalog source not found.');
    }
    if (source.sourceType === 'zip') {
      if (!source.cachePath || !fs.existsSync(source.cachePath)) {
        throw new Error('Uploaded catalog archive file is missing.');
      }
      const buf = fs.readFileSync(source.cachePath);
      const apps = parseCasaOsCatalogZip(buf, source.id, source.name);
      return this.db.upsertCatalogSource({
        ...source,
        appsCount: apps.length,
        lastSyncedAt: new Date().toISOString(),
      });
    }

    const cleanUrl = sanitizeHttpUrl(source.sourceUrl, false);
    const res = await fetch(cleanUrl, {
      signal: AbortSignal.timeout(25_000),
      headers: { Accept: 'application/zip, application/octet-stream, */*' },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch catalog archive (HTTP ${res.status}).`);
    }
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length > MAX_CATALOG_ZIP_BYTES) {
      throw new Error('Downloaded catalog ZIP exceeds 45 MB limit.');
    }
    const apps = parseCasaOsCatalogZip(buf, source.id, source.name);
    const cachePath = source.cachePath || path.join(this.catalogsDir, `${source.id}.zip`);
    fs.writeFileSync(cachePath, buf);

    return this.db.upsertCatalogSource({
      ...source,
      cachePath,
      appsCount: apps.length,
      lastSyncedAt: new Date().toISOString(),
    });
  }

  public deleteCatalogSource(sourceId: string): boolean {
    const source = this.db.listCatalogSources().find((s) => s.id === sourceId);
    if (!source) return false;
    if (source.id === DEFAULT_CASAOS_CATALOG_ID) {
      throw new Error('Default LinuxServer CasaOS catalog cannot be deleted.');
    }
    if (source.cachePath && fs.existsSync(source.cachePath)) {
      fs.rmSync(source.cachePath, { force: true });
    }
    return this.db.deleteCatalogSource(sourceId);
  }

  public async listCatalogApps(autoSyncDefault = false): Promise<{
    sources: AppCatalogSourceRecord[];
    apps: CasaOsCatalogApp[];
    syncError: string | null;
  }> {
    this.seedDefaultCatalogSource();
    let syncError: string | null = null;
    let sources = this.db.listCatalogSources();

    const defaultSource = sources.find((s) => s.id === DEFAULT_CASAOS_CATALOG_ID);
    if (
      autoSyncDefault &&
      defaultSource &&
      (!defaultSource.cachePath || !fs.existsSync(defaultSource.cachePath))
    ) {
      try {
        await this.syncCatalogSource(defaultSource.id);
        sources = this.db.listCatalogSources();
      } catch (err: unknown) {
        syncError = (err as Error).message || 'Unable to sync remote CasaOS catalog.';
      }
    }

    const apps: CasaOsCatalogApp[] = [];
    const seenSlugs = new Set<string>();
    for (const src of sources) {
      if (!src.cachePath || !fs.existsSync(src.cachePath)) continue;
      try {
        const buf = fs.readFileSync(src.cachePath);
        const parsed = parseCasaOsCatalogZip(buf, src.id, src.name);
        for (const item of parsed) {
          if (seenSlugs.has(item.slug)) continue;
          seenSlugs.add(item.slug);
          apps.push(item);
        }
      } catch (err: unknown) {
        syncError = syncError || (err as Error).message || `Failed to read catalog ${src.name}`;
      }
    }

    return { sources, apps, syncError };
  }

  public listInstalledApps(): InstalledAppRecord[] {
    return this.db.listInstalledApps();
  }

  public getInstallJobStatus(jobId: string): AppInstallJobStatus | null {
    return this.installJobs.get(jobId) || null;
  }

  private async runComposeAction(
    action: 'compose-up' | 'compose-stop' | 'compose-restart' | 'compose-down',
    appDir: string
  ): Promise<void> {
    const isDryRunTest = Boolean(
      process.env.MONOLITH_DOCKER_DRY_RUN === '1' && process.env.MONOLITH_TEST_ROOTFS?.trim()
    );
    const installedOnHost = isInstalledInstance(this.paths);

    if (isDryRunTest || installedOnHost) {
      await this.runDockerHelper([action, appDir]);
      return;
    }

    // Local development fallback when running non-installed preview with local Docker CLI
    const dockerCmd =
      action === 'compose-up'
        ? ['compose', '-f', path.join(appDir, 'docker-compose.yml'), 'up', '-d']
        : action === 'compose-stop'
          ? ['compose', '-f', path.join(appDir, 'docker-compose.yml'), 'stop']
          : action === 'compose-restart'
            ? ['compose', '-f', path.join(appDir, 'docker-compose.yml'), 'restart']
            : ['compose', '-f', path.join(appDir, 'docker-compose.yml'), 'down', '--remove-orphans'];

    await execFileAsync('docker', dockerCmd, {
      cwd: appDir,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  }

  public async installDockerApp(
    actorUser: SafeUser,
    payload: {
      slug: string;
      name?: string;
      description?: string;
      iconUrl?: string;
      category?: string;
      rawComposeYaml?: string;
      catalogAppId?: string;
      webPort?: number | null;
      webPath?: string;
      ports?: Array<{ containerPort: string; hostPort: string; protocol?: string }>;
      volumes?: Array<{ containerPath: string; hostPath: string }>;
      envs?: Array<{ key: string; value: string }>;
    }
  ): Promise<{ jobId: string; app: InstalledAppRecord }> {
    const slug = validateDockerSlug(payload.slug);
    let catalogMatch: CasaOsCatalogApp | undefined;
    if (!payload.rawComposeYaml) {
      const { apps } = await this.listCatalogApps(false);
      catalogMatch =
        apps.find((a) => (payload.catalogAppId ? a.id === payload.catalogAppId : a.slug === slug)) ||
        apps.find((a) => a.slug === slug);
    }

    const rawCompose = payload.rawComposeYaml || catalogMatch?.rawComposeYaml;
    if (!rawCompose) {
      throw new Error('Docker Compose manifest for this application was not found.');
    }

    const { composeYaml, primaryHostPort } = buildCustomizedComposeYaml(rawCompose, slug, {
      ports: payload.ports,
      volumes: payload.volumes,
      envs: payload.envs,
      appsDataRoot: this.appDataRoot,
      webPort: payload.webPort ?? catalogMatch?.webPort ?? null,
    });

    const appDir = path.join(this.appsBase, slug);
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'docker-compose.yml'), composeYaml, 'utf8');

    const cleanName = String(payload.name || catalogMatch?.name || slug).trim().slice(0, 80) || slug;
    const cleanDesc = String(payload.description || catalogMatch?.description || '').trim().slice(0, 300);
    let cleanIcon = '';
    try {
      cleanIcon = sanitizeHttpUrl(payload.iconUrl || catalogMatch?.iconUrl || '', true);
    } catch {
      cleanIcon = '';
    }
    const cleanCategory = String(payload.category || catalogMatch?.category || 'Docker').trim().slice(0, 40) || 'Docker';
    const rawWebPath = String(payload.webPath || catalogMatch?.webPath || '/').trim() || '/';
    const webPath = rawWebPath.startsWith('/') ? rawWebPath : `/${rawWebPath}`;
    const appId = `docker:${slug}`;

    const app = this.db.upsertInstalledApp({
      id: appId,
      appType: 'docker',
      slug,
      name: cleanName,
      description: cleanDesc,
      iconUrl: cleanIcon,
      category: cleanCategory,
      targetUrl: '',
      webPort: primaryHostPort,
      webPath,
      composeYaml,
      composeDir: appDir,
      status: 'installing',
      createdByUserId: actorUser.id,
    });

    const jobId = `app-job-${crypto.randomUUID()}`;
    const initialJob: AppInstallJobStatus = {
      jobId,
      appId,
      slug,
      name: cleanName,
      status: 'running',
      progress: 20,
      message: `Preparing container configuration for ${cleanName}...`,
      error: null,
      updatedAt: new Date().toISOString(),
    };
    this.installJobs.set(jobId, initialJob);

    void (async () => {
      try {
        this.installJobs.set(jobId, {
          ...initialJob,
          progress: 50,
          message: `Pulling image and starting ${cleanName} container...`,
          updatedAt: new Date().toISOString(),
        });

        await this.runComposeAction('compose-up', appDir);

        this.db.updateInstalledAppStatus(appId, 'running');
        this.installJobs.set(jobId, {
          ...initialJob,
          status: 'completed',
          progress: 100,
          message: `${cleanName} is running.`,
          error: null,
          updatedAt: new Date().toISOString(),
        });
      } catch (err: unknown) {
        const msg = (err as Error).message || `Failed to start ${cleanName} container.`;
        this.db.updateInstalledAppStatus(appId, 'error');
        this.installJobs.set(jobId, {
          ...initialJob,
          status: 'failed',
          progress: 100,
          message: msg,
          error: msg,
          updatedAt: new Date().toISOString(),
        });
      }
    })();

    return { jobId, app };
  }

  public createCustomWebApp(
    actorUser: SafeUser,
    payload: {
      name?: unknown;
      targetUrl?: unknown;
      iconUrl?: unknown;
      category?: unknown;
      description?: unknown;
    }
  ): InstalledAppRecord {
    const validated = validateWebAppInput(payload);
    let slug = slugifyAppName(validated.name);
    if (this.db.getInstalledAppBySlug('webapp', slug)) {
      slug = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
    }
    const id = `webapp:${slug}`;
    return this.db.upsertInstalledApp({
      id,
      appType: 'webapp',
      slug,
      name: validated.name,
      description: validated.description || validated.targetUrl,
      iconUrl: validated.iconUrl,
      category: validated.category,
      targetUrl: validated.targetUrl,
      webPort: null,
      webPath: '/',
      composeYaml: '',
      composeDir: '',
      status: 'running',
      createdByUserId: actorUser.id,
    });
  }

  public async controlDockerApp(
    id: string,
    action: 'start' | 'stop' | 'restart'
  ): Promise<InstalledAppRecord> {
    const app = this.db.getInstalledApp(id);
    if (!app) {
      throw new Error('Application not found.');
    }
    if (app.appType !== 'docker') {
      throw new Error('Lifecycle actions only apply to Docker applications.');
    }
    const helperCmd =
      action === 'stop' ? 'compose-stop' : action === 'restart' ? 'compose-restart' : 'compose-up';
    await this.runComposeAction(helperCmd, app.composeDir);
    const nextStatus: InstalledAppStatus = action === 'stop' ? 'stopped' : 'running';
    return this.db.updateInstalledAppStatus(app.id, nextStatus)!;
  }

  public async uninstallApp(id: string): Promise<boolean> {
    const app = this.db.getInstalledApp(id);
    if (!app) return false;

    if (app.appType === 'docker' && app.composeDir) {
      try {
        if (fs.existsSync(path.join(app.composeDir, 'docker-compose.yml'))) {
          await this.runComposeAction('compose-down', app.composeDir);
        }
      } catch {
        // Proceed with local app directory & metadata cleanup even if daemon is offline
      }
      if (fs.existsSync(app.composeDir)) {
        fs.rmSync(app.composeDir, { recursive: true, force: true });
      }
    }

    this.db.deleteInstalledApp(app.id);
    this.db.removeAppFromAllUsersDock(app.id);
    return true;
  }
}
