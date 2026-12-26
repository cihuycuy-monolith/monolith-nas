import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MONOLITH_VERSION } from '../config.ts';
import type {
  MonasContainerFlavor,
  MonasEncryptedManifestV1,
  MonasInstruction,
  MonasInstructionType,
  MonasManifestV1,
  UpdateStatusSnapshot,
} from './types.ts';

/**
 * MONAS Package Specification (MONOLITH NAS v1.1.8)
 *
 * 1) Encrypted Closed Format (MONOLITH_ENC_V1, starting v1.1.8+):
 *    [Magic Header: "MONOLITH_ENC_V1\0" (16 bytes)]
 *    + [IV (12 bytes)]
 *    + [AuthTag (16 bytes)]
 *    + [AES-256-GCM Encrypted tar.gz Payload]
 *
 * 2) Legacy Structured Format (MONAS\0\x01, v1.1.7 transition compatibility):
 *    [Magic: "MONAS\0\x01" (7 bytes)] + [Flag 0x00 (1 byte)] + [Manifest Len uint32BE] + [Manifest JSON] + [tar.gz]
 *
 * Shell scripts (`#!`), native OS executables (ELF/PE), and raw tar/gzip/zip archives are strictly rejected.
 */
export const MONAS_ENGINE_ENABLED = true;

export const MONAS_ENC_MAGIC_BYTES = Buffer.from('MONOLITH_ENC_V1\0', 'ascii'); // 16 bytes
export const MONAS_ENC_IV_BYTES = 12;
export const MONAS_ENC_TAG_BYTES = 16;
export const MONAS_ENC_HEADER_SIZE =
  MONAS_ENC_MAGIC_BYTES.length + MONAS_ENC_IV_BYTES + MONAS_ENC_TAG_BYTES; // 44 bytes

export const MONAS_MAGIC_BYTES = Buffer.from([0x4d, 0x4f, 0x4e, 0x41, 0x53, 0x00, 0x01]); // "MONAS\0\x01"
export const MONAS_FORMAT_FLAG_V1 = 0x00;
export const MONAS_HEADER_SIZE = MONAS_MAGIC_BYTES.length + 1 + 4; // 12 bytes
export const MONAS_MAX_MANIFEST_BYTES = 1024 * 1024; // 1 MB

const DEFAULT_VERSION_FILE_CANDIDATES = ['/opt/monolith/VERSION', '/opt/monolith-nas/VERSION'];
const DEFAULT_UPDATE_STATUS_FILE = '/tmp/monolith-update-status.json';

const INTERNAL_MASTER_PACKAGE_SEED = 'MONOLITH-NAS::AES-256-GCM::MASTER-PACKAGE-KEY::v1.1.8::TRIXIE';

export function getMonasMasterPackageKey(): Buffer {
  return crypto.createHash('sha256').update(INTERNAL_MASTER_PACKAGE_SEED, 'utf8').digest();
}

export const ALLOWED_MONAS_INSTRUCTION_OPS = new Set<MonasInstructionType>([
  'sync_application_tree',
  'install_system_helper',
  'install_storage_helper',
  'install_update_helper',
  'install_docker_helper',
  'sync_sudoers_policy',
  'update_systemd_unit',
  'build_frontend',
  'restart_service',
]);

const ALLOWED_INSTRUCTION_KEYS = new Set(['op', 'target', 'sha256', 'mode']);

const FORBIDDEN_CONTAINER_HEADERS = [
  Buffer.from('#!'), // POSIX shell / script shebang
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // Linux ELF executable
  Buffer.from('MZ'), // PE executable
  Buffer.from([0x1f, 0x8b]), // Raw gzip / tar.gz archive
  Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP archive
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), // 7-Zip archive
];

export class MonasNotActivatedError extends Error {
  public readonly statusCode = 400;

  constructor(message = 'MONAS (.monas) engine is unavailable.') {
    super(message);
    this.name = 'MonasNotActivatedError';
  }
}

export class LegacyShUpdateUnsupportedError extends Error {
  public readonly statusCode = 400;

  constructor(
    message = 'System Update from MONOLITH NAS v1.1.7 onwards accepts .monas packages only. Shell (.sh) files are restricted to initial installation.'
  ) {
    super(message);
    this.name = 'LegacyShUpdateUnsupportedError';
  }
}

export class UnsupportedUpdatePackageError extends Error {
  public readonly statusCode = 400;

  constructor(message = 'Please upload a valid .monas update package file.') {
    super(message);
    this.name = 'UnsupportedUpdatePackageError';
  }
}

export function isMonasFilename(filename: string): boolean {
  return path.extname(String(filename || '').trim()).toLowerCase() === '.monas';
}

export function isShFilename(filename: string): boolean {
  return path.extname(String(filename || '').trim()).toLowerCase() === '.sh';
}

export function compareSemver(a: string, b: string): number {
  const ma = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(a || '').trim());
  const mb = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(b || '').trim());
  if (!ma || !mb) {
    throw new Error(`Invalid semantic version comparison: "${a}" vs "${b}".`);
  }
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

