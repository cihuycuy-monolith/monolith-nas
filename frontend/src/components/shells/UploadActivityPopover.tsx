import React, { useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, ArrowDownToLine, ArrowUpFromLine, CheckCircle2, ChevronDown, ChevronUp, Folder, HardDrive, Loader2, Trash2, X, XCircle } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { UploadJob } from '../../types/monolith';
import { formatBytes } from '../../utils/format';

interface UploadActivityPopoverProps {
  jobs: UploadJob[];
  onClose: () => void;
  onClearFinished: () => void;
  onCancelJob: (jobId: string) => void;
}

export const UploadActivityPopover: React.FC<UploadActivityPopoverProps> = ({
  jobs,
  onClose,
  onClearFinished,
  onCancelJob,
}) => {
  const { t } = useI18n();
  const [expandedFailureJobs, setExpandedFailureJobs] = useState<Record<string, boolean>>({});
  const hasFinishedJobs = jobs.some((j) => j.status !== 'uploading');

  return (
    <motion.div
      role="dialog"
      aria-label="Disk Upload Activity"
      data-testid="upload-activity-popover"
      initial={{ opacity: 0, y: -6, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -6, scale: 0.98 }}
      transition={{ duration: 0.14 }}
      onClick={(e) => e.stopPropagation()}
      className="w-[340px] max-w-[calc(100vw-24px)] max-h-[70vh] flex flex-col overflow-hidden rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white/[0.99] dark:bg-neutral-950/[0.99] monolith-glass shadow-2xl text-neutral-900 dark:text-neutral-100"
    >
      <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <HardDrive className="w-3.5 h-3.5 text-neutral-500" />
          <span className="text-xs font-semibold tracking-tight">{t('panel.activity')}</span>
        </div>
        <div className="flex items-center gap-2">
          {hasFinishedJobs && (
            <button
              type="button"
              onClick={onClearFinished}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 hover:text-neutral-950 dark:hover:text-white transition-colors"
            >
              <Trash2 className="w-3 h-3" />
              <span>{t('panel.clear')}</span>
            </button>
          )}
          <button
            type="button"
            aria-label="Close activity panel"
            onClick={onClose}
            className="rounded-md p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800 hover:text-neutral-950 dark:hover:text-white transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {jobs.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
          <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">{t('panel.noActivity')}</p>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto no-scrollbar divide-y divide-neutral-200 dark:divide-neutral-800">
          {jobs.map((job) => {
            const isDownload = job.direction === 'download';
            const percent =
              job.totalBytes > 0
                ? Math.min(100, Math.round((job.uploadedBytes / job.totalBytes) * 100))
                : job.totalFiles > 0
                  ? Math.min(100, Math.round(((job.completedFiles + job.failedFiles) / job.totalFiles) * 100))
                  : job.status === 'uploading'
                    ? 50
                    : 100;

            const showAllFailures = Boolean(expandedFailureJobs[job.id]);
            const visibleFailures = showAllFailures ? job.failures : job.failures.slice(0, 4);

            return (
              <div key={job.id} className="p-3.5 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex items-start gap-2">
                    <div className="mt-0.5 shrink-0">
                      {job.status === 'uploading' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-900 dark:text-white" />
                      ) : job.status === 'completed' ? (
                        isDownload ? (
                          <ArrowDownToLine className="w-3.5 h-3.5 text-neutral-900 dark:text-white" />
                        ) : (
                          <CheckCircle2 className="w-3.5 h-3.5 text-neutral-900 dark:text-white" />
                        )
                      ) : job.status === 'failed' || job.status === 'cancelled' ? (
                        <XCircle className="w-3.5 h-3.5 text-neutral-700 dark:text-neutral-300" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 text-neutral-700 dark:text-neutral-300" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold truncate">{job.title}</p>
                      <p className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate flex items-center gap-1">
                        <Folder className="w-3 h-3 shrink-0" />
                        <span className="truncate">{job.destinationLabel}</span>
                      </p>
                    </div>
                  </div>

                  <div className="shrink-0 flex items-center gap-1.5">
                    <span className="text-[11px] font-mono tabular-nums text-neutral-600 dark:text-neutral-400">
                      {job.status === 'uploading'
                        ? `${percent}%`
                        : job.status === 'completed'
                          ? t('panel.done')
                          : job.status === 'cancelled'
                            ? t('panel.cancelled')
                            : job.status === 'failed'
                              ? t('panel.failed')
                              : t('panel.nFailed', { count: job.failedFiles })}
                    </span>
                    {job.status === 'uploading' && (
                      <button
                        type="button"
                        onClick={() => onCancelJob(job.id)}
                        aria-label={`${t('panel.cancel')} ${job.title}`}
                        className="rounded px-1.5 py-0.5 text-[10px] border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      >
                        {t('panel.cancel')}
                      </button>
                    )}
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
                  <motion.div
                    className={`h-full bg-neutral-900 dark:bg-white ${job.status === 'uploading' ? 'animate-pulse' : ''}`}
                    initial={false}
                    animate={{ width: `${percent}%` }}
                    transition={{ duration: 0.2, ease: 'easeOut' }}
                  />
                </div>

                {/* Telemetry */}
                <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500 dark:text-neutral-400 tabular-nums">
                  <span className="truncate flex items-center gap-1">
                    {job.status === 'uploading' ? (
                      <>
                        <ArrowUpFromLine className="w-3 h-3 shrink-0" />
                        <span className="truncate">{job.currentFileName || t('panel.preparingFolders')}</span>
                      </>
                    ) : (
                      <span>
                        {isDownload
                          ? t('panel.savedToDevice')
                          : t('panel.filesOf', { done: job.completedFiles, total: job.totalFiles })}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono">
                    {formatBytes(job.uploadedBytes)} / {formatBytes(job.totalBytes)}
                    {job.status === 'uploading' && job.speedBytesPerSec > 0 ? ` · ${formatBytes(job.speedBytesPerSec)}/s` : ''}
                  </span>
                </div>

                {/* Explicit Failure Reasons */}
                {job.failures.length > 0 && (
                  <div
                    data-testid="upload-failure-list"
                    className="rounded-xl border border-neutral-300 dark:border-neutral-700 bg-neutral-100/80 dark:bg-neutral-900/90 p-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between text-[11px] font-semibold text-neutral-900 dark:text-neutral-100">
                      <span>
                        {t('panel.failuresCount', { count: job.failures.length })}
                      </span>
                      {job.failures.length > 4 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedFailureJobs((prev) => ({
                              ...prev,
                              [job.id]: !prev[job.id],
                            }))
                          }
                          className="inline-flex items-center gap-0.5 text-[10px] font-medium text-neutral-600 dark:text-neutral-400 hover:underline"
                        >
                          {showAllFailures ? (
                            <>
                              <span>{t('panel.showLess')}</span>
                              <ChevronUp className="w-3 h-3" />
                            </>
                          ) : (
                            <>
                              <span>{t('panel.showAll', { count: job.failures.length })}</span>
                              <ChevronDown className="w-3 h-3" />
                            </>
                          )}
                        </button>
                      )}
                    </div>
                    <ul className="space-y-1">
                      {visibleFailures.map((f, idx) => (
                        <li key={`${f.path}-${idx}`} className="text-[11px] leading-snug">
                          <span className="font-mono font-medium text-neutral-900 dark:text-neutral-100 break-all">
                            {f.path || f.name}
                          </span>
                          <span className="text-neutral-600 dark:text-neutral-400"> — {f.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </motion.div>
  );
};
