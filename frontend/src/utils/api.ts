import type { SafeUser, SystemMaintenanceStatus, SystemUpdateStatus } from '../types/monolith';
import { diagnoseUploadError } from './uploadHelper';

let currentCsrfToken: string | null = null;

export function setApiCsrfToken(token: string | null) {
  currentCsrfToken = token;
}

export function getApiCsrfToken(): string | null {
  return currentCsrfToken;
}

export class ApiError extends Error {
  public status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'MONOLITH');
  if (currentCsrfToken) {
    headers.set('X-CSRF-Token', currentCsrfToken);
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'include',
  });

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();

  if (!res.ok) {
    const message = typeof data === 'object' && data && 'error' in data ? String(data.error) : `Request failed (${res.status})`;
    throw new ApiError(message, res.status);
  }

  return data as T;
}

export async function ensureUploadDirectories(params: {
  scope: 'personal' | 'disk';
  diskId?: string;
  parentPath: string;
  dirs: string[];
}): Promise<{ created: string[]; failed: Array<{ path: string; reason: string }> }> {
  if (params.dirs.length === 0) {
    return { created: [], failed: [] };
  }
  return apiRequest<{ ok: boolean; created: string[]; failed: Array<{ path: string; reason: string }> }>(
    '/api/files/ensure-dirs',
    {
      method: 'POST',
      body: JSON.stringify(params),
    }
  );
}

export function uploadSingleFileWithProgress(params: {
  url: string;
  file: File;
  relativePath: string;
  onBytesProgress: (loadedBytes: number) => void;
  onRegisterAbort?: (abortFn: () => void) => void;
}): Promise<{ uploaded: Array<{ name: string; relPath?: string; sizeBytes: number }>; warning?: string | null }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', params.url, true);
    xhr.timeout = 0;
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'MONOLITH');
    if (currentCsrfToken) {
      xhr.setRequestHeader('X-CSRF-Token', currentCsrfToken);
    }

    params.onRegisterAbort?.(() => xhr.abort());

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        params.onBytesProgress(Math.min(params.file.size, event.loaded));
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) {
          params.onBytesProgress(params.file.size);
          resolve(parsed);
        } else {
          reject(new Error(diagnoseUploadError(xhr.status, xhr.responseText || '', navigator.onLine)));
        }
      } catch {
        reject(new Error(diagnoseUploadError(xhr.status, xhr.responseText || '', navigator.onLine)));
      }
    };

    xhr.onerror = () => {
      reject(new Error(diagnoseUploadError(0, '', navigator.onLine)));
    };

    xhr.onabort = () => {
      reject(new Error('Upload cancelled by user.'));
    };

    const formData = new FormData();
    formData.append('relativePath', params.relativePath);
    if (typeof params.file.lastModified === 'number' && params.file.lastModified > 0) {
      formData.append('lastModified', String(params.file.lastModified));
    }
    formData.append('files', params.file);
    xhr.send(formData);
  });
}

export function getFileStreamUrl(params: {
  scope: 'personal' | 'disk';
  diskId?: string;
  relPath: string;
  ownerUserId?: string;
  download?: boolean;
}): string {
  const qs = new URLSearchParams({
    scope: params.scope,
    path: params.relPath,
  });
  if (params.diskId) qs.set('diskId', params.diskId);
  if (params.ownerUserId) qs.set('ownerUserId', params.ownerUserId);
  if (params.download) qs.set('download', '1');
  return `/api/files/download?${qs.toString()}`;
}

export async function uploadUserAvatar(target: 'me' | string, file: File): Promise<SafeUser> {
  const fd = new FormData();
  fd.append('avatar', file);
  const endpoint = target === 'me' ? '/api/users/me/avatar' : `/api/users/${encodeURIComponent(target)}/avatar`;
  const res = await apiRequest<{ user: SafeUser }>(endpoint, {
    method: 'POST',
    body: fd,
  });
  return res.user;
}

export async function deleteUserAvatar(target: 'me' | string): Promise<SafeUser> {
  const endpoint = target === 'me' ? '/api/users/me/avatar' : `/api/users/${encodeURIComponent(target)}/avatar`;
  const res = await apiRequest<{ user: SafeUser }>(endpoint, {
    method: 'DELETE',
  });
  return res.user;
}

export async function updateMyProfile(displayName: string): Promise<SafeUser> {
  const res = await apiRequest<{ user: SafeUser }>('/api/users/me/profile', {
    method: 'PATCH',
    body: JSON.stringify({ displayName }),
  });
  return res.user;
}

export async function downloadVerifiedFile(url: string, filename: string): Promise<void> {
  const res = await fetch(url, { credentials: 'include' });
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}).`);
  }
  if (contentType.includes('text/html')) {
    throw new Error('Received an HTML page instead of the installer package. Please download from an authenticated browser session.');
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
}

export interface SystemUpdateResponse {
  ok: boolean;
  applied: boolean;
  restarting: boolean;
  rebooting?: boolean;
  progress?: number;
  version: string;
  message: string;
}

export async function getSystemUpdateStatus(): Promise<SystemUpdateStatus> {
  return apiRequest<SystemUpdateStatus>('/api/system/update-status');
}

export async function verifySystemUpdatePassword(password: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>('/api/system/update/verify-password', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export function uploadSystemUpdate(
  file: File,
  password: string,
  onUploadProgress?: (percent: number) => void
): Promise<SystemUpdateResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/system/update', true);
    xhr.timeout = 0;
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'MONOLITH');
    if (currentCsrfToken) {
      xhr.setRequestHeader('X-CSRF-Token', currentCsrfToken);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0 && onUploadProgress) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        onUploadProgress(pct);
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as SystemUpdateResponse);
        } else {
          const msg =
            parsed && typeof parsed === 'object' && 'error' in parsed
              ? String(parsed.error)
              : `Update failed (${xhr.status}).`;
          reject(new ApiError(msg, xhr.status));
        }
      } catch {
        reject(new ApiError(`Update failed (${xhr.status}).`, xhr.status));
      }
    };

    xhr.onerror = () => {
      reject(new ApiError('Network connection lost while uploading update package.', 0));
    };

    const formData = new FormData();
    formData.append('password', password);
    formData.append('installer', file);
    xhr.send(formData);
  });
}

export interface MaintenanceStartResponse {
  ok: boolean;
  started: boolean;
  action: 'reset' | 'uninstall';
  status: SystemMaintenanceStatus;
}

export async function getSystemMaintenanceStatus(): Promise<SystemMaintenanceStatus> {
  return apiRequest<SystemMaintenanceStatus>('/api/system/maintenance-status');
}

export async function startSystemReset(password: string): Promise<MaintenanceStartResponse> {
  return apiRequest<MaintenanceStartResponse>('/api/system/reset', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export async function startCleanUninstall(
  password: string,
  confirmText: string
): Promise<MaintenanceStartResponse> {
  return apiRequest<MaintenanceStartResponse>('/api/system/uninstall', {
    method: 'POST',
    body: JSON.stringify({ password, confirmText }),
  });
}


