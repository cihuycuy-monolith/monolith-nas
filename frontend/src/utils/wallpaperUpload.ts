import type { FileScope, UserPreferences } from '../types/monolith';
import { apiRequest, getFileStreamUrl } from './api';

/** Menjadikan gambar yang tersimpan di NAS sebagai wallpaper pengguna. */
export async function uploadWallpaper(file: {
  scope: FileScope;
  diskId?: string;
  relPath: string;
  ownerUserId?: string;
  name: string;
}): Promise<UserPreferences> {
  const { name, ...location } = file;
  const response = await fetch(getFileStreamUrl(location), { credentials: 'same-origin' });
  if (!response.ok) throw new Error('Failed to read the picture.');
  const form = new FormData();
  form.append('wallpaper', await response.blob(), name);
  const result = await apiRequest<{ preferences: UserPreferences }>('/api/settings/wallpaper', { method: 'POST', body: form });
  return result.preferences;
}
