import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const INSTALLER_ALLOWLIST = [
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
];

let cachedInstaller: Buffer | null = null;

function getExistingAllowlist(rootDir: string): string[] {
  return INSTALLER_ALLOWLIST.filter((entry) => fs.existsSync(path.join(rootDir, entry)));
}

async function buildDebianTarball(rootDir = process.cwd()): Promise<Buffer> {
  const entries = getExistingAllowlist(rootDir);
  if (entries.length === 0) {
    throw new Error('No MONOLITH source files found to package.');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-pkg-'));
  const archivePath = path.join(tmpDir, 'monolith-nas.tar.gz');

  try {
    await execFileAsync(
      'tar',
      [
        '--exclude=node_modules',
        '--exclude=data',
        '--exclude=.git',
        '--exclude=.playwright-cli',
        '--exclude=dist',
        '--exclude=dist-installer',
        '--exclude=*.monas',
        '--exclude=*.sha256',
        '--exclude=*.log',
        '-czf',
        archivePath,
        '-C',
        rootDir,
        ...entries,
      ],
      { maxBuffer: 64 * 1024 * 1024 }
    );

    return fs.readFileSync(archivePath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function buildSelfExtractingInstaller(rootDir = process.cwd()): Promise<Buffer> {
  if (cachedInstaller && process.env.NODE_ENV === 'production') {
    return cachedInstaller;
  }

  const tarball = await buildDebianTarball(rootDir);
  const b64 = tarball.toString('base64');
  const wrappedB64 = b64.match(/.{1,76}/g)?.join('\n') || '';

  const header = `#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# MONOLITH NAS — Self-Extracting Debian 13 Minimal Installer
# ==============================================================================

if [[ "\${EUID}" -ne 0 ]]; then
  echo "[MONOLITH ERROR] Please run as root: sudo bash \$0" >&2
  exit 1
fi

for cmd in base64 tar gzip awk; do
  if ! command -v "\${cmd}" >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq coreutils tar gzip gawk
    break
  fi
done

EXTRACT_DIR="\$(mktemp -d /tmp/monolith-installer.XXXXXX)"
cleanup() {
  rm -rf "\${EXTRACT_DIR}"
}
trap cleanup EXIT

echo "[MONOLITH] Extracting MONOLITH NAS Debian package..."
awk '/^__MONOLITH_ARCHIVE_BELOW__$/ {found=1; next} found {print}' "\$0" \\
  | base64 -d \\
  | tar -xz -C "\${EXTRACT_DIR}"

echo "[MONOLITH] Running Debian installer..."
bash "\${EXTRACT_DIR}/install.sh" "\$@"
exit \$?

__MONOLITH_ARCHIVE_BELOW__
`;

  const installerBuffer = Buffer.from(`${header}${wrappedB64}\n`, 'utf8');
  cachedInstaller = installerBuffer;
  return installerBuffer;
}