export function readCurrentInstalledVersion(overrideVersion?: string): string {
  if (overrideVersion && /^\d+\.\d+\.\d+$/.test(overrideVersion.trim())) {
    return overrideVersion.trim();
  }
  const envVersionFile = process.env.MONOLITH_VERSION_FILE?.trim();
  const candidates = envVersionFile
    ? [envVersionFile]
    : [...DEFAULT_VERSION_FILE_CANDIDATES];

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf8').trim();
        if (/^\d+\.\d+\.\d+$/.test(raw)) {
          return raw;
        }
      }
    } catch {
      // try next candidate
    }
  }
  return MONOLITH_VERSION;
}

export function assertUpgradeNotDowngrade(targetVersion: string, currentVersion?: string): string {
  const activeVersion = readCurrentInstalledVersion(currentVersion);
  if (compareSemver(targetVersion, activeVersion) <= 0) {
    throw new Error(
      `Anti-downgrade rejection: package version v${targetVersion} must be newer than installed version v${activeVersion}.`
    );
  }
  return activeVersion;
}

export function getUpdateStatusFilePath(): string {
  return process.env.MONOLITH_UPDATE_STATUS_FILE?.trim() || DEFAULT_UPDATE_STATUS_FILE;
}

export function writeUpdateStatusSnapshot(
  partial: Omit<UpdateStatusSnapshot, 'updatedAt'> & { updatedAt?: string }
): UpdateStatusSnapshot {
  const snapshot: UpdateStatusSnapshot = {
    status: partial.status,
    phase: partial.phase,
    progress: Math.max(0, Math.min(100, Math.round(partial.progress))),
    ...(partial.targetVersion ? { targetVersion: partial.targetVersion } : {}),
    message: partial.message,
    ...(partial.rebooting !== undefined ? { rebooting: partial.rebooting } : {}),
    error: partial.error ?? null,
    updatedAt: partial.updatedAt || new Date().toISOString(),
  };

  const targetFile = getUpdateStatusFilePath();
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${targetFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o644 });
  fs.renameSync(tmpFile, targetFile);
  return snapshot;
}

export function readUpdateStatusSnapshot(): UpdateStatusSnapshot {
  const targetFile = getUpdateStatusFilePath();
  try {
    if (fs.existsSync(targetFile)) {
      const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8')) as Partial<UpdateStatusSnapshot>;
      if (parsed && typeof parsed.progress === 'number' && typeof parsed.status === 'string') {
        return {
          status:
            parsed.status === 'running' || parsed.status === 'completed' || parsed.status === 'failed'
              ? parsed.status
              : 'idle',
          phase: String(parsed.phase || 'idle'),
          progress: Math.max(0, Math.min(100, Math.round(parsed.progress))),
          ...(parsed.targetVersion ? { targetVersion: String(parsed.targetVersion) } : {}),
          message: String(parsed.message || ''),
          ...(parsed.rebooting !== undefined ? { rebooting: Boolean(parsed.rebooting) } : {}),
          error: parsed.error ? String(parsed.error) : null,
          updatedAt: String(parsed.updatedAt || new Date().toISOString()),
        };
      }
    }
  } catch {
    // ignore corrupt or transient status file
  }
  return {
    status: 'idle',
    phase: 'idle',
    progress: 0,
    message: '',
    error: null,
    updatedAt: new Date().toISOString(),
  };
}

export function assertNonExecutableMonasContainer(headerBytes: Buffer): MonasContainerFlavor {
  for (const sig of FORBIDDEN_CONTAINER_HEADERS) {
    if (headerBytes.length >= sig.length && headerBytes.subarray(0, sig.length).equals(sig)) {
      throw new Error(
        'Invalid .monas container: shell scripts, raw archives, and native OS executables are strictly forbidden in .monas packages.'
      );
    }
  }

  if (
    headerBytes.length >= MONAS_ENC_MAGIC_BYTES.length &&
    headerBytes.subarray(0, MONAS_ENC_MAGIC_BYTES.length).equals(MONAS_ENC_MAGIC_BYTES)
  ) {
    return 'encrypted_v1';
  }

  if (
    headerBytes.length >= MONAS_MAGIC_BYTES.length &&
    headerBytes.subarray(0, MONAS_MAGIC_BYTES.length).equals(MONAS_MAGIC_BYTES)
  ) {
    return 'legacy_v1';
  }

  throw new Error(
    'Invalid .monas container header: expected MONOLITH encrypted MONOLITH_ENC_V1 or structured MONAS v1 signature.'
  );
}

