import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Lock, RotateCcw, Trash2, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { SystemMaintenanceStatus } from '../../types/monolith';
import {
  getSystemMaintenanceStatus,
  startCleanUninstall,
  startSystemReset,
} from '../../utils/api';

type MaintenanceMode = 'reset' | 'uninstall';
type ModalStage = 'confirm' | 'locked';

export const SystemMaintenanceSection: React.FC = () => {
  const { t } = useI18n();
  const [activeMode, setActiveMode] = useState<MaintenanceMode | null>(null);
  const [stage, setStage] = useState<ModalStage>('confirm');
  const [password, setPassword] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [authError, setAuthError] = useState('');
  const [liveStatus, setLiveStatus] = useState<SystemMaintenanceStatus | null>(null);

  const logsEndRef = useRef<HTMLDivElement>(null);

  const isLocked = activeMode !== null && stage === 'locked';

  const openModal = (mode: MaintenanceMode) => {
    setActiveMode(mode);
    setStage('confirm');
    setPassword('');
    setConfirmText('');
    setAuthError('');
    setLiveStatus(null);
  };

  const closeConfirmModal = () => {
    if (isLocked || submitting) return;
    setActiveMode(null);
    setPassword('');
    setConfirmText('');
    setAuthError('');
  };

  // Block Escape key strictly while in locked Stage 2; allow Escape in Stage 1 unless submitting
  useEffect(() => {
    if (!activeMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (stage === 'locked' || submitting) {
          e.preventDefault();
          e.stopPropagation();
        } else {
          setActiveMode(null);
          setPassword('');
          setConfirmText('');
          setAuthError('');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeMode, stage, submitting]);

  // Poll backend maintenance status in locked Stage 2
  useEffect(() => {
    if (!isLocked) return;
    let active = true;
    let reconnectTimer: number | null = null;
    let offlineObserved = false;

    const poll = async () => {
      try {
        const snap = await getSystemMaintenanceStatus();
        if (!active) return;
        setLiveStatus(snap);
        if (snap.status === 'completed' && snap.progress >= 100) {
          window.clearInterval(pollTimer);
          if (activeMode === 'reset' && reconnectTimer === null) {
            reconnectTimer = window.setInterval(async () => {
              try {
                const res = await fetch('/api/health');
                if (res.ok) {
                  const data = (await res.json()) as { setupRequired?: boolean };
                  if (offlineObserved && data.setupRequired) {
                    if (reconnectTimer !== null) window.clearInterval(reconnectTimer);
                    window.location.reload();
                  }
                } else {
                  offlineObserved = true;
                }
              } catch {
                offlineObserved = true;
              }
            }, 2000);
          }
        }
      } catch {
        offlineObserved = true;
      }
    };

    void poll();
    const pollTimer = window.setInterval(() => {
      void poll();
    }, 250);

    return () => {
      active = false;
      window.clearInterval(pollTimer);
      if (reconnectTimer !== null) {
        window.clearInterval(reconnectTimer);
      }
    };
  }, [isLocked, activeMode]);

  useEffect(() => {
    if (isLocked) {
      logsEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [isLocked, liveStatus?.logs.length]);

  const handleSubmitConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeMode || submitting) return;

    setAuthError('');
    if (!password) {
      setAuthError('Master Administrator password is required.');
      return;
    }
    if (activeMode === 'uninstall' && confirmText.trim() !== 'UNINSTALL') {
      setAuthError('Please type UNINSTALL in uppercase to confirm Clean Uninstall.');
      return;
    }

    setSubmitting(true);
    try {
      const res =
        activeMode === 'reset'
          ? await startSystemReset(password)
          : await startCleanUninstall(password, confirmText.trim());
      setPassword('');
      setConfirmText('');
      setLiveStatus(res.status);
      setStage('locked');
    } catch (err: unknown) {
      setAuthError((err as Error).message || 'Kata sandi administrator tidak sesuai. Silakan coba lagi.');
    } finally {
      setSubmitting(false);
    }
  };

  const pct = Math.max(0, Math.min(100, liveStatus?.progress ?? 0));
  const logs = liveStatus?.logs ?? [];

  return (
    <section
      data-testid="system-maintenance-section"
      className="pt-6 mt-6 border-t border-neutral-200 dark:border-neutral-800 space-y-4 max-w-xl"
    >
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-neutral-700 dark:text-neutral-300 shrink-0" />
          <h3 className="text-sm font-semibold text-neutral-950 dark:text-white">
            {t('settings.maintenanceTitle')}
          </h3>
        </div>
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          {t('settings.maintenanceDesc')}
        </p>
      </div>

      <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 divide-y divide-neutral-200 dark:divide-neutral-800 bg-neutral-50/60 dark:bg-neutral-900/40">
        <div className="p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-semibold text-neutral-900 dark:text-neutral-100">
              {t('settings.resetTitle')}
            </p>
            <p className="text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
              {t('settings.resetDesc')}
            </p>
          </div>
          <button
            type="button"
            data-testid="settings-reset-btn"
            onClick={() => openModal('reset')}
            className="shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3.5 py-2 text-xs font-medium text-neutral-900 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>{t('settings.resetButton')}</span>
          </button>
        </div>

        <div className="p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-semibold text-neutral-900 dark:text-neutral-100">
              {t('settings.uninstallTitle')}
            </p>
            <p className="text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
              {t('settings.uninstallDesc')}
            </p>
          </div>
          <button
            type="button"
            data-testid="settings-uninstall-btn"
            onClick={() => openModal('uninstall')}
            className="shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3.5 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 transition-opacity"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{t('settings.uninstallButton')}</span>
          </button>
        </div>
      </div>

      {activeMode &&
        createPortal(
          <div
            data-testid="maintenance-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget && !isLocked) {
                closeConfirmModal();
              }
            }}
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs text-neutral-900 dark:text-neutral-100"
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="maintenance-modal-title"
              data-testid="maintenance-modal-dialog"
              data-stage={stage}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-5 shadow-2xl space-y-4"
            >
              {stage === 'confirm' ? (
                <>
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <h3
                        id="maintenance-modal-title"
                        className="text-sm font-semibold text-neutral-950 dark:text-white"
                      >
                        {activeMode === 'reset'
                          ? t('settings.resetConfirmTitle')
                          : t('settings.uninstallConfirmTitle')}
                      </h3>
                      <p className="text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
                        {activeMode === 'reset'
                          ? t('settings.resetConfirmDesc')
                          : t('settings.uninstallConfirmDesc')}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={t('settings.cancel')}
                      disabled={submitting}
                      data-testid="maintenance-modal-close-btn"
                      onClick={closeConfirmModal}
                      className="rounded-lg p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  {authError && (
                    <div
                      role="alert"
                      data-testid="maintenance-error-alert"
                      className="rounded-xl border border-neutral-400 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100"
                    >
                      {authError}
                    </div>
                  )}

                  <form onSubmit={handleSubmitConfirm} className="space-y-3">
                    <div>
                      <label htmlFor="maintenance-admin-password" className="block text-xs font-medium mb-1">
                        {t('settings.adminPassLabel')}
                      </label>
                      <input
                        id="maintenance-admin-password"
                        data-testid="maintenance-password-input"
                        type="password"
                        required
                        autoFocus
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={t('settings.adminPassPlaceholder')}
                        className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                      />
                    </div>

                    {activeMode === 'uninstall' && (
                      <div>
                        <label htmlFor="maintenance-uninstall-confirm" className="block text-xs font-medium mb-1">
                          {t('settings.uninstallTypeLabel')}
                        </label>
                        <input
                          id="maintenance-uninstall-confirm"
                          data-testid="maintenance-uninstall-text-input"
                          type="text"
                          required
                          autoComplete="off"
                          spellCheck={false}
                          value={confirmText}
                          onChange={(e) => setConfirmText(e.target.value)}
                          placeholder="UNINSTALL"
                          className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                        />
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        disabled={submitting}
                        data-testid="maintenance-cancel-btn"
                        onClick={closeConfirmModal}
                        className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-50"
                      >
                        {t('settings.cancel')}
                      </button>
                      <button
                        type="submit"
                        disabled={
                          submitting ||
                          !password ||
                          (activeMode === 'uninstall' && confirmText.trim() !== 'UNINSTALL')
                        }
                        data-testid="maintenance-submit-btn"
                        className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-50"
                      >
                        <Lock className="w-3.5 h-3.5" />
                        <span>
                          {submitting
                            ? t('settings.maintenanceVerifyBtn')
                            : activeMode === 'reset'
                              ? t('settings.resetConfirmBtn')
                              : t('settings.uninstallConfirmBtn')}
                        </span>
                      </button>
                    </div>
                  </form>
                </>
              ) : (
                <>
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <Lock className="w-4 h-4 text-neutral-900 dark:text-white shrink-0" />
                      <h3
                        id="maintenance-modal-title"
                        className="text-sm font-semibold text-neutral-950 dark:text-white"
                      >
                        {activeMode === 'reset'
                          ? t('settings.resetRunningTitle')
                          : t('settings.uninstallRunningTitle')}
                      </h3>
                    </div>
                    <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                      {t('settings.maintenanceLockedNote')}
                    </p>
                  </div>

                  {/* Progress Line with numeric percentage placed strictly to the RIGHT of the bar */}
                  <div data-testid="maintenance-progress-row" className="flex items-center gap-3">
                    <div
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                      className="relative h-2 flex-1 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800"
                    >
                      <div
                        data-testid="maintenance-progress-bar"
                        className="h-full rounded-full bg-neutral-900 dark:bg-white transition-all duration-300"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span
                      data-testid="maintenance-progress-pct"
                      className="w-11 shrink-0 text-right font-mono text-xs font-semibold tabular-nums text-neutral-900 dark:text-white"
                    >
                      {pct}%
                    </span>
                  </div>

                  {liveStatus?.message && (
                    <p className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                      {liveStatus.message}
                    </p>
                  )}

                  {/* Real-time log output */}
                  <div
                    data-testid="maintenance-logs-list"
                    className="max-h-52 overflow-y-auto monolith-scrollbar rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-950 text-neutral-200 p-3 font-mono text-[11px] leading-relaxed space-y-1"
                  >
                    {logs.length > 0 ? (
                      logs.map((line, index) => (
                        <div key={`${index}-${line.slice(0, 24)}`} className="break-words">
                          {line}
                        </div>
                      ))
                    ) : (
                      <div className="text-neutral-400">
                        {liveStatus?.message || '...'}
                      </div>
                    )}
                    <div ref={logsEndRef} />
                  </div>

                  {pct >= 100 && liveStatus?.rebooting && (
                    <div
                      data-testid="maintenance-reboot-banner"
                      className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3 py-2 text-xs font-medium text-neutral-900 dark:text-neutral-100"
                    >
                      {t('settings.maintenanceRebootNotice')}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>,
          document.body
        )}
    </section>
  );
};
