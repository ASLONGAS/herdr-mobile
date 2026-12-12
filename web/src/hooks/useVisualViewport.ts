import { useEffect } from 'react';

/**
 * Syncs CSS `--app-height` with `window.visualViewport.height` on iOS/mobile
 * so the bottom composer stays neatly docked above the software keyboard.
 */
export function useVisualViewport() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;

    const update = () => {
      const keyboardDelta = window.innerHeight - vv.height;
      // Only lock to pixel visualViewport height when the software keyboard is open;
      // otherwise let 100dvh fill the full edge-to-edge screen (including iOS safe areas).
      if (keyboardDelta >= 100) {
        const height = Math.round(vv.height);
        document.documentElement.style.setProperty('--app-height', `${height}px`);
      } else {
        document.documentElement.style.setProperty('--app-height', '100dvh');
      }
      if (vv.offsetTop > 0) {
        window.scrollTo(0, 0);
      }
    };

    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    window.addEventListener('orientationchange', update);

    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      window.removeEventListener('orientationchange', update);
    };
  }, []);
}
