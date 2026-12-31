/**
 * Keeps interface icons and artwork from being dragged into another tab or saved from
 * the right-click menu. The user's own files keep the normal browser behaviour.
 */
export function protectAssets() {
  const isArtwork = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLImageElement) return !target.src.includes('/api/files/');
    return Boolean(target.closest('svg'));
  };

  document.addEventListener('dragstart', (event) => {
    const target = event.target;
    // Rows and tiles that are meant to be dragged stay draggable.
    if (target instanceof Element && (isArtwork(target) || target instanceof HTMLAnchorElement) && !target.closest('[draggable="true"]')) {
      event.preventDefault();
    }
  });

  document.addEventListener('contextmenu', (event) => {
    if (isArtwork(event.target)) event.preventDefault();
  });
}
