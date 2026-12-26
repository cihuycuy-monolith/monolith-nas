import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MONOLITH_VERSION } from '../config.ts';
import {
  getMonasMasterPackageKey,
  MONAS_ENC_IV_BYTES,
  MONAS_ENC_MAGIC_BYTES,
  MONAS_FORMAT_FLAG_V1,
  MONAS_MAGIC_BYTES,
  validateEncryptedMonasManifest,
  validateMonasManifestStructure,
} from './monasSpec.ts';
import type { MonasEncryptedManifestV1, MonasInstruction, MonasManifestV1 } from './types.ts';

const execFileAsync = promisify(execFile);

export const MONAS_PACKAGE_ALLOWLIST = [
  'VERSION',
  'index.html',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'metadata.json',
  'server.ts',
  'install.sh',
  '.env.example',
  'src',
  'server',
  'public',
  'deploy',
  'scripts',
  'dist',
];

function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hashFileIfExists(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  return sha256Hex(fs.readFileSync(filePath));
}

export interface BuildMonasOptions {
  targetVersion?: string;
  minFromVersion?: string;
  createdAt?: string;
}

export async function buildEncryptedMonasPackage(
  rootDir = process.cwd(),
  options: BuildMonasOptions = {}
): Promise<{ buffer: Buffer; manifest: MonasEncryptedManifestV1; filename: string }> {
  const resolvedRoot = path.resolve(rootDir);
  const targetVersion = (options.targetVersion || MONOLITH_VERSION).trim();
  const createdAt = options.createdAt || new Date().toISOString();

  const entries = MONAS_PACKAGE_ALLOWLIST.filter((entry) => fs.existsSync(path.join(resolvedRoot, entry)));
  if (entries.length === 0) {
    throw new Error('No MONOLITH source files found to package into encrypted .monas archive.');
  }

  const manifest = validateEncryptedMonasManifest({
    format: 'monas',
    formatVersion: 2,
    packageType: 'monolith_encrypted_v1',
    version: targetVersion,
    targetOs: 'debian-13',
    createdAt,
    instructions: [
      'sync_application_tree',
      'install_update_helper',
      'install_storage_helper',
      'install_system_helper',
      'sync_sudoers_policy',
      'update_systemd_unit',
      'build_frontend',
      'restart_service',
    ],
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-enc-build-'));
  const stagingDir = path.join(tmpDir, 'stage');
  const archivePath = path.join(tmpDir, 'payload.tar.gz');

  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    for (const entry of entries) {
      const src = path.join(resolvedRoot, entry);
      const dest = path.join(stagingDir, entry);
      fs.cpSync(src, dest, {
        recursive: true,
        filter: (itemPath) => {
          const base = path.basename(itemPath);
          if (
            base === 'node_modules' ||
            base === 'data' ||
            base === '.git' ||
            base === '.playwright-cli' ||
            base === 'dist-installer' ||
            base.endsWith('.monas') ||
            base.endsWith('.sha256') ||
            base.endsWith('.log')
          ) {
            return false;
          }
          return true;
        },
      });
    }

    fs.writeFileSync(path.join(stagingDir, 'VERSION'), `${targetVersion}\n`, 'utf8');
    fs.writeFileSync(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    await execFileAsync(
      'tar',
      ['-czf', archivePath, '-C', stagingDir, '.'],
      { maxBuffer: 64 * 1024 * 1024 }
    );

    const payloadTarGz = fs.readFileSync(archivePath);
    const iv = crypto.randomBytes(MONAS_ENC_IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', getMonasMasterPackageKey(), iv);
    const encryptedPayload = Buffer.concat([cipher.update(payloadTarGz), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const buffer = Buffer.concat([MONAS_ENC_MAGIC_BYTES, iv, authTag, encryptedPayload]);
    return {
      buffer,
      manifest,
      filename: `Monolith-v${targetVersion}.monas`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function buildMonasPackage(
  rootDir = process.cwd(),
  options: BuildMonasOptions = {}
): Promise<{ buffer: Buffer; manifest: MonasManifestV1; filename: string }> {
  const resolvedRoot = path.resolve(rootDir);
  const targetVersion = (options.targetVersion || MONOLITH_VERSION).trim();
  const minFromVersion = (options.minFromVersion || '1.1.7').trim();
  const createdAt = options.createdAt || new Date().toISOString();

  const entries = MONAS_PACKAGE_ALLOWLIST.filter((entry) => fs.existsSync(path.join(resolvedRoot, entry)));
  if (entries.length === 0) {
    throw new Error('No MONOLITH source files found to package into .monas archive.');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-monas-build-'));
  const archivePath = path.join(tmpDir, 'payload.tar.gz');

  try {
    await execFileAsync(
      'tar',
      [
        '--exclude=node_modules',
        '--exclude=data',
        '--exclude=.git',
        '--exclude=.playwright-cli',
        '--exclude=dist-installer',
        '--exclude=*.monas',
        '--exclude=*.sha256',
        '--exclude=*.log',
        '-czf',
        archivePath,
        '-C',
        resolvedRoot,
        ...entries,
      ],
      { maxBuffer: 64 * 1024 * 1024 }
    );

    const payloadTarGz = fs.readFileSync(archivePath);
    const payloadSha256 = sha256Hex(payloadTarGz);

    const storageHelperSha = hashFileIfExists(path.join(resolvedRoot, 'deploy', 'monolith-storage-helper'));
    const systemHelperSha = hashFileIfExists(path.join(resolvedRoot, 'deploy', 'monolith-system-helper'));
    const updateHelperSha = hashFileIfExists(path.join(resolvedRoot, 'deploy', 'monolith-update-helper'));

    const instructions: MonasInstruction[] = [{ op: 'sync_application_tree' }];
    if (updateHelperSha) {
      instructions.push({
        op: 'install_update_helper',
        target: 'deploy/monolith-update-helper',
        sha256: updateHelperSha,
        mode: '0750',
      });
    }
    if (storageHelperSha) {
      instructions.push({
        op: 'install_storage_helper',
        target: 'deploy/monolith-storage-helper',
        sha256: storageHelperSha,
        mode: '0750',
      });
    }
    if (systemHelperSha) {
      instructions.push({
        op: 'install_system_helper',
        target: 'deploy/monolith-system-helper',
        sha256: systemHelperSha,
        mode: '0750',
      });
    }
    instructions.push(
      { op: 'sync_sudoers_policy', mode: '0440' },
      { op: 'update_systemd_unit', mode: '0644' },
      { op: 'build_frontend' },
      { op: 'restart_service' }
    );

    const manifest = validateMonasManifestStructure({
      format: 'monas',
      formatVersion: 1,
      targetOs: 'debian-13',
      minFromVersion,
      targetVersion,
      createdAt,
      payloadSha256,
      instructions,
    });

    const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
    const lenBuf = Buffer.alloc(5);
    lenBuf[0] = MONAS_FORMAT_FLAG_V1;
    lenBuf.writeUInt32BE(manifestBuf.length, 1);

    const buffer = Buffer.concat([MONAS_MAGIC_BYTES, lenBuf, manifestBuf, payloadTarGz]);
    return {
      buffer,
      manifest,
      filename: `Monolith-v${targetVersion}.monas`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
