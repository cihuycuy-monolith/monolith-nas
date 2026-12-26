export type PublicErrorContext =
  | 'update_upload'
  | 'update_verify'
  | 'auth'
  | 'shutdown_auth'
  | 'system_busy'
  | 'power'
  | 'maintenance'
  | 'network'
  | 'storage'
  | 'files'
  | 'backup'
  | 'generic';

export const PUBLIC_ERROR_MESSAGES = {
  invalidUpdate: 'File pembaruan tidak didukung atau tidak valid. Silakan unggah file yang sesuai.',
  invalidAdminPassword: 'Kata sandi administrator tidak sesuai. Silakan coba lagi.',
  systemBusy: 'Sistem sedang memproses permintaan sebelumnya. Mohon tunggu sebentar.',
  rateLimited: 'Terlalu banyak percobaan. Mohon tunggu sebentar sebelum mencoba lagi.',
  accessDenied: 'Akses ditolak. Diperlukan hak akses administrator.',
  networkFailed: 'Konfigurasi jaringan tidak valid atau gagal diterapkan.',
  powerFailed: 'Gagal menjalankan perintah daya sistem. Silakan coba lagi.',
  maintenanceFailed: 'Operasi pemeliharaan sistem gagal dijalankan. Silakan coba lagi.',
  backupFailed: 'Proses pencadangan gagal dijalankan. Periksa konfigurasi lalu coba lagi.',
  storageFailed: 'Operasi penyimpanan gagal diproses. Silakan coba lagi.',
  invalidOrigin: 'Permintaan tidak valid atau asal permintaan tidak diizinkan.',
  genericFailed: 'Terjadi kesalahan pada sistem. Silakan coba lagi.',
} as const;

const INTERNAL_LEAK_PATTERNS: RegExp[] = [
  /(?:^|\s)\/(?:opt|usr|etc|run|var|srv|mnt|tmp|bin|sbin|dev|proc|sys|root|home)\/\S+/i,
  /[A-Za-z]:\\[^\s]+/,
  /\b(?:MONOLITH_ENC_V1|MONOLITH_MONAS|AES-256-GCM|scrypt|PBKDF2|yescrypt|shadow|passwd)\b/i,
  /\b(?:sudo|NOPASSWD|sudoers|systemctl|systemd-run|networkctl|nmcli|ifup|ifdown|nginx\s+-t|monolith-system-helper|monolith-update-helper|monolith-storage-helper|monolith-network-helper|monolith-backup-helper)\b/i,
  /\b(?:Anti-downgrade|manifest\.json|payloadSha256|containerFlavor|encrypted_v1|legacy_v1|tar\s+-|exit\s+\d+|ENOENT|EACCES|EPERM|ECONNREFUSED|SQLITE_|TypeError:|ReferenceError:|SyntaxError:)\b/i,
  /\bat\s+[A-Za-z0-9_$.<>]+\s*\([^)]+\)/,
  /\.(?:ts|js|sh|monas|sock|db|service|timer)\b/i,
];

export function containsInternalLeak(message: string): boolean {
  const clean = String(message || '').trim();
  if (!clean) return false;
  return INTERNAL_LEAK_PATTERNS.some((re) => re.test(clean));
}

function extractRawMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message?: unknown }).message || '');
  }
  return '';
}

function extractStatusCode(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'statusCode' in err) {
    const code = Number((err as { statusCode?: unknown }).statusCode);
    if (Number.isInteger(code) && code >= 400 && code <= 599) {
      return code;
    }
  }
  return undefined;
}

