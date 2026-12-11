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
      const height = Math.round(vv.height);
      document.documentElement.style.setProperty('--app-height', `${height}px`);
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
