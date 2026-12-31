import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type MenuItem = {
  label: string;
  onSelect: () => void;
  testId?: string;
  checked?: boolean;
} | 'separator';

/** A text-only menu at a screen position, used for right-click and "..." menus. */
export const PopupMenu: React.FC<{ x: number; y: number; items: MenuItem[]; onClose: () => void }> = ({ x, y, items, onClose }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // Keep the whole menu on screen.
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - box.width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - box.height - 8)),
    });
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[1090]"
      onClick={onClose}
      onContextMenu={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={ref}
        role="menu"
        data-testid="popup-menu"
        style={pos}
        onClick={(e) => e.stopPropagation()}
        className="absolute min-w-[190px] max-w-[260px] rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white/95 dark:bg-neutral-900/95 monolith-glass p-1 shadow-2xl text-neutral-900 dark:text-neutral-100"
      >
        {items.map((item, index) =>
          item === 'separator' ? (
            <div key={index} role="separator" className="my-1 h-px bg-neutral-200 dark:bg-neutral-700" />
          ) : (
            <button
              key={item.label}
              type="button"
              role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
              aria-checked={item.checked}
              data-testid={item.testId}
              onClick={() => {
                onClose();
                item.onSelect();
              }}
              className={`monolith-menu-item flex w-full items-center rounded-md px-3 py-1.5 text-left text-xs ${
                item.checked ? 'monolith-accent' : ''
              }`}
            >
              {item.label}
            </button>
          )
        )}
      </div>
    </div>,
    document.body
  );
};