export function sanitizePublicError(
  err: unknown,
  context: PublicErrorContext = 'generic',
  explicitStatus?: number
): { status: number; message: string } {
  const raw = extractRawMessage(err).trim();
  const statusHint = explicitStatus || extractStatusCode(err) || 400;
  const lower = raw.toLowerCase();

  if (raw) {
    console.error(`[MONOLITH:${context}]`, raw);
  }

  if (statusHint === 429) {
    return { status: 429, message: PUBLIC_ERROR_MESSAGES.rateLimited };
  }

  if (context === 'system_busy' || statusHint === 409) {
    if (
      context === 'system_busy' ||
      lower.includes('already in progress') ||
      lower.includes('already running') ||
      lower.includes('sedang memproses')
    ) {
      return { status: 409, message: PUBLIC_ERROR_MESSAGES.systemBusy };
    }
  }

  if (context === 'update_upload') {
    if (
      statusHint === 401 ||
      lower.includes('invalid administrator password') ||
      lower.includes('master administrator password') ||
      lower.includes('password is required') ||
      lower.includes('kata sandi')
    ) {
      return {
        status: statusHint === 400 ? 400 : 401,
        message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword,
      };
    }
    if (statusHint === 403 || lower.includes('master administrator privileges')) {
      return { status: 403, message: PUBLIC_ERROR_MESSAGES.accessDenied };
    }
    return { status: statusHint === 409 ? 409 : 400, message: PUBLIC_ERROR_MESSAGES.invalidUpdate };
  }

  if (context === 'update_verify') {
    if (statusHint === 403) {
      return { status: 403, message: PUBLIC_ERROR_MESSAGES.accessDenied };
    }
    return {
      status: statusHint === 400 ? 400 : 401,
      message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword,
    };
  }

  if (context === 'shutdown_auth') {
    if (
      lower.includes('root account') ||
      lower.includes('system/root') ||
      statusHint === 403
    ) {
      return {
        status: 403,
        message: 'Akun root tidak diizinkan. Gunakan akun pengguna Linux non-root yang valid.',
      };
    }
    if (
      statusHint === 401 ||
      lower.includes('incorrect password') ||
      lower.includes('authentication') ||
      lower.includes('does not exist') ||
      lower.includes('password is required') ||
      lower.includes('invalid characters in password') ||
      lower.includes('username is required') ||
      lower.includes('username format')
    ) {
      return {
        status: statusHint === 400 ? 400 : 401,
        message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword,
      };
    }
    return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.powerFailed };
  }

  if (context === 'maintenance') {
    if (statusHint === 401 || lower.includes('invalid master administrator password')) {
      return { status: 401, message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword };
    }
    if (lower.includes('master administrator password is required')) {
      return { status: 400, message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword };
    }
    if (lower.includes('type uninstall')) {
      return { status: 400, message: 'Ketik UNINSTALL dengan huruf kapital untuk melanjutkan.' };
    }
    if (statusHint === 403) {
      return { status: 403, message: PUBLIC_ERROR_MESSAGES.accessDenied };
    }
    if (statusHint === 409 || lower.includes('already in progress')) {
      return { status: 409, message: PUBLIC_ERROR_MESSAGES.systemBusy };
    }
    return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.maintenanceFailed };
  }

  if (context === 'auth') {
    if (
      statusHint === 401 ||
      lower.includes('invalid username or password') ||
      lower.includes('current password is incorrect')
    ) {
      return { status: 401, message: PUBLIC_ERROR_MESSAGES.invalidAdminPassword };
    }
    if (containsInternalLeak(raw)) {
      return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.genericFailed };
    }
    return { status: statusHint, message: raw || PUBLIC_ERROR_MESSAGES.genericFailed };
  }

  if (context === 'power') {
    return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.powerFailed };
  }

  if (context === 'network') {
    if (!raw || containsInternalLeak(raw) || raw.length > 140) {
      return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.networkFailed };
    }
    return { status: statusHint, message: raw };
  }

  if (context === 'backup') {
    if (!raw || containsInternalLeak(raw) || raw.length > 160) {
      return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.backupFailed };
    }
    return { status: statusHint, message: raw };
  }

  if (context === 'storage') {
    if (!raw || containsInternalLeak(raw) || raw.length > 160) {
      return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.storageFailed };
    }
    return { status: statusHint, message: raw };
  }

  if (!raw || containsInternalLeak(raw) || raw.length > 160) {
    return { status: statusHint, message: PUBLIC_ERROR_MESSAGES.genericFailed };
  }
  return { status: statusHint, message: raw };
}
