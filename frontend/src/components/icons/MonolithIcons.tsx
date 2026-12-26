import React from 'react';

interface IconProps {
  className?: string;
  strokeWidth?: number;
}

export const TrashEmptyIcon: React.FC<IconProps> = ({ className = 'w-4 h-4', strokeWidth = 1.75 }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M4 7h16" />
    <path d="M9 7V4.8c0-.44.36-.8.8-.8h4.4c.44 0 .8.36.8.8V7" />
    <path d="M6.2 7l1 12.2a1.8 1.8 0 0 0 1.8 1.65h6a1.8 1.8 0 0 0 1.8-1.65L17.8 7" />
    <path d="M10.2 11.2v5.4" />
    <path d="M13.8 11.2v5.4" />
  </svg>
);

export const TrashFullIcon: React.FC<IconProps> = ({ className = 'w-4 h-4', strokeWidth = 1.75 }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    {/* Crumpled/protruding files at top of bin */}
    <path d="M7.5 7.5L8.6 3.8l3.1 1.1L14.2 3l2.3 4.5" fill="currentColor" fillOpacity="0.22" />
    <path d="M10.8 7.5L12.1 4.4l2.7 1.4" />
    {/* Bin rim */}
    <path d="M4 7.5h16" />
    {/* Filled bin body */}
    <path
      d="M6.1 7.5l1.05 11.85a1.8 1.8 0 0 0 1.8 1.65h6.1a1.8 1.8 0 0 0 1.8-1.65L17.9 7.5H6.1Z"
      fill="currentColor"
      fillOpacity="0.18"
    />
    <path d="M9.6 11.5v5.3" />
    <path d="M12 11.5v5.3" />
    <path d="M14.4 11.5v5.3" />
  </svg>
);

export const HomeLocationIcon: React.FC<IconProps> = ({ className = 'w-4 h-4', strokeWidth = 1.75 }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M3.5 10.5L12 3.5l8.5 7" />
    <path d="M5.5 9.5V19.2c0 .72.58 1.3 1.3 1.3h10.4c.72 0 1.3-.58 1.3-1.3V9.5" />
    <path d="M9.5 20.5v-5.7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v5.7" />
  </svg>
);

export const DiskPartitionIcon: React.FC<IconProps> = ({ className = 'w-4 h-4', strokeWidth = 1.75 }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.6" />
    <path d="M3.5 14.5h17" />
    <circle cx="7.5" cy="17" r="0.9" fill="currentColor" stroke="none" />
    <path d="M11 17h5.5" />
    <path d="M8 9.5h8" strokeOpacity="0.65" />
  </svg>
);

export const PermanentFolderIcon: React.FC<IconProps> = ({ className = 'w-4 h-4', strokeWidth = 1.75 }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M3.5 6.5a2 2 0 0 1 2-2h4.2l1.8 2.2h7a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V6.5Z" />
    <rect x="9.5" y="11" width="5" height="4" rx="0.9" fill="currentColor" fillOpacity="0.2" />
    <path d="M10.7 11v-1a1.3 1.3 0 0 1 2.6 0v1" />
  </svg>
);
