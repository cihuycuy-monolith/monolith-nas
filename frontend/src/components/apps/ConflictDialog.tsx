import React from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n/I18nContext';

export type ConflictChoice = 'skip' | 'replace' | 'keep';

/** Ditanyakan saat di tujuan sudah ada berkas bernama sama. */
export const ConflictDialog: React.FC<{ names: string[]; onChoose: (choice: ConflictChoice | null) => void }> = ({ names, onChoose }) => {
  const { t } = useI18n();
  const button = 'monolith-btn rounded-lg border px-3 py-1.5 text-xs font-medium';
  return createPortal(
    <div className="fixed inset-0 z-[1150] flex items-center justify-center bg-black/55 p-4 text-neutral-900 dark:text-neutral-100" onClick={() => onChoose(null)}>
      <div
        role="alertdialog"
        data-testid="conflict-dialog"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm space-y-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5 shadow-2xl"
      >
        <h3 className="text-sm font-semibold">{t('finder.conflictTitle', { count: names.length })}</h3>
        <ul className="max-h-32 overflow-y-auto no-scrollbar text-xs text-neutral-600 dark:text-neutral-400">
          {names.slice(0, 50).map((name) => (
            <li key={name} className="truncate">{name}</li>
          ))}
          {names.length > 50 && <li>…</li>}
        </ul>
        <p className="text-[11px] text-neutral-500">{t('finder.conflictHint')}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={`${button} mr-auto`} onClick={() => onChoose(null)}>{t('panel.cancel')}</button>
          <button type="button" data-testid="conflict-skip" className={button} onClick={() => onChoose('skip')}>{t('finder.skip')}</button>
          <button type="button" data-testid="conflict-replace" className={button} onClick={() => onChoose('replace')}>{t('finder.replace')}</button>
          <button type="button" data-testid="conflict-keep" className="monolith-accent rounded-lg border px-3 py-1.5 text-xs font-medium" onClick={() => onChoose('keep')}>{t('finder.keepBoth')}</button>
        </div>
      </div>
    </div>,
    document.body
  );
};