function validateMonasInstruction(rawItem: unknown, idx: number): MonasInstruction {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
    throw new Error(`Invalid .monas instruction at index ${idx}.`);
  }
  const obj = rawItem as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_INSTRUCTION_KEYS.has(key)) {
      throw new Error(`Forbidden field '${key}' in .monas manifest instruction ${idx}.`);
    }
  }
  const op = obj.op;
  if (typeof op !== 'string' || !ALLOWED_MONAS_INSTRUCTION_OPS.has(op as MonasInstructionType)) {
    throw new Error(`Forbidden or unknown .monas instruction op '${String(op)}'.`);
  }
  if (obj.target !== undefined) {
    if (typeof obj.target !== 'string' || !obj.target || obj.target.startsWith('/') || obj.target.includes('\0')) {
      throw new Error(`Invalid .monas instruction target at index ${idx}.`);
    }
    const segs = obj.target.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..')) {
      throw new Error(`Unsafe traversal target in .monas instruction ${idx}.`);
    }
  }
  if (obj.sha256 !== undefined) {
    if (typeof obj.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(obj.sha256)) {
      throw new Error(`Invalid .monas instruction SHA-256 digest at index ${idx}.`);
    }
  }
  if (obj.mode !== undefined) {
    if (typeof obj.mode !== 'string' || !/^0?[0-7]{3}$/.test(obj.mode)) {
      throw new Error(`Invalid file mode in .monas instruction ${idx}.`);
    }
  }
  return obj as unknown as MonasInstruction;
}

export function validateMonasManifestStructure(raw: unknown): MonasManifestV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid .monas manifest: expected structured object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== 'monas' || obj.formatVersion !== 1) {
    throw new Error('Unsupported .monas manifest version.');
  }
  if (obj.targetOs !== 'debian-13') {
    throw new Error('Invalid .monas target OS: MONOLITH NAS supports Debian 13 only.');
  }
  if (typeof obj.minFromVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(obj.minFromVersion)) {
    throw new Error('Invalid .monas minFromVersion.');
  }
  if (typeof obj.targetVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(obj.targetVersion)) {
    throw new Error('Invalid .monas target version.');
  }
  if (typeof obj.createdAt !== 'string' || Number.isNaN(Date.parse(obj.createdAt))) {
    throw new Error('Invalid .monas createdAt timestamp.');
  }
  if (typeof obj.payloadSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(obj.payloadSha256)) {
    throw new Error('Invalid .monas payload SHA-256 digest.');
  }
  if (!Array.isArray(obj.instructions) || obj.instructions.length === 0) {
    throw new Error('Invalid .monas manifest: instructions list cannot be empty.');
  }
  const instructions = obj.instructions.map((item, idx) => validateMonasInstruction(item, idx));
  if (!instructions.some((item) => item.op === 'sync_application_tree')) {
    throw new Error('Invalid .monas manifest: sync_application_tree instruction is required.');
  }
  return {
    format: 'monas',
    formatVersion: 1,
    targetOs: 'debian-13',
    minFromVersion: obj.minFromVersion,
    targetVersion: obj.targetVersion,
    createdAt: obj.createdAt,
    payloadSha256: obj.payloadSha256.toLowerCase(),
    instructions,
  };
}

export function validateEncryptedMonasManifest(raw: unknown): MonasEncryptedManifestV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid .monas package: manifest.json must be a structured JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== undefined && obj.format !== 'monas') {
    throw new Error('Invalid .monas manifest.json format field.');
  }
  if (obj.targetOs !== undefined && obj.targetOs !== 'debian-13') {
    throw new Error('Invalid .monas target OS: MONOLITH NAS supports Debian 13 only.');
  }
  if (typeof obj.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(obj.version.trim())) {
    throw new Error('Invalid .monas manifest.json version.');
  }
  const instructions: MonasInstructionType[] = [];
  if (obj.instructions !== undefined) {
    if (!Array.isArray(obj.instructions) || obj.instructions.length === 0) {
      throw new Error('Invalid .monas manifest.json instructions array.');
    }
    for (const op of obj.instructions) {
      if (typeof op !== 'string' || !ALLOWED_MONAS_INSTRUCTION_OPS.has(op as MonasInstructionType)) {
        throw new Error(`Forbidden .monas instruction op '${String(op)}' in manifest.json.`);
      }
      instructions.push(op as MonasInstructionType);
    }
  }
  return {
    format: 'monas',
    formatVersion: 2,
    packageType: 'monolith_encrypted_v1',
    version: obj.version.trim(),
    targetOs: 'debian-13',
    createdAt: typeof obj.createdAt === 'string' && !Number.isNaN(Date.parse(obj.createdAt))
      ? obj.createdAt
      : new Date().toISOString(),
    ...(instructions.length > 0 ? { instructions } : {}),
  };
}

export function inspectMonasHeaderSample(filePath: string): MonasContainerFlavor {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(MONAS_ENC_MAGIC_BYTES.length);
    const bytesRead = fs.readSync(fd, buf, 0, MONAS_ENC_MAGIC_BYTES.length, 0);
    return assertNonExecutableMonasContainer(buf.subarray(0, bytesRead));
  } finally {
    fs.closeSync(fd);
  }
}
