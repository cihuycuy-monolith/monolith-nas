import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { FileScope } from '../../types/monolith';
import { apiRequest } from '../../utils/api';

interface Share {
  id: string;
  name: string;
  relPath: string;
  readOnly: boolean;
  guest: boolean;
}

interface ShareStatus {
  shares: Share[];
  username: string;
  passwordSet: boolean;
  running: boolean;
  address: string;
}

interface ShareDialogProps {
  scope: FileScope;
  diskId?: string;
  /** Folder to share; empty when the chosen file sits at the top of the location. */
  folderPath: string;
  folderName: string;
  /** Set when the dialog was opened from a file: its whole folder gets shared. */
  fileName?: string;
  onClose: () => void;
}

const inputClass =
  'w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-accent';

export const ShareDialog: React.FC<ShareDialogProps> = ({ scope, diskId, folderPath, folderName, fileName, onClose }) => {
  const { t } = useI18n();
  const [status, setStatus] = useState<ShareStatus | null>(null);
  const [name, setName] = useState(folderName);
  const [password, setPassword] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [guest, setGuest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    apiRequest<ShareStatus>('/api/shares')
      .then(setStatus)
      .catch((err: unknown) => setError((err as Error).message));
  }, []);

  const call = async (url: string, method: string, body?: unknown) => {
    setBusy(true);
    setError('');
    try {
      setStatus(await apiRequest<ShareStatus>(url, { method, body: body ? JSON.stringify(body) : undefined }));
      setPassword('');
    } catch (err: unknown) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void call('/api/shares', 'POST', { scope, diskId, path: folderPath, name, password, readOnly, guest });
  };

  const host = status?.address || window.location.hostname;

  return createPortal(
    <div
      className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100"
      onClick={onClose}
    >
      <div
        data-testid="share-dialog"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-full overflow-y-auto monolith-scrollbar rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{t('share.title')}</h3>
          <button type="button" onClick={onClose} aria-label="Close sharing" className="p-1">
            <X className="w-4 h-4" />
          </button>
        </div>

        {!folderPath ? (
          <p className="text-xs">{t('share.needFolder')}</p>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            {fileName && <p className="text-xs">{t('share.fileNote', { file: fileName, folder: folderName })}</p>}
            <label className="block text-xs">
              <span className="block mb-1 text-neutral-500">{t('share.name')}</span>
              <input data-testid="share-name" required value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </label>
            {!guest && (
              <label className="block text-xs">
                <span className="block mb-1 text-neutral-500">
                  {status?.passwordSet ? t('share.passwordKeep') : t('share.password')}
                </span>
                <input
                  data-testid="share-password"
                  type="password"
                  autoComplete="new-password"
                  required={!status?.passwordSet}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={inputClass}
                />
              </label>
            )}
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} className="accent-accent" />
              {t('share.readOnly')}
            </label>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={guest} onChange={(e) => setGuest(e.target.checked)} className="accent-accent" />
              {t('share.guest')}
            </label>
            <div className="flex justify-end">
              <button
                type="submit"
                data-testid="share-submit"
                disabled={busy || !status}
                className="monolith-accent rounded-lg px-4 py-1.5 text-xs font-medium disabled:opacity-40"
              >
                {t('share.submit')}
              </button>
            </div>
          </form>
        )}

        {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}

        {status && status.shares.length > 0 && (
          <div className="space-y-2 border-t border-neutral-200 dark:border-neutral-800 pt-3">
            <p className="text-[11px] text-neutral-500">{t('share.hint', { user: status.username })}</p>
            {status.shares.map((item) => (
              <div key={item.id} data-testid="share-row" className="flex items-center justify-between gap-3 rounded-lg border border-neutral-200 dark:border-neutral-800 px-3 py-2">
                <div className="min-w-0 text-xs select-text">
                  <p className="font-medium truncate">{item.name}</p>
                  <p className="font-mono text-[11px] text-neutral-500 break-all">{`\\\\${host}\\${item.name}`}</p>
                  <p className="font-mono text-[11px] text-neutral-500 break-all">{`smb://${host}/${item.name}`}</p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void call(`/api/shares/${item.id}`, 'DELETE')}
                  className="monolith-btn shrink-0 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1 text-[11px]"
                >
                  {t('share.stop')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};
