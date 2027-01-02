import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowDownToLine, ArrowUpFromLine, CheckCircle2, Copy, FolderInput, Network, Package, RefreshCw, Trash2, X, XCircle } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { dismissNotice, useNotices, type Notice, type NoticeKind } from '../../utils/activityStore';

const ICONS: Record<NoticeKind, React.ElementType> = {
  upload: ArrowUpFromLine,
  download: ArrowDownToLine,
  copy: Copy,
  move: FolderInput,
  delete: Trash2,
  empty: Trash2,
  purge: Trash2,
  'smb-receive': Network,
  'smb-send': Network,
  install: Package,
  update: RefreshCw,
};

const NoticeCard: React.FC<{ notice: Notice; onOpen?: () => void; onClose?: () => void }> = ({ notice, onOpen, onClose }) => {
  const { t } = useI18n();
  const Icon = notice.state === 'failed' ? XCircle : notice.state === 'done' ? CheckCircle2 : ICONS[notice.kind];
  return (
    <div
      data-testid="notice-card"
      data-notice-state={notice.state}
      onClick={onOpen}
      className={`relative w-full rounded-2xl border border-black/10 dark:border-white/10 bg-white/90 dark:bg-neutral-900/90 monolith-glass p-3 shadow-xl text-neutral-900 dark:text-neutral-100 ${onOpen ? 'cursor-pointer' : ''}`}
    >
      <div className="flex items-start gap-2.5">
        <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${notice.state === 'failed' ? 'text-neutral-500' : 'text-accent'}`} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-semibold">
            {notice.title}
            {notice.state === 'done' ? ` · ${t('panel.done')}` : notice.state === 'failed' ? ` · ${t('panel.failed')}` : ''}
          </p>
          <p className="truncate text-[11px] text-neutral-600 dark:text-neutral-400">{notice.subtitle}</p>
        </div>
        {onClose && (
          <button
            type="button"
            data-testid="notice-close"
            aria-label={t('notif.close')}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="shrink-0 rounded-full p-0.5 text-neutral-500 hover:bg-black/10 dark:hover:bg-white/15 hover:text-neutral-900 dark:hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {notice.state === 'running' && (
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700">
          <div
            className={`monolith-accent h-full rounded-full transition-[width] duration-300 ${notice.percent === null ? 'w-1/3 animate-pulse' : ''}`}
            style={notice.percent === null ? undefined : { width: `${notice.percent}%` }}
          />
        </div>
      )}
      {(notice.detail || (notice.state === 'running' && notice.percent !== null)) && (
        <div className="mt-1 flex items-center justify-between gap-2 text-[11px] tabular-nums text-neutral-500 dark:text-neutral-400">
          <span className="truncate">{notice.detail}</span>
          <span className="flex shrink-0 items-center gap-2">
            {notice.state === 'running' && notice.percent !== null && <span>{notice.percent}%</span>}
            {notice.state === 'running' && notice.onCancel && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  notice.onCancel?.();
                }}
                className="monolith-btn rounded border px-1.5 py-0.5 text-[10px]"
              >
                {t('panel.cancel')}
              </button>
            )}
          </span>
        </div>
      )}
      {notice.failures && notice.failures.length > 0 && (
        <ul data-testid="upload-failure-list" className="mt-1.5 max-h-28 space-y-0.5 overflow-y-auto no-scrollbar text-[11px]">
          {notice.failures.map((f, i) => (
            <li key={`${f.path}-${i}`} className="leading-snug">
              <span className="break-all font-medium">{f.path}</span>
              <span className="text-neutral-500"> — {f.reason}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

/** Daftar notifikasi di panel sisi kanan. Yang sudah selesai bisa ditutup. */
export const NotificationList: React.FC = () => {
  const notices = useNotices();
  const { t } = useI18n();
  const finished = notices.filter((n) => n.state !== 'running');
  if (notices.length === 0) return null;
  return (
    <section data-testid="notification-list" aria-label={t('notif.heading')} className="space-y-2">
      <div className="flex items-center justify-between px-1">
        <h3 className="text-[11px] font-semibold text-neutral-500 dark:text-neutral-400">{t('notif.heading')}</h3>
        {finished.length > 1 && (
          <button
            type="button"
            onClick={() => finished.forEach((n) => dismissNotice(n.id))}
            className="rounded px-1.5 py-0.5 text-[11px] text-neutral-500 hover:bg-black/5 dark:hover:bg-white/10"
          >
            {t('panel.clear')}
          </button>
        )}
      </div>
      {notices.map((notice) => (
        <NoticeCard
          key={notice.id}
          notice={notice}
          onClose={notice.state === 'running' ? undefined : () => dismissNotice(notice.id)}
        />
      ))}
    </section>
  );
};

const TOAST_MS = 5000;

/** Sembulan dari kanan seperti di macOS; diklik membuka panel. */
export const NotificationToasts: React.FC<{ hidden: boolean; onOpen: () => void }> = ({ hidden, onOpen }) => {
  const notices = useNotices();
  const [visible, setVisible] = useState<string[]>([]);
  const seen = useRef(new Map<string, Notice['state']>(notices.map((n) => [n.id, n.state])));
  const timers = useRef(new Map<string, number>());

  const hide = (id: string) => setVisible((prev) => prev.filter((v) => v !== id));

  useEffect(() => {
    for (const notice of notices) {
      const before = seen.current.get(notice.id);
      seen.current.set(notice.id, notice.state);
      const appeared = before === undefined && !notice.silent;
      const ended = before === 'running' && notice.state !== 'running';
      if (!appeared && !ended) continue;
      setVisible((prev) => [notice.id, ...prev.filter((v) => v !== notice.id)].slice(0, 3));
      window.clearTimeout(timers.current.get(notice.id));
      timers.current.set(notice.id, window.setTimeout(() => hide(notice.id), TOAST_MS));
    }
  }, [notices]);

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((timer) => window.clearTimeout(timer));
  }, []);

  const shown = hidden ? [] : visible.map((id) => notices.find((n) => n.id === id)).filter((n): n is Notice => Boolean(n));

  return (
    <div data-testid="notification-toasts" className="pointer-events-none fixed right-2 top-10 z-[1200] w-[300px] max-w-[calc(100vw-16px)] space-y-2">
      <AnimatePresence>
        {shown.map((notice) => (
          <motion.div
            key={notice.id}
            layout
            initial={{ x: 340, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 340, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
            className="pointer-events-auto"
          >
            <NoticeCard
              notice={notice}
              onOpen={() => {
                setVisible([]);
                onOpen();
              }}
              onClose={() => hide(notice.id)}
            />
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
};
