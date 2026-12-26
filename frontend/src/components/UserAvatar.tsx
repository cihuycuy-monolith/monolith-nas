import React, { useEffect, useState } from 'react';
import { User as UserIcon } from 'lucide-react';

interface UserAvatarProps {
  displayName?: string | null;
  username?: string | null;
  avatarUrl?: string | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<UserAvatarProps['size']>, { box: string; text: string; icon: string }> = {
  xs: { box: 'h-6 w-6 rounded-md', text: 'text-[10px]', icon: 'w-3 h-3' },
  sm: { box: 'h-8 w-8 rounded-lg', text: 'text-xs', icon: 'w-4 h-4' },
  md: { box: 'h-10 w-10 rounded-xl', text: 'text-xs', icon: 'w-4 h-4' },
  lg: { box: 'h-14 w-14 rounded-2xl', text: 'text-base', icon: 'w-6 h-6' },
  xl: { box: 'h-16 w-16 rounded-2xl', text: 'text-lg', icon: 'w-7 h-7' },
};

export const UserAvatar: React.FC<UserAvatarProps> = ({
  displayName,
  username,
  avatarUrl,
  size = 'sm',
  className = '',
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [avatarUrl]);

  const label = (displayName || username || 'M').trim();
  const initials = label
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');

  const dims = SIZE_CLASSES[size];

  return (
    <div
      className={`${dims.box} relative shrink-0 overflow-hidden flex items-center justify-center bg-neutral-900 dark:bg-white text-white dark:text-neutral-950 font-semibold ${dims.text} ${className}`}
    >
      {avatarUrl && !imgFailed ? (
        <img
          src={avatarUrl}
          alt={label}
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : initials ? (
        <span>{initials}</span>
      ) : (
        <UserIcon className={dims.icon} />
      )}
    </div>
  );
};
