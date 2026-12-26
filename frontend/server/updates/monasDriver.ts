import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getPowerHelperStatus } from '../systemPowerService.ts';
import {
  assertSafeTarEntries,
  copyUpdateFilesToBackend,
  findUpdateSudoBinary,
  syncHostPrivilegesViaUpdateHelper,
  verifyNoEscapingSymlinks,
} from '../systemUpdater.ts';
import {
  assertUpgradeNotDowngrade,
  getMonasMasterPackageKey,
  inspectMonasHeaderSample,
  MONAS_ENC_HEADER_SIZE,
  MONAS_ENC_IV_BYTES,
  MONAS_ENC_MAGIC_BYTES,
  MONAS_ENC_TAG_BYTES,
  MONAS_ENGINE_ENABLED,
  MONAS_FORMAT_FLAG_V1,
  MONAS_HEADER_SIZE,
  MONAS_MAX_MANIFEST_BYTES,
  validateEncryptedMonasManifest,
  validateMonasManifestStructure,
} from './monasSpec.ts';
import type {
  ApplyPackageOptions,
  MonasContainerFlavor,
  MonasEncryptedManifestV1,
  MonasInstructionType,
  MonasManifestV1,
  UpdateApplyResult,
  UpdatePackageDriver,
  VerifiedUpdateMetadata,
  VerifyPackageOptions,
} from './types.ts';

const execFileAsync = promisify(execFile);

const MANIFEST_MARKER_FILENAME = '.monas-verified-manifest.json';

interface VerifiedManifestRecord {
  flavor: MonasContainerFlavor;
  version: string;
  instructions: MonasInstructionType[];
  legacyManifest?: MonasManifestV1;
  encryptedManifest?: MonasEncryptedManifestV1;
}

function readVerifiedRecordForExtract(extractDir: string): VerifiedManifestRecord {
  const markerPath = path.join(path.dirname(path.resolve(extractDir)), MANIFEST_MARKER_FILENAME);
  if (!fs.existsSync(markerPath)) {
    throw new Error('Unverified .monas extraction directory: verification record is missing.');
  }
  const raw = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as VerifiedManifestRecord;
  if (raw.flavor === 'encrypted_v1' && raw.encryptedManifest) {
    const manifest = validateEncryptedMonasManifest(raw.encryptedManifest);
    const instructions: MonasInstructionType[] = manifest.instructions?.length
      ? manifest.instructions
      : [
          'sync_application_tree',
          'install_update_helper',
          'install_storage_helper',
          'install_system_helper',
          'install_docker_helper',
          'sync_sudoers_policy',
          'update_systemd_unit',
          'build_frontend',
          'restart_service',
        ];
    return {
      flavor: 'encrypted_v1',
      version: manifest.version,
      instructions,
      encryptedManifest: manifest,
    };
  }
  if (raw.flavor === 'legacy_v1' && raw.legacyManifest) {
    const manifest = validateMonasManifestStructure(raw.legacyManifest);
    return {
      flavor: 'legacy_v1',
      version: manifest.targetVersion,
      instructions: manifest.instructions.map((i) => i.op),
      legacyManifest: manifest,
    };
  }
  // Backward compatibility if marker was written directly as MonasManifestV1
  const legacy = validateMonasManifestStructure(raw);
  return {
    flavor: 'legacy_v1',
    version: legacy.targetVersion,
    instructions: legacy.instructions.map((i) => i.op),
    legacyManifest: legacy,
  };
}

async function extractAndVerifyTarPayload(
  payloadBuffer: Buffer,
  extractDir: string
): Promise<string[]> {
  if (payloadBuffer.length < 32 || payloadBuffer[0] !== 0x1f || payloadBuffer[1] !== 0x8b) {
    throw new Error('Invalid .monas payload: expected gzip tar archive.');
  }

  const tmpTarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-monas-tar-'));
  const archivePath = path.join(tmpTarDir, 'payload.tar.gz');

  try {
    fs.writeFileSync(archivePath, payloadBuffer);

    const { stdout: listing } = await execFileAsync('tar', ['-tzf', archivePath], {
      maxBuffer: 32 * 1024 * 1024,
    });
    const entries = listing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    assertSafeTarEntries(entries);

    fs.mkdirSync(extractDir, { recursive: true });
    await execFileAsync('tar', ['-xzf', archivePath, '--no-same-owner', '-C', extractDir], {
      maxBuffer: 32 * 1024 * 1024,
    });

    verifyNoEscapingSymlinks(extractDir);

    for (const required of ['package.json', 'server.ts', 'src', 'server']) {
      if (!fs.existsSync(path.join(extractDir, required))) {
        throw new Error(`Incomplete .monas package: missing '${required}'.`);
      }
    }

    return entries;
  } finally {
    fs.rmSync(tmpTarDir, { recursive: true, force: true });
  }
}

