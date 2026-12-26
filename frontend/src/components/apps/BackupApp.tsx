import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CalendarClock,
  Check,
  ChevronRight,
  Folder,
  FolderPlus,
  HardDrive,
  HardDriveDownload,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type {
  BackupBrowseResult,
  BackupRootEntry,
  BackupScheduleType,
  BackupTask,
} from '../../types/monolith';
import { apiRequest } from '../../utils/api';
import { formatBytes } from '../../utils/format';

type WizardStep = 1 | 2 | 3;

function normalizeComparePath(p: string): string {
  const clean = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return clean || '/';
}

export function isDestConflictingWithSource(sourcePath: string, destPath: string): boolean {
  if (!sourcePath || !destPath) return false;
  const src = normalizeComparePath(sourcePath);
  const dst = normalizeComparePath(destPath);
  return dst === src || dst.startsWith(src + '/');
}

export const BackupApp: React.FC = () => {
  const { t } = useI18n();

  const [tasks, setTasks] = useState<BackupTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [roots, setRoots] = useState<BackupRootEntry[]>([]);
  const [helperReady, setHelperReady] = useState<boolean>(true);
  const [helperDetail, setHelperDetail] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  // 3-step Wizard state (Create or Edit)
  const [wizardOpen, setWizardOpen] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [wizardStep, setWizardStep] = useState<WizardStep>(1);
  const [selectedSourcePath, setSelectedSourcePath] = useState('');
  const [selectedDestPath, setSelectedDestPath] = useState('');
  const [taskName, setTaskName] = useState('');
  const [schedule, setSchedule] = useState<BackupScheduleType>('manual');
  const [enabled, setEnabled] = useState(true);
  const [savingTask, setSavingTask] = useState(false);

  // Visual Folder Browser state inside Wizard steps 1 & 2
  const [browseData, setBrowseData] = useState<BackupBrowseResult | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);

  const loadTasks = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const res = await apiRequest<{ tasks: BackupTask[] }>('/api/backup/tasks');
      setTasks(res.tasks || []);
    } catch (err: unknown) {
      if (!quiet) setErrorMsg((err as Error).message || 'Failed to load backup tasks.');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  const loadRoots = useCallback(async (): Promise<BackupRootEntry[]> => {
    const res = await apiRequest<{
      roots: BackupRootEntry[];
      helper?: { ready: boolean; detail: string };
    }>('/api/backup/roots');
    setRoots(res.roots || []);
    if (res.helper) {
      setHelperReady(Boolean(res.helper.ready));
      setHelperDetail(res.helper.detail || '');
    }
    return res.roots || [];
  }, []);

  const browseFolder = useCallback(async (targetPath?: string) => {
    setBrowseLoading(true);
    setErrorMsg('');
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
      const res = await apiRequest<BackupBrowseResult>(`/api/backup/browse${qs}`);
      setBrowseData(res);
      return res;
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Failed to browse NAS directory.');
      return null;
    } finally {
      setBrowseLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTasks();
    void loadRoots().catch(() => {});
  }, [loadTasks, loadRoots]);

  const hasRunningTask = useMemo(
    () => tasks.some((item) => item.liveProgress?.running || item.lastStatus === 'running'),
    [tasks]
  );

  useEffect(() => {
    if (!hasRunningTask) return;
    const timer = window.setInterval(() => {
      void loadTasks(true);
    }, 500);
    return () => window.clearInterval(timer);
  }, [hasRunningTask, loadTasks]);

  const hasDestConflict = useMemo(
    () => isDestConflictingWithSource(selectedSourcePath, selectedDestPath),
    [selectedSourcePath, selectedDestPath]
  );

  const openCreateWizard = async () => {
    setErrorMsg('');
    setStatusMsg('');
    setEditingTaskId(null);
    setWizardStep(1);
    setTaskName('');
    setSchedule('manual');
    setEnabled(true);
    setNewFolderOpen(false);
    setNewFolderName('');
    setWizardOpen(true);

    const fetchedRoots = await loadRoots().catch(() => roots);
    const initialRoot = fetchedRoots[0]?.path;
    const browsed = await browseFolder(initialRoot);
    if (browsed) {
      setSelectedSourcePath(browsed.currentPath);
      const secondRoot = fetchedRoots[1]?.path || fetchedRoots[0]?.path || browsed.currentPath;
      setSelectedDestPath(secondRoot === browsed.currentPath ? '' : secondRoot);
    }
  };

  const openEditWizard = async (task: BackupTask) => {
    setErrorMsg('');
    setStatusMsg('');
    setEditingTaskId(task.id);
    setWizardStep(1);
    setSelectedSourcePath(task.sourcePath);
    setSelectedDestPath(task.destPath);
    setTaskName(task.name);
    setSchedule(task.schedule);
    setEnabled(task.enabled);
    setNewFolderOpen(false);
    setNewFolderName('');
    setWizardOpen(true);

    await loadRoots().catch(() => {});
    await browseFolder(task.sourcePath);
  };

  const handleSelectDirectoryStep = (dirPath: string) => {
    if (wizardStep === 1) {
      setSelectedSourcePath(dirPath);
    } else if (wizardStep === 2) {
      setSelectedDestPath(dirPath);
    }
  };

  const handleOpenFolderInPicker = async (dirPath: string) => {
    const res = await browseFolder(dirPath);
    if (res) {
      handleSelectDirectoryStep(res.currentPath);
    }
  };

  const handleGoToStep = async (nextStep: WizardStep) => {
    setErrorMsg('');
    setNewFolderOpen(false);
    setNewFolderName('');
    if (nextStep === 2) {
      if (!selectedSourcePath) {
        setErrorMsg(t('backup.selectSourceFirst'));
        return;
      }
      setWizardStep(2);
      const targetToBrowse =
        selectedDestPath || roots.find((r) => !isDestConflictingWithSource(selectedSourcePath, r.path))?.path || selectedSourcePath;
      const res = await browseFolder(targetToBrowse);
      if (res) {
        setSelectedDestPath(res.currentPath);
      }
      return;
    }

    if (nextStep === 3) {
      if (!selectedDestPath) {
        setErrorMsg(t('backup.selectDestFirst'));
        return;
      }
      if (isDestConflictingWithSource(selectedSourcePath, selectedDestPath)) {
        setErrorMsg(t('backup.conflictError'));
        return;
      }
      if (!taskName.trim()) {
        const baseFolder = selectedSourcePath.split('/').filter(Boolean).pop() || 'NAS';
        setTaskName(`${t('app.backup')} · ${baseFolder}`);
      }
      setWizardStep(3);
      return;
    }

    setWizardStep(1);
    await browseFolder(selectedSourcePath || roots[0]?.path);
  };

  const handleCreateNewFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!browseData || !newFolderName.trim()) return;
    setCreatingFolder(true);
    setErrorMsg('');
    try {
      const res = await apiRequest<{ directory: { name: string; path: string } }>('/api/backup/mkdir', {
        method: 'POST',
        body: JSON.stringify({ parentPath: browseData.currentPath, name: newFolderName.trim() }),
      });
      setNewFolderOpen(false);
      setNewFolderName('');
      await handleOpenFolderInPicker(res.directory.path);
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Failed to create folder.');
    } finally {
      setCreatingFolder(false);
    }
  };

  const handleSaveTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskName.trim() || !selectedSourcePath || !selectedDestPath || hasDestConflict) return;
    setSavingTask(true);
    setErrorMsg('');
    try {
      if (editingTaskId) {
        await apiRequest<{ task: BackupTask }>(`/api/backup/tasks/${encodeURIComponent(editingTaskId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: taskName.trim(),
            sourcePath: selectedSourcePath,
            destPath: selectedDestPath,
            schedule,
            enabled,
          }),
        });
        setStatusMsg(t('backup.msgUpdated'));
      } else {
        await apiRequest<{ task: BackupTask }>('/api/backup/tasks', {
          method: 'POST',
          body: JSON.stringify({
            name: taskName.trim(),
            sourcePath: selectedSourcePath,
            destPath: selectedDestPath,
            schedule,
            enabled,
          }),
        });
        setStatusMsg(t('backup.msgCreated'));
      }
      setWizardOpen(false);
      await loadTasks(true);
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Failed to save backup task.');
    } finally {
      setSavingTask(false);
    }
  };

  const handleRunNow = async (task: BackupTask) => {
    setErrorMsg('');
    setStatusMsg('');
    setBusyTaskId(task.id);
    try {
      await apiRequest<{ ok: boolean; task: BackupTask }>(`/api/backup/tasks/${encodeURIComponent(task.id)}/run`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await loadTasks(true);
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Failed to start backup.');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleToggleEnabled = async (task: BackupTask) => {
    setErrorMsg('');
    try {
      await apiRequest<{ task: BackupTask }>(`/api/backup/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !task.enabled }),
      });
      await loadTasks(true);
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Failed to toggle task state.');
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    setErrorMsg('');
    setStatusMsg('');
    setBusyTaskId(taskId);
    try {
      await apiRequest(`/api/backup/tasks/${encodeURIComponent(taskId)}`, {
        method: 'DELETE',
      });
      setConfirmDeleteId(null);
      setStatusMsg(t('backup.msgDeleted'));
      await loadTasks(true);
    } catch (err: unknown) {
      setErrorMsg((err as Error).message || 'Failed to delete task.');
    } finally {
      setBusyTaskId(null);
    }
  };

  const formatScheduleLabel = (sched: BackupScheduleType): string => {
    if (sched === 'daily') return t('backup.scheduleDaily');
    if (sched === 'weekly') return t('backup.scheduleWeekly');
    return t('backup.scheduleManual');
  };

  const formatLastRunStatus = (task: BackupTask): string => {
    if (task.liveProgress?.running || task.lastStatus === 'running') return t('backup.statusRunning');
    if (task.lastStatus === 'completed') return t('backup.statusCompleted');
    if (task.lastStatus === 'failed') return t('backup.statusFailed');
    return t('backup.statusIdle');
  };

  return (
    <div className="flex h-full flex-col bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100 select-none overflow-hidden">
      {/* Header Bar */}
      <header className="flex items-center justify-between gap-4 border-b border-neutral-200 dark:border-neutral-800 px-5 py-3.5 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <HardDriveDownload className="w-4 h-4 text-neutral-700 dark:text-neutral-300 shrink-0" />
            <h1 className="text-sm font-semibold tracking-tight truncate">{t('app.backup')}</h1>
          </div>
          <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mt-0.5 truncate">
            {t('backup.subtitle')}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!wizardOpen ? (
            <>
              <button
                type="button"
                onClick={() => void loadTasks()}
                aria-label={t('activity.refresh')}
                className="inline-flex items-center justify-center rounded-xl border border-neutral-200 dark:border-neutral-800 p-2 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-900 transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                data-testid="backup-new-task-btn"
                onClick={() => void openCreateWizard()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3.5 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 transition-opacity"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t('backup.newTask')}</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                setWizardOpen(false);
                setErrorMsg('');
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{t('backup.backToTasks')}</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {errorMsg && (
          <div
            role="alert"
            className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3.5 py-2.5 text-xs text-neutral-900 dark:text-neutral-100"
          >
            {errorMsg}
          </div>
        )}
        {statusMsg && (
          <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/70 px-3.5 py-2.5 text-xs text-neutral-700 dark:text-neutral-300">
            {statusMsg}
          </div>
        )}

        {!wizardOpen ? (
          <>
            {/* Additive Guarantee Strip */}
            <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/40 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-neutral-600 dark:text-neutral-400">
              <span>{t('backup.additiveNotice')}</span>
              {helperDetail && (
                <span className="font-mono text-[10px] text-neutral-500">
                  {helperReady ? 'rsync · ready' : helperDetail}
                </span>
              )}
            </div>

            {loading ? (
              <div className="py-16 text-center text-xs text-neutral-500">{t('preview.loading')}</div>
            ) : tasks.length === 0 ? (
              <div
                data-testid="backup-empty-state"
                className="rounded-2xl border border-dashed border-neutral-300 dark:border-neutral-800 p-10 text-center space-y-3"
              >
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900">
                  <HardDriveDownload className="w-5 h-5 text-neutral-600 dark:text-neutral-300" />
                </div>
                <div className="space-y-1">
                  <h2 className="text-sm font-semibold">{t('backup.emptyTitle')}</h2>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400 max-w-md mx-auto">
                    {t('backup.emptyDesc')}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void openCreateWizard()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('backup.newTask')}</span>
                </button>
              </div>
            ) : (
              <div data-testid="backup-task-list" className="space-y-3">
                {tasks.map((task) => {
                  const isRunning = task.liveProgress?.running || task.lastStatus === 'running';
                  const pct = Math.max(0, Math.min(100, task.liveProgress?.percent ?? (task.lastStatus === 'completed' ? 100 : 0)));
                  const showProgressBar = isRunning || (task.lastStatus === 'completed' && task.lastRunAt);

                  return (
                    <article
                      key={task.id}
                      data-testid="backup-task-card"
                      className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-4 space-y-3"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2.5 flex-wrap">
                            <h3 className="text-sm font-semibold text-neutral-950 dark:text-white truncate">
                              {task.name}
                            </h3>
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-neutral-600 dark:text-neutral-400">
                              <CalendarClock className="w-3 h-3" />
                              <span>{formatScheduleLabel(task.schedule)}</span>
                            </span>
                            <span className="text-[11px] text-neutral-400">·</span>
                            <span className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
                              {formatLastRunStatus(task)}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-neutral-600 dark:text-neutral-400">
                            <span className="truncate max-w-full">{task.sourcePath}</span>
                            <ArrowRight className="w-3 h-3 shrink-0 text-neutral-400" />
                            <span className="truncate max-w-full">{task.destPath}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {task.schedule !== 'manual' && (
                            <button
                              type="button"
                              role="switch"
                              aria-checked={task.enabled}
                              aria-label={task.enabled ? t('backup.enabled') : t('backup.paused')}
                              disabled={isRunning}
                              onClick={() => void handleToggleEnabled(task)}
                              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                                task.enabled
                                  ? 'border-neutral-900 bg-neutral-900 dark:border-white dark:bg-white'
                                  : 'border-neutral-300 bg-neutral-200 dark:border-neutral-700 dark:bg-neutral-800'
                              }`}
                            >
                              <span
                                className={`inline-block h-3.5 w-3.5 transform rounded-full transition-transform ${
                                  task.enabled
                                    ? 'translate-x-4 bg-white dark:bg-neutral-950'
                                    : 'translate-x-0.5 bg-neutral-600 dark:bg-neutral-300'
                                }`}
                              />
                            </button>
                          )}

                          <button
                            type="button"
                            data-testid="backup-run-now-btn"
                            disabled={isRunning || busyTaskId === task.id}
                            onClick={() => void handleRunNow(task)}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
                          >
                            <Play className="w-3 h-3" />
                            <span>{isRunning ? t('backup.runningBtn') : t('backup.runNow')}</span>
                          </button>

                          <button
                            type="button"
                            data-testid="backup-edit-btn"
                            disabled={isRunning}
                            onClick={() => void openEditWizard(task)}
                            aria-label={t('backup.edit')}
                            className="inline-flex items-center gap-1 rounded-xl border border-neutral-200 dark:border-neutral-800 px-2.5 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
                          >
                            <Pencil className="w-3 h-3" />
                            <span>{t('backup.edit')}</span>
                          </button>

                          {confirmDeleteId === task.id ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                data-testid="backup-confirm-delete-btn"
                                disabled={isRunning || busyTaskId === task.id}
                                onClick={() => void handleDeleteTask(task.id)}
                                className="rounded-xl bg-neutral-900 dark:bg-white px-2.5 py-1.5 text-xs font-medium text-white dark:text-neutral-950"
                              >
                                {t('finder.delete')}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded-xl border border-neutral-200 dark:border-neutral-800 px-2 py-1.5 text-xs"
                              >
                                {t('settings.cancel')}
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid="backup-delete-btn"
                              disabled={isRunning}
                              onClick={() => setConfirmDeleteId(task.id)}
                              aria-label={t('finder.delete')}
                              className="inline-flex items-center justify-center rounded-xl border border-neutral-200 dark:border-neutral-800 p-1.5 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-900 disabled:opacity-40"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {showProgressBar && (
                        <div
                          data-testid="backup-task-progress"
                          className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/60 p-3 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-3 text-[11px]">
                            <span className="truncate text-neutral-700 dark:text-neutral-300">
                              {task.liveProgress?.currentMessage || task.lastMessage || formatLastRunStatus(task)}
                            </span>
                            <div className="flex items-center gap-2 shrink-0 font-mono tabular-nums text-neutral-600 dark:text-neutral-400">
                              {task.liveProgress?.speed && <span>{task.liveProgress.speed}</span>}
                              <span className="font-semibold text-neutral-900 dark:text-white">{pct}%</span>
                            </div>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
                            <div
                              className="h-full rounded-full bg-neutral-900 dark:bg-white transition-[width] duration-300"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
                        <span>
                          {task.lastRunAt
                            ? `${t('backup.lastRun')}: ${new Date(task.lastRunAt).toLocaleString()}`
                            : t('backup.neverRun')}
                        </span>
                        <span className="font-mono">
                          {task.lastBytesTransferred > 0 ? formatBytes(task.lastBytesTransferred) : ''}
                          {task.lastDurationMs > 0 ? ` · ${(task.lastDurationMs / 1000).toFixed(1)}s` : ''}
                        </span>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          /* 3-Step Creation / Edit Wizard */
          <section data-testid="backup-wizard" className="max-w-3xl mx-auto space-y-4">
            {/* Step Indicator */}
            <div className="grid grid-cols-3 gap-2">
              {([
                { step: 1 as WizardStep, label: t('backup.stepSource') },
                { step: 2 as WizardStep, label: t('backup.stepDest') },
                { step: 3 as WizardStep, label: t('backup.stepSchedule') },
              ]).map((item) => {
                const active = wizardStep === item.step;
                const done = wizardStep > item.step;
                return (
                  <button
                    key={item.step}
                    type="button"
                    onClick={() => void handleGoToStep(item.step)}
                    disabled={item.step === 3 && (!selectedSourcePath || !selectedDestPath || hasDestConflict)}
                    className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                      active
                        ? 'border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-950 font-semibold'
                        : done
                          ? 'border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-900 text-neutral-900 dark:text-neutral-100'
                          : 'border-neutral-200 dark:border-neutral-800 text-neutral-500 dark:text-neutral-400'
                    }`}
                  >
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-current/25 text-[11px] font-mono tabular-nums">
                      {done ? <Check className="w-3 h-3" /> : item.step}
                    </span>
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>

            {(wizardStep === 1 || wizardStep === 2) && (
              <div className="rounded-2xl border border-neutral-200 dark:border-neutral-800 overflow-hidden">
                <div className="border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold">
                      {wizardStep === 1 ? t('backup.chooseSourceDesc') : t('backup.chooseDestDesc')}
                    </h2>
                    {wizardStep === 2 && browseData && (
                      <button
                        type="button"
                        data-testid="backup-mkdir-toggle"
                        onClick={() => {
                          setNewFolderOpen((prev) => !prev);
                          setNewFolderName('');
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1 text-[11px] font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      >
                        <FolderPlus className="w-3.5 h-3.5" />
                        <span>{t('finder.newFolder')}</span>
                      </button>
                    )}
                  </div>

                  {/* Storage Roots Strip */}
                  <div className="flex flex-wrap gap-1.5">
                    {roots.map((root) => {
                      const activeRoot = browseData?.rootPath === root.path;
                      return (
                        <button
                          key={root.id}
                          type="button"
                          data-testid={`backup-root-${root.id}`}
                          onClick={() => void handleOpenFolderInPicker(root.path)}
                          className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs transition-colors ${
                            activeRoot
                              ? 'border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-950 font-medium'
                              : 'border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 text-neutral-700 dark:text-neutral-300 hover:border-neutral-400'
                          }`}
                        >
                          <HardDrive className="w-3.5 h-3.5" />
                          <span>{root.label}</span>
                          {root.freeBytes > 0 && (
                            <span className="text-[10px] opacity-70 tabular-nums">
                              ({formatBytes(root.freeBytes)})
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Breadcrumbs */}
                  {browseData && (
                    <div className="flex items-center gap-1 flex-wrap text-xs">
                      {browseData.parentPath && (
                        <button
                          type="button"
                          onClick={() => void handleOpenFolderInPicker(browseData.parentPath!)}
                          className="rounded-lg border border-neutral-200 dark:border-neutral-800 px-2 py-1 text-[11px] hover:bg-neutral-100 dark:hover:bg-neutral-900 mr-1"
                        >
                          <ArrowLeft className="w-3 h-3" />
                        </button>
                      )}
                      {browseData.breadcrumbs.map((crumb, idx) => (
                        <React.Fragment key={crumb.path}>
                          {idx > 0 && <ChevronRight className="w-3 h-3 text-neutral-400" />}
                          <button
                            type="button"
                            onClick={() => void handleOpenFolderInPicker(crumb.path)}
                            className="rounded-lg px-2 py-0.5 text-[11px] font-medium hover:bg-neutral-200/70 dark:hover:bg-neutral-800 transition-colors"
                          >
                            {crumb.label}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  {wizardStep === 2 && newFolderOpen && (
                    <form onSubmit={handleCreateNewFolder} className="flex items-center gap-2 pt-1">
                      <label htmlFor="backup-new-folder-input" className="sr-only">
                        {t('finder.newFolder')}
                      </label>
                      <input
                        id="backup-new-folder-input"
                        type="text"
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        placeholder={t('backup.newFolderPlaceholder')}
                        className="flex-1 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                      />
                      <button
                        type="submit"
                        disabled={creatingFolder || !newFolderName.trim()}
                        className="rounded-xl bg-neutral-900 dark:bg-white px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-950 disabled:opacity-40"
                      >
                        {t('backup.createFolder')}
                      </button>
                    </form>
                  )}
                </div>

                {/* Folder List */}
                <div className="max-h-60 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-900">
                  {browseLoading ? (
                    <div className="p-6 text-center text-xs text-neutral-500">{t('preview.loading')}</div>
                  ) : !browseData || browseData.directories.length === 0 ? (
                    <div className="p-6 text-center text-xs text-neutral-500">
                      {t('backup.noSubfolders')}
                    </div>
                  ) : (
                    browseData.directories.map((dir) => {
                      const blocked =
                        wizardStep === 2 && isDestConflictingWithSource(selectedSourcePath, dir.path);
                      return (
                        <button
                          key={dir.path}
                          type="button"
                          data-testid={`backup-dir-item-${dir.name}`}
                          onClick={() => void handleOpenFolderInPicker(dir.path)}
                          className={`w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left text-xs transition-colors ${
                            blocked
                              ? 'opacity-55 bg-neutral-50 dark:bg-neutral-900/40'
                              : 'hover:bg-neutral-50 dark:hover:bg-neutral-900/70'
                          }`}
                        >
                          <span className="inline-flex items-center gap-2.5 min-w-0">
                            <Folder className="w-4 h-4 shrink-0 text-neutral-500" />
                            <span className="truncate font-medium">{dir.name}</span>
                          </span>
                          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                        </button>
                      );
                    })
                  )}
                </div>

                {/* Selected Path Footer */}
                <div className="border-t border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 p-3.5 space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                    <span className="text-neutral-500">
                      {wizardStep === 1 ? t('backup.selectedSource') : t('backup.selectedDest')}:
                    </span>
                    <code
                      data-testid={wizardStep === 1 ? 'backup-selected-source' : 'backup-selected-dest'}
                      className="font-mono text-[11px] text-neutral-900 dark:text-neutral-100 break-all"
                    >
                      {wizardStep === 1 ? selectedSourcePath || '—' : selectedDestPath || '—'}
                    </code>
                  </div>

                  {wizardStep === 2 && hasDestConflict && (
                    <div
                      role="alert"
                      data-testid="backup-dest-conflict-error"
                      className="flex items-start gap-2 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100 dark:bg-neutral-900 px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100"
                    >
                      <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{t('backup.conflictError')}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    {wizardStep === 2 ? (
                      <button
                        type="button"
                        onClick={() => void handleGoToStep(1)}
                        className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                      >
                        {t('backup.prev')}
                      </button>
                    ) : (
                      <div />
                    )}

                    <button
                      type="button"
                      data-testid="backup-wizard-next-btn"
                      disabled={
                        wizardStep === 1
                          ? !selectedSourcePath
                          : !selectedDestPath || hasDestConflict
                      }
                      onClick={() => void handleGoToStep(wizardStep === 1 ? 2 : 3)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
                    >
                      <span>{t('backup.next')}</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            )}

            {wizardStep === 3 && (
              <form
                onSubmit={handleSaveTask}
                className="rounded-2xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-4"
              >
                <div>
                  <label htmlFor="backup-task-name" className="block text-xs font-medium mb-1.5">
                    {t('backup.taskNameLabel')}
                  </label>
                  <input
                    id="backup-task-name"
                    type="text"
                    required
                    maxLength={80}
                    value={taskName}
                    onChange={(e) => setTaskName(e.target.value)}
                    placeholder={t('backup.taskNamePlaceholder')}
                    className="w-full rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-neutral-900 dark:focus:ring-white"
                  />
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-medium">{t('backup.scheduleLabel')}</span>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {([
                      { id: 'manual' as BackupScheduleType, title: t('backup.scheduleManual'), desc: t('backup.scheduleManualDesc') },
                      { id: 'daily' as BackupScheduleType, title: t('backup.scheduleDaily'), desc: t('backup.scheduleDailyDesc') },
                      { id: 'weekly' as BackupScheduleType, title: t('backup.scheduleWeekly'), desc: t('backup.scheduleWeeklyDesc') },
                    ]).map((opt) => {
                      const active = schedule === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`backup-schedule-${opt.id}`}
                          onClick={() => setSchedule(opt.id)}
                          className={`rounded-xl border p-3 text-left transition-colors ${
                            active
                              ? 'border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-950'
                              : 'border-neutral-200 dark:border-neutral-800 hover:border-neutral-400'
                          }`}
                        >
                          <p className="text-xs font-semibold">{opt.title}</p>
                          <p
                            className={`text-[11px] mt-0.5 ${
                              active ? 'opacity-80' : 'text-neutral-500 dark:text-neutral-400'
                            }`}
                          >
                            {opt.desc}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <dl className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-neutral-900/50 divide-y divide-neutral-200 dark:divide-neutral-800 text-xs">
                  <div className="flex justify-between gap-4 p-3">
                    <dt className="text-neutral-500">{t('backup.sourceLabel')}</dt>
                    <dd className="font-mono text-[11px] text-right break-all">{selectedSourcePath}</dd>
                  </div>
                  <div className="flex justify-between gap-4 p-3">
                    <dt className="text-neutral-500">{t('backup.destLabel')}</dt>
                    <dd className="font-mono text-[11px] text-right break-all">{selectedDestPath}</dd>
                  </div>
                  <div className="flex justify-between gap-4 p-3">
                    <dt className="text-neutral-500">{t('backup.modeLabel')}</dt>
                    <dd className="text-right font-medium">{t('backup.modeAdditive')}</dd>
                  </div>
                </dl>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleGoToStep(2)}
                    className="rounded-xl border border-neutral-300 dark:border-neutral-700 px-3.5 py-2 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-900"
                  >
                    {t('backup.prev')}
                  </button>
                  <button
                    type="submit"
                    data-testid="backup-save-btn"
                    disabled={savingTask || !taskName.trim() || hasDestConflict}
                    className="rounded-xl bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-neutral-950 hover:opacity-90 disabled:opacity-40"
                  >
                    {savingTask ? t('settings.saving') : t('backup.saveTask')}
                  </button>
                </div>
              </form>
            )}
          </section>
        )}
      </div>
    </div>
  );
};
