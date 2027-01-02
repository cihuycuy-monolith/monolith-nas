import React from 'react';
import { motion } from 'motion/react';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { UploadJob } from '../../types/monolith';
import { useNotices } from '../../utils/activityStore';
import { NotificationList } from './Notifications';

interface UploadActivityPopoverProps {
  jobs: UploadJob[];
  onClose: () => void;
  onClearFinished: () => void;
  onCancelJob: (jobId: string) => void;
}

export const UploadActivityPopover: React.FC<UploadActivityPopoverProps> = ({ onClose }) => {
  const { t } = useI18n();
  const notices = useNotices();

  return (
    <motion.div
      role="dialog"
      aria-label={t('notif.heading')}
      data-testid="upload-activity-popover"
      initial={{ opacity: 0, x: 40 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 40 }}
      transition={{ duration: 0.16 }}
      onClick={(e) => e.stopPropagation()}
      className="w-[320px] max-w-[calc(100vw-24px)] max-h-[70vh] overflow-y-auto no-scrollbar space-y-2 text-neutral-900 dark:text-neutral-100"
    >
      <div className="flex justify-end">
        <button type="button" aria-label={t('notif.close')} onClick={onClose} className="monolith-btn rounded-full border p-1">
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      {notices.length === 0 ? (
        <p className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-6 text-center text-xs text-neutral-500">
          {t('panel.noActivity')}
        </p>
      ) : (
        <NotificationList />
      )}
    </motion.div>
  );
};
