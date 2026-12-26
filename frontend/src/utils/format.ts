import type { DeviceEnvironment } from '../types/monolith';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, exp);
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}

export function formatRate(bytesPerSec: number): string {
  return `${formatBytes(Math.max(0, bytesPerSec))}/s`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function formatRelativeDate(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  const diffMs = Date.now() - date.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function detectDeviceMode(params: {
  width: number;
  coarsePointer?: boolean;
  override?: 'auto' | 'desktop' | 'tablet' | 'mobile';
}): DeviceEnvironment {
  if (params.override && params.override !== 'auto') {
    return params.override;
  }
  if (params.width < 768) return 'mobile';
  if (params.width < 1200) return 'tablet';
  if (params.coarsePointer && params.width <= 1366) return 'tablet';
  return 'desktop';
}

export function getBreadcrumbs(relPath: string): Array<{ label: string; path: string }> {
  const cleaned = relPath.replace(/^\/+|\/+$/g, '');
  if (!cleaned) return [];
  const parts = cleaned.split('/').filter(Boolean);
  return parts.map((part, idx) => ({
    label: part,
    path: parts.slice(0, idx + 1).join('/'),
  }));
}
