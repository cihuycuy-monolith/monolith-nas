import React, { useState } from 'react';
import { ArrowRight, Download, Eye, EyeOff, Lock, Server, ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { SafeUser } from '../types/monolith';
import { apiRequest, downloadVerifiedFile } from '../utils/api';

interface AuthGateProps {
  mode: 'setup' | 'login';
  systemName: string;
  installerVersion?: string;
  installerDownloadAvailable?: boolean;
  onAuthenticated: (payload: { user: SafeUser; csrfToken: string; systemName: string; language?: string }) => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({
  mode,
  systemName,
  installerVersion = '1.3.0',
  installerDownloadAvailable = false,
  onAuthenticated,
}) => {
  const { t } = useI18n();
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [nasName, setNasName] = useState(systemName || 'MONOLITH');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [downloadingInstaller, setDownloadingInstaller] = useState(false);
  const [error, setError] = useState('');

  const monasPackageFilename = `Monolith-v${installerVersion || '1.3.0'}.monas`;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      if (mode === 'setup') {
        const res = await apiRequest<{ user: SafeUser; csrfToken: string; systemName: string; language?: string }>('/api/auth/setup', {
          method: 'POST',
          body: JSON.stringify({
            username: username.trim(),
            displayName: displayName.trim() || username.trim(),
            systemName: nasName.trim() || 'MONOLITH',
            password,
            confirmPassword,
          }),
        });
        onAuthenticated(res);
      } else {
        const res = await apiRequest<{ user: SafeUser; csrfToken: string; systemName: string; language?: string }>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            username: username.trim(),
            password,
          }),
        });
        onAuthenticated(res);
      }
    } catch (err: unknown) {
      setError((err as Error).message || 'Authentication failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative flex min-h-screen w-full items-center justify-center bg-neutral-100 dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 p-4 sm:p-8 overflow-y-auto">
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-cover bg-center opacity-20 dark:opacity-35"
        style={{
          backgroundImage: 'url(/src/assets/images/wallpaper_monolith_obsidian_1796896584750.jpg)',
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-gradient-to-b from-white/75 via-white/85 to-neutral-200/90 dark:from-neutral-950/75 dark:via-neutral-950/85 dark:to-black/95"
      />

      <div className="relative z-10 w-full max-w-md space-y-3">
        {installerDownloadAvailable && (
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-neutral-900/90 monolith-glass px-4 py-3 shadow-lg">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-neutral-950 dark:text-white truncate">
                {t('auth.installerTitle')}
              </p>
              <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
                {monasPackageFilename}
              </p>
            </div>
            <button
              type="button"
              disabled={downloadingInstaller}
              data-testid="setup-download-installer"
              onClick={() => {
                setError('');
                setDownloadingInstaller(true);
                downloadVerifiedFile('/download/monolith-nas-update.monas', monasPackageFilename)
                  .catch((err: Error) => setError(err.message))
                  .finally(() => setDownloadingInstaller(false));
              }}
              className="shrink-0 inline-flex items-center gap-1.5 rounded-xl bg-neutral-950 dark:bg-white px-3.5 py-2 text-xs font-semibold text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{downloadingInstaller ? t('auth.preparing') : t('auth.downloadSh')}</span>
            </button>
          </div>
        )}

        <main className="w-full rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-neutral-900/90 monolith-glass p-7 sm:p-9 shadow-2xl">
        <div className="flex items-center gap-3 mb-7">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-neutral-950 dark:bg-white text-white dark:text-neutral-950">
            {mode === 'setup' ? <ShieldCheck className="w-5 h-5" /> : <Server className="w-5 h-5" />}
          </div>
          <div>
            <p className="text-xs font-medium tracking-wider text-neutral-500 dark:text-neutral-400">
              {systemName || 'MONOLITH'} OS
            </p>
            <h1 className="text-xl font-semibold tracking-tight text-neutral-950 dark:text-white">
              {mode === 'setup' ? t('auth.setupTitle') : t('auth.loginTitle')}
            </h1>
          </div>
        </div>

        <p className="text-sm leading-relaxed text-neutral-600 dark:text-neutral-400 mb-6">
          {mode === 'setup' ? t('auth.setupDesc') : t('auth.loginDesc')}
        </p>

        {error && (
          <div
            role="alert"
            className="mb-5 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-800 px-4 py-3 text-sm text-neutral-900 dark:text-neutral-100"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'setup' && (
            <div>
              <label htmlFor="nas-name" className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                {t('auth.serverName')}
              </label>
              <input
                id="nas-name"
                type="text"
                value={nasName}
                onChange={(e) => setNasName(e.target.value)}
                placeholder="MONOLITH"
                maxLength={48}
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3.5 py-2.5 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
              />
            </div>
          )}

          <div>
            <label htmlFor="auth-username" className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
              {mode === 'setup' ? t('auth.adminUsername') : t('auth.username')}
            </label>
            <input
              id="auth-username"
              type="text"
              required
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={mode === 'setup' ? 'admin' : 'username'}
              className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3.5 py-2.5 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
            />
          </div>

          {mode === 'setup' && (
            <div>
              <label htmlFor="auth-display" className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                {t('auth.displayNameOpt')}
              </label>
              <input
                id="auth-display"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t('auth.displayNamePlaceholder')}
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3.5 py-2.5 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
              />
            </div>
          )}

          <div>
            <label htmlFor="auth-password" className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
              {t('auth.password')}
            </label>
            <div className="relative">
              <input
                id="auth-password"
                type={showPassword ? 'text' : 'password'}
                required
                minLength={8}
                autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'setup' ? t('auth.minChars') : t('auth.enterPassword')}
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 pl-3.5 pr-10 py-2.5 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
              />
              <button
                type="button"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {mode === 'setup' && (
            <div>
              <label htmlFor="auth-confirm" className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                {t('auth.confirmPassword')}
              </label>
              <input
                id="auth-confirm"
                type={showPassword ? 'text' : 'password'}
                required
                minLength={8}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder={t('auth.reenterPassword')}
                className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3.5 py-2.5 text-sm text-neutral-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-neutral-950 dark:bg-white py-2.5 px-4 text-sm font-semibold text-white dark:text-neutral-950 transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Lock className="w-4 h-4" />
            <span>
              {loading
                ? mode === 'setup'
                  ? t('auth.initializing')
                  : t('auth.signingIn')
                : mode === 'setup'
                  ? t('auth.createAdmin')
                  : t('auth.signIn')}
            </span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </form>
      </main>
      </div>
    </div>
  );
};
