import React, { useState } from 'react';

interface MediaThumbProps {
  src: string;
  alt: string;
  fallback: React.ReactNode;
}

/** Grid thumbnail served by /api/files/thumb, with an icon when there is none. */
export const MediaThumb: React.FC<MediaThumbProps> = ({ src, alt, fallback }) => {
  const [failedSrc, setFailedSrc] = useState('');

  if (failedSrc === src) {
    return <div className="flex h-full w-full items-center justify-center text-neutral-400">{fallback}</div>;
  }
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(src)}
      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
    />
  );
};
