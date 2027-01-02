import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, FileText, X } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import type { DownloadActivityPayload, FileEntry } from '../../types/monolith';
import { getFileStreamUrl } from '../../utils/api';
import { formatBytes } from '../../utils/format';
import { usePersistentVolume } from '../../utils/mediaVolume';

interface FilePreviewModalProps {
  file: FileEntry;
  onClose: () => void;
  onRecordDownload?: (payload: DownloadActivityPayload) => void;
}

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({ file, onClose, onRecordDownload }) => {
  const { t, formatRelativeTime } = useI18n();
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState('');
  const streamUrl = getFileStreamUrl({
    scope: file.scope,
    diskId: file.diskId,
    relPath: file.relPath,
    ownerUserId: file.ownerUserId,
    download: false,
  });
  const downloadUrl = getFileStreamUrl({
    scope: file.scope,
    diskId: file.diskId,
    relPath: file.relPath,
    ownerUserId: file.ownerUserId,
    download: true,
  });

  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const videoVolume = usePersistentVolume('monolith.videos.volume', 1, videoRef);
  const audioVolume = usePersistentVolume('monolith.music.volume', 0.9, audioRef);

  const ext = file.extension.toLowerCase();
  // The server converts formats the browser cannot read (TIFF, HEIC, RAW, WMA, ...).
  const isImage = file.category === 'image' && ext !== 'svg';
  const isVideo = file.category === 'video';
  const isAudio = file.category === 'audio';
  const isPdf = ext === 'pdf';
  const isText = ['txt', 'md', 'json', 'csv', 'log'].includes(ext);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (!isText) return;
    let active = true;
    fetch(streamUrl, { credentials: 'include' })
      .then((res) => {
        if (!res.ok) throw new Error('Unable to load text preview.');
        return res.text();
      })
      .then((txt) => {
        if (active) setTextContent(txt.slice(0, 250000));
      })
      .catch((err: Error) => {
        if (active) setTextError(err.message);
      });
    return () => {
      active = false;
    };
  }, [isText, streamUrl]);

  return createPortal(
    <div
      role="dialog"
      aria-label={`Preview ${file.name}`}
      className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 sm:p-6 text-neutral-900 dark:text-neutral-100"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 shadow-2xl">
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-neutral-200 dark:border-neutral-800 px-4 sm:px-5">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-neutral-900 dark:text-white">{file.name}</h2>
            <p className="text-xs text-neutral-500 dark:text-neutral-400 tabular-nums">
              {formatBytes(file.sizeBytes)} · {file.mimeType} · {formatRelativeTime(file.modifiedAt)}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={downloadUrl}
              download={file.name}
              onClick={() =>
                onRecordDownload?.({
                  name: file.name,
                  scope: file.scope,
                  diskId: file.diskId,
                  diskLabel: file.diskLabel,
                  relPath: file.relPath,
                  sizeBytes: file.sizeBytes,
                })
              }
              className="monolith-btn inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium text-neutral-900 dark:text-neutral-100 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <Download className="w-3.5 h-3.5" />
              {t('preview.download')}
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className="flex h-9 w-9 items-center justify-center rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 text-neutral-700 dark:text-neutral-300"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-auto bg-neutral-100 dark:bg-neutral-900/60 flex items-center justify-center p-4">
          {isImage && (
            <img
              src={streamUrl}
              alt={file.name}
              referrerPolicy="no-referrer"
              className="max-h-full max-w-full rounded-lg object-contain shadow-lg"
            />
          )}

          {isVideo && (
            <video
              ref={videoVolume.attach}
              onVolumeChange={videoVolume.onVolumeChange}
              src={streamUrl}
              controls
              autoPlay
              className="max-h-full max-w-full rounded-lg bg-black shadow-lg"
            />
          )}

          {isAudio && (
            <div className="w-full max-w-md rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-6 text-center shadow">
              <p className="text-sm font-semibold mb-4 truncate">{file.name}</p>
              <audio
                ref={audioVolume.attach}
                onVolumeChange={audioVolume.onVolumeChange}
                src={streamUrl}
                controls
                className="w-full"
              />
            </div>
          )}

          {isPdf && (
            <iframe
              src={streamUrl}
              title={file.name}
              className="h-full w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white"
            />
          )}

          {isText && (
            <div className="h-full w-full overflow-auto rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-5">
              {textError ? (
                <p className="text-sm text-neutral-500">{textError}</p>
              ) : textContent === null ? (
                <p className="text-sm text-neutral-500">{t('preview.loading')}</p>
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-neutral-800 dark:text-neutral-200">
                  {textContent}
                </pre>
              )}
            </div>
          )}

          {!isImage && !isVideo && !isAudio && !isPdf && !isText && (
            <div className="text-center max-w-sm">
              <FileText className="w-10 h-10 mx-auto text-neutral-400 mb-3" />
              <p className="text-sm font-medium text-neutral-900 dark:text-white mb-1">
                {t('preview.notAvailableTitle', { ext: ext || 'binary' })}
              </p>
              <p className="text-xs text-neutral-500 dark:text-neutral-400 mb-4">
                {t('preview.notAvailableDesc')}
              </p>
              <a
                href={downloadUrl}
                download={file.name}
                onClick={() =>
                  onRecordDownload?.({
                    name: file.name,
                    scope: file.scope,
                    diskId: file.diskId,
                    diskLabel: file.diskLabel,
                    relPath: file.relPath,
                    sizeBytes: file.sizeBytes,
                  })
                }
                className="monolith-accent inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium"
              >
                <Download className="w-3.5 h-3.5" />
                {t('preview.downloadFile', { name: file.name })}
              </a>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
