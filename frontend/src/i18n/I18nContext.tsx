import React, { createContext, useCallback, useContext, useEffect, useMemo } from 'react';
import type { SystemLanguageCode } from '../types/monolith';
import {
  normalizeLanguageCode,
  translate,
  type TranslationKey,
} from './translations';

interface I18nContextValue {
  language: SystemLanguageCode;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  formatRelativeTime: (isoDate: string) => string;
  formatDateTime: (isoDate: string) => string;
  formatTimelineDate: (isoDate: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  language: 'en-US',
  t: (key, params) => translate('en-US', key, params),
  formatRelativeTime: (iso) => iso,
  formatDateTime: (iso) => iso,
  formatTimelineDate: (iso) => iso,
});

export const I18nProvider: React.FC<{
  language: string | SystemLanguageCode;
  children: React.ReactNode;
}> = ({ language, children }) => {
  const normalized = normalizeLanguageCode(language);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = normalized;
    }
  }, [normalized]);

  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) =>
      translate(normalized, key, params),
    [normalized]
  );

  const formatRelativeTime = useCallback(
    (isoDate: string): string => {
      const date = new Date(isoDate);
      if (Number.isNaN(date.getTime())) return isoDate;
      const diffSec = Math.round((date.getTime() - Date.now()) / 1000);
      const absSec = Math.abs(diffSec);
      try {
        const rtf = new Intl.RelativeTimeFormat(normalized, { numeric: 'auto' });
        if (absSec < 60) return rtf.format(0, 'second');
        const diffMin = Math.round(diffSec / 60);
        if (Math.abs(diffMin) < 60) return rtf.format(diffMin, 'minute');
        const diffHours = Math.round(diffMin / 60);
        if (Math.abs(diffHours) < 24) return rtf.format(diffHours, 'hour');
        const diffDays = Math.round(diffHours / 24);
        if (Math.abs(diffDays) < 7) return rtf.format(diffDays, 'day');
      } catch {
        // fallback below
      }
      return date.toLocaleDateString(normalized, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    },
    [normalized]
  );

  const formatDateTime = useCallback(
    (isoDate: string): string => {
      const date = new Date(isoDate);
      if (Number.isNaN(date.getTime())) return isoDate;
      try {
        return date.toLocaleString(normalized);
      } catch {
        return date.toLocaleString();
      }
    },
    [normalized]
  );

  const formatTimelineDate = useCallback(
    (isoDate: string): string => {
      const date = new Date(isoDate);
      if (Number.isNaN(date.getTime())) return isoDate;
      try {
        const parts = new Intl.DateTimeFormat(normalized, {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }).formatToParts(date);
        const year = parts.find((p) => p.type === 'year')?.value || String(date.getFullYear());
        const month = parts.find((p) => p.type === 'month')?.value || String(date.getMonth() + 1);
        const day = parts.find((p) => p.type === 'day')?.value || String(date.getDate());
        return `${year} ${month} ${day}`;
      } catch {
        return `${date.getFullYear()} ${date.toLocaleString('en-US', { month: 'long' })} ${date.getDate()}`;
      }
    },
    [normalized]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      language: normalized,
      t,
      formatRelativeTime,
      formatDateTime,
      formatTimelineDate,
    }),
    [normalized, t, formatRelativeTime, formatDateTime, formatTimelineDate]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
