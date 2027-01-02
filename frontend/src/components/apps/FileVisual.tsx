import React, { useState } from 'react';
import type { FileEntry, FileScope } from '../../types/monolith';
import { getFileThumbUrl } from '../../utils/api';

/** Selembar dokumen seperti di Finder; di grid memuat akhiran nama berkasnya. */
const DocumentIcon: React.FC<{ ext: string; large: boolean }> = ({ ext, large }) => (
  <svg viewBox="0 0 48 60" aria-hidden="true" className={large ? 'h-[76px] w-[61px] drop-shadow' : 'h-5 w-4'}>
    <path d="M4 1h28l15 15v39a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4V5a4 4 0 0 1 4-4z" fill="#ffffff" stroke="#c7c7cc" strokeWidth={large ? 1 : 2.5} />
    <path d="M32 1v11a4 4 0 0 0 4 4h11z" fill="#e5e5ea" stroke="#c7c7cc" strokeWidth={large ? 1 : 2.5} />
    {large && ext && (
      <text x="24" y="46" textAnchor="middle" fontSize={ext.length > 5 ? 8 : 11} fontWeight="600" fill="#8e8e93">
        .{ext.slice(0, 7)}
      </text>
    )}
  </svg>
);

interface FileVisualProps {
  entry: FileEntry;
  scope: FileScope;
  diskId?: string;
  large?: boolean;
}

/** Ikon atau gambar kecil apa adanya, tanpa kartu pembungkus. */
export const FileVisual: React.FC<FileVisualProps> = ({ entry, scope, diskId, large = false }) => {
  const [failed, setFailed] = useState('');
  const icon = (name: string) => (
    <img
      src={`/icons/${name}.png`}
      alt=""
      draggable={false}
      className={large ? 'h-[76px] w-[76px] object-contain' : 'h-5 w-5 object-contain'}
    />
  );
  const box = large ? 'flex h-[80px] w-[104px] items-end justify-center' : 'flex h-6 w-7 shrink-0 items-center justify-center';

  let content: React.ReactNode;
  const hasPreview = (entry.category === 'image' || entry.category === 'video') && entry.extension !== 'svg';
  const src = hasPreview
    ? `${getFileThumbUrl({ scope, diskId, relPath: entry.relPath })}&v=${encodeURIComponent(entry.modifiedAt)}`
    : '';
  if (entry.isDir) content = icon('folder');
  else if (entry.category === 'audio') content = icon('music');
  else if (hasPreview && failed !== src) {
    content = (
      <img
        src={src}
        alt=""
        draggable={false}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(src)}
        className={`max-h-full max-w-full rounded-[3px] border border-black/15 dark:border-white/25 ${large ? 'shadow-sm' : ''}`}
      />
    );
  } else content = <DocumentIcon ext={entry.extension} large={large} />;

  return <span className={box}>{content}</span>;
};