export async function parseAndVerifyMonasPackage(
  packagePath: string,
  extractDir: string,
  options: VerifyPackageOptions = {}
): Promise<{
  metadata: VerifiedUpdateMetadata;
  flavor: MonasContainerFlavor;
  manifest?: MonasManifestV1;
  encryptedManifest?: MonasEncryptedManifestV1;
}> {
  const flavor = inspectMonasHeaderSample(packagePath);

  const stat = fs.statSync(packagePath);
  if (!stat.isFile()) {
    throw new Error('Invalid .monas package: expected a regular file.');
  }

  options.onProgress?.(15, 'decrypting', 'Inspecting and verifying .monas container...');
  const fileBuf = fs.readFileSync(packagePath);

  if (flavor === 'encrypted_v1') {
    if (fileBuf.length < MONAS_ENC_HEADER_SIZE + 32) {
      throw new Error('Invalid encrypted .monas package: file is too small or truncated.');
    }

    const ivStart = MONAS_ENC_MAGIC_BYTES.length;
    const tagStart = ivStart + MONAS_ENC_IV_BYTES;
    const payloadStart = tagStart + MONAS_ENC_TAG_BYTES;

    const iv = fileBuf.subarray(ivStart, tagStart);
    const authTag = fileBuf.subarray(tagStart, payloadStart);
    const encryptedPayload = fileBuf.subarray(payloadStart);

    let decryptedTarGz: Buffer;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', getMonasMasterPackageKey(), iv);
      decipher.setAuthTag(authTag);
      decryptedTarGz = Buffer.concat([decipher.update(encryptedPayload), decipher.final()]);
    } catch {
      throw new Error('Invalid or corrupted encrypted .monas package: AES-256-GCM decryption failed.');
    }

    options.onProgress?.(25, 'validating', 'Extracting decrypted payload and validating manifest.json...');
    const entries = await extractAndVerifyTarPayload(decryptedTarGz, extractDir);

    const manifestPath = path.join(extractDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error('Invalid encrypted .monas package: missing manifest.json inside decrypted archive.');
    }
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      throw new Error('Invalid encrypted .monas package: corrupted manifest.json.');
    }

    const encryptedManifest = validateEncryptedMonasManifest(rawManifest);
    assertUpgradeNotDowngrade(encryptedManifest.version, options.currentVersion);

    options.onProgress?.(35, 'validated', `Package v${encryptedManifest.version} verified.`);

    const markerPath = path.join(path.dirname(path.resolve(extractDir)), MANIFEST_MARKER_FILENAME);
    const record: VerifiedManifestRecord = {
      flavor: 'encrypted_v1',
      version: encryptedManifest.version,
      instructions: encryptedManifest.instructions?.length
        ? encryptedManifest.instructions
        : [
            'sync_application_tree',
            'install_update_helper',
            'install_storage_helper',
            'install_system_helper',
            'install_docker_helper',
            'sync_sudoers_policy',
            'update_systemd_unit',
            'build_frontend',
            'restart_service',
          ],
      encryptedManifest,
    };
    fs.writeFileSync(markerPath, JSON.stringify(record), 'utf8');

    return {
      flavor: 'encrypted_v1',
      encryptedManifest,
      metadata: {
        format: 'monas',
        containerFlavor: 'encrypted_v1',
        version: encryptedManifest.version,
        entriesCount: entries.length,
      },
    };
  }

  // Legacy v1.1.7 MONAS container compatibility path
  if (fileBuf.length < MONAS_HEADER_SIZE + 32) {
    throw new Error('Invalid .monas package: file is too small or incomplete.');
  }
  if (fileBuf[7] !== MONAS_FORMAT_FLAG_V1) {
    throw new Error(`Unsupported .monas container format flag (0x${fileBuf[7].toString(16)}).`);
  }

  const manifestLen = fileBuf.readUInt32BE(8);
  if (manifestLen < 16 || manifestLen > MONAS_MAX_MANIFEST_BYTES || MONAS_HEADER_SIZE + manifestLen >= fileBuf.length) {
    throw new Error('Invalid .monas package: manifest header bounds are invalid.');
  }

  let parsedManifestRaw: unknown;
  try {
    parsedManifestRaw = JSON.parse(
      fileBuf.subarray(MONAS_HEADER_SIZE, MONAS_HEADER_SIZE + manifestLen).toString('utf8')
    );
  } catch {
    throw new Error('Invalid .monas package: corrupted JSON manifest.');
  }

  const manifest = validateMonasManifestStructure(parsedManifestRaw);
  assertUpgradeNotDowngrade(manifest.targetVersion, options.currentVersion);

  const payloadBuffer = fileBuf.subarray(MONAS_HEADER_SIZE + manifestLen);
  const actualPayloadSha = crypto.createHash('sha256').update(payloadBuffer).digest();
  const expectedPayloadSha = Buffer.from(manifest.payloadSha256, 'hex');
  if (
    actualPayloadSha.length !== expectedPayloadSha.length ||
    !crypto.timingSafeEqual(actualPayloadSha, expectedPayloadSha)
  ) {
    throw new Error('Invalid .monas package: payload integrity check failed.');
  }

  options.onProgress?.(25, 'validating', `Extracting verified MONAS v${manifest.targetVersion} package...`);
  const entries = await extractAndVerifyTarPayload(payloadBuffer, extractDir);

  const resolvedExtract = path.resolve(extractDir);
  for (const instr of manifest.instructions) {
    if (instr.target) {
      const targetPath = path.resolve(resolvedExtract, instr.target);
      if (targetPath !== resolvedExtract && !targetPath.startsWith(resolvedExtract + path.sep)) {
        throw new Error(`Unsafe instruction target outside package: ${instr.target}`);
      }
      if (!fs.existsSync(targetPath)) {
        throw new Error(`Missing target declared in .monas manifest: ${instr.target}`);
      }
      const st = fs.lstatSync(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Invalid target file type in .monas package: ${instr.target}`);
      }
      if (instr.sha256) {
        const actualFileSha = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest();
        const expectedFileSha = Buffer.from(instr.sha256.toLowerCase(), 'hex');
        if (
          actualFileSha.length !== expectedFileSha.length ||
          !crypto.timingSafeEqual(actualFileSha, expectedFileSha)
        ) {
          throw new Error(`Integrity verification failed for ${instr.target} inside .monas package.`);
        }
      }
    }
  }

  options.onProgress?.(35, 'validated', `Package v${manifest.targetVersion} verified.`);

  const markerPath = path.join(path.dirname(resolvedExtract), MANIFEST_MARKER_FILENAME);
  const record: VerifiedManifestRecord = {
    flavor: 'legacy_v1',
    version: manifest.targetVersion,
    instructions: manifest.instructions.map((i) => i.op),
    legacyManifest: manifest,
  };
  fs.writeFileSync(markerPath, JSON.stringify(record), 'utf8');

  return {
    flavor: 'legacy_v1',
    manifest,
    metadata: {
      format: 'monas',
      containerFlavor: 'legacy_v1',
      version: manifest.targetVersion,
      entriesCount: entries.length,
    },
  };
}

function updateVersionFilesOnDisk(
  version: string,
  resolvedBackend: string,
  testRootfsDir?: string
): void {
  const candidateTargets: string[] = [path.join(resolvedBackend, 'VERSION')];
  if (process.env.MONOLITH_VERSION_FILE?.trim()) {
    candidateTargets.push(process.env.MONOLITH_VERSION_FILE.trim());
  }
  if (testRootfsDir) {
    candidateTargets.push(path.join(path.resolve(testRootfsDir), 'opt', 'monolith', 'VERSION'));
  } else if (resolvedBackend === '/opt/monolith-nas/backend') {
    candidateTargets.push('/opt/monolith/VERSION', '/opt/monolith-nas/VERSION');
  }

  for (const target of candidateTargets) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `${version}\n`, 'utf8');
    } catch {
      // Unwritable root-owned /opt/monolith/VERSION is updated via sudo -n monolith-update-helper below
    }
  }
}

export async function applyMonasPackage(
  extractDir: string,
  targetBackendDir: string,
  targetFrontendDir: string | null,
  options: ApplyPackageOptions = {}
): Promise<UpdateApplyResult> {
  const record = readVerifiedRecordForExtract(extractDir);
  const resolvedBackend = path.resolve(targetBackendDir);
  const ops = new Set<MonasInstructionType>(record.instructions);
  if (!ops.has('sync_application_tree')) {
    throw new Error('Invalid .monas package: missing sync_application_tree instruction.');
  }

  const version = record.version;
  options.onProgress?.(50, 'applying', `Applying MONOLITH NAS v${version} files...`);

  copyUpdateFilesToBackend(extractDir, resolvedBackend);
  updateVersionFilesOnDisk(version, resolvedBackend, options.testRootfsDir);

  options.onProgress?.(65, 'privileges', 'Synchronizing host system helpers and sudoers policy...');

  const needsHelperSync =
    ops.has('install_update_helper') ||
    ops.has('install_storage_helper') ||
    ops.has('install_system_helper') ||
    ops.has('install_docker_helper') ||
    ops.has('sync_sudoers_policy') ||
    ops.has('update_systemd_unit');

  const privResult = needsHelperSync
    ? await syncHostPrivilegesViaUpdateHelper(resolvedBackend, {
        syncHostPrivileges: options.syncHostPrivileges,
        testRootfsDir: options.testRootfsDir,
        syncSystemd: ops.has('update_systemd_unit'),
      })
    : { synced: false };

  try {
    const logDir = fs.existsSync(path.resolve(resolvedBackend, '..', 'logs'))
      ? path.resolve(resolvedBackend, '..', 'logs')
      : path.join(resolvedBackend, 'data', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(
      path.join(logDir, 'update.log'),
      `[${new Date().toISOString()}] Applied MONOLITH NAS v${version} (.monas ${record.flavor}) to ${resolvedBackend}${privResult.synced ? ' (helpers synced via sudo -n)' : ''}\n`,
      'utf8'
    );
  } catch {
    // non-fatal
  }

  const skipBuild = Boolean(options.skipNpmBuild || process.env.MONOLITH_UPDATE_SKIP_BUILD === '1');
  if (ops.has('build_frontend') && !skipBuild) {
    options.onProgress?.(85, 'building', `Building MONOLITH NAS v${version} interface bundle...`);
    await execFileAsync('npm', ['install', '--legacy-peer-deps', '--no-audit', '--no-fund'], {
      cwd: resolvedBackend,
      maxBuffer: 32 * 1024 * 1024,
    });
    await execFileAsync('npm', ['run', 'build'], {
      cwd: resolvedBackend,
      maxBuffer: 32 * 1024 * 1024,
    });
  } else {
    options.onProgress?.(85, 'finalizing', `Finalizing MONOLITH NAS v${version} update...`);
  }

  const builtDist = path.join(resolvedBackend, 'dist');
  if (targetFrontendDir && fs.existsSync(builtDist)) {
    const resolvedFrontend = path.resolve(targetFrontendDir);
    fs.rmSync(resolvedFrontend, { recursive: true, force: true });
    fs.cpSync(builtDist, resolvedFrontend, { recursive: true, force: true });
  }

  const powerStatus = options.testRootfsDir
    ? getPowerHelperStatus(
        path.join(options.testRootfsDir, 'usr', 'local', 'sbin', 'monolith-system-helper'),
        path.join(options.testRootfsDir, 'etc', 'sudoers.d', 'monolith-storage')
      )
    : getPowerHelperStatus();

  return {
    version,
    helperSynced: privResult.synced,
    powerHelperReady: powerStatus.systemPowerReady,
    ...(privResult.note ? { helperNote: privResult.note } : {}),
  };
}

export async function triggerMonasServiceRestart(): Promise<boolean> {
  const helperPath = process.env.MONOLITH_UPDATE_HELPER_PATH?.trim() || '/usr/local/sbin/monolith-update-helper';
  const sudoBin = findUpdateSudoBinary();
  if (!sudoBin || !path.isAbsolute(helperPath) || !fs.existsSync(helperPath)) {
    return false;
  }
  try {
    await execFileAsync(sudoBin, ['-n', helperPath, 'restart-service'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export const monasPackageDriver: UpdatePackageDriver = {
  id: 'monas',
  extension: '.monas',
  active: MONAS_ENGINE_ENABLED,

  async verifyPackage(
    packagePath: string,
    extractDir: string,
    options?: VerifyPackageOptions
  ): Promise<VerifiedUpdateMetadata> {
    const { metadata } = await parseAndVerifyMonasPackage(packagePath, extractDir, options);
    return metadata;
  },

  async applyPackage(
    extractDir: string,
    targetBackendDir: string,
    targetFrontendDir: string | null,
    options: ApplyPackageOptions = {}
  ): Promise<UpdateApplyResult> {
    return applyMonasPackage(extractDir, targetBackendDir, targetFrontendDir, options);
  },
};
