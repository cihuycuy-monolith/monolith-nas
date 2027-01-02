import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type MenuItem = {
  label: string;
  onSelect: () => void;
  testId?: string;
  checked?: boolean;
  disabled?: boolean;
} | 'separator';

/** A text-only menu at a screen position, used for right-click and "..." menus. */
export const PopupMenu: React.FC<{ x: number; y: number; items: MenuItem[]; onClose: () => void }> = ({ x, y, items, onClose }) => {
  const ref = useRef<HTMLDivElement>(null);
  // Windows mengirim "contextmenu" setelah tombol kanan dilepas, jadi klik yang membuka
  // menu ini bisa sampai ke sini. Hanya klik baru (ditekan di sini) yang menutup menu.
  const pressedHere = useRef(false);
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
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        pressedHere.current = true;
      }}
      onContextMenu={(e) => {
        // Event portal tetap merambat di pohon React; jangan sampai desktop membuka menunya.
        e.preventDefault();
        e.stopPropagation();
        if (pressedHere.current && !ref.current?.contains(e.target as Node)) onClose();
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
              disabled={item.disabled}
              onClick={() => {
                onClose();
                item.onSelect();
              }}
              className={`flex w-full items-center rounded-md px-3 py-1.5 text-left text-xs disabled:opacity-40 ${
                item.disabled ? 'cursor-default' : 'monolith-menu-item'
              } ${item.checked ? 'monolith-accent' : ''}`}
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
