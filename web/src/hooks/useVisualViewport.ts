import { useEffect } from 'react';

function detectIsIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

function detectIsStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function measureEnvSafeAreaTop(): number {
  if (typeof document === 'undefined') return 0;
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px);';
  document.body.appendChild(probe);
  const raw = window.getComputedStyle(probe).paddingTop;
  document.body.removeChild(probe);
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Syncs CSS `--app-height` with `window.visualViewport.height` when the mobile
 * software keyboard is open, and computes `--safe-top-effective` so iOS
 * standalone PWAs never get their header clipped under the status bar / Dynamic Island
 * even when WebKit reports `env(safe-area-inset-top) === 0px`.
 */
export function useVisualViewport() {
  useEffect(() => {
    const updateSafeTop = () => {
      const isIos = detectIsIosDevice();
      const isStandalone = detectIsStandalonePwa();
      const probedTop = measureEnvSafeAreaTop();

      if (isIos && isStandalone) {
        const isPortrait = window.innerHeight >= window.innerWidth;
        const maxScreenDim = Math.max(window.screen?.width ?? 0, window.screen?.height ?? 0);
        const isIpad = /iPad/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

        let effectiveTop = probedTop > 0 ? Math.round(probedTop) + 6 : 0;
        if (isPortrait) {
          if (isIpad) {
            effectiveTop = Math.max(effectiveTop, 26);
          } else if (maxScreenDim >= 812) {
            // Notch & Dynamic Island iPhones (X/11/12/13/14/15/16 series)
            effectiveTop = Math.max(effectiveTop, 58);
          } else {
            // Compact Home-button iPhones (SE)
            effectiveTop = Math.max(effectiveTop, 26);
          }
        }
        document.documentElement.style.setProperty('--safe-top-effective', `${effectiveTop}px`);
      } else if (probedTop > 0) {
        document.documentElement.style.setProperty(
          '--safe-top-effective',
          `${Math.round(probedTop)}px`
        );
      } else {
        document.documentElement.style.setProperty(
          '--safe-top-effective',
          'env(safe-area-inset-top, 0px)'
        );
      }
    };

    const vv = window.visualViewport;
    const updateViewport = () => {
      if (vv) {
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
      }
      updateSafeTop();
    };

    updateViewport();
    vv?.addEventListener('resize', updateViewport);
    vv?.addEventListener('scroll', updateViewport);
    window.addEventListener('resize', updateSafeTop);
    window.addEventListener('orientationchange', updateSafeTop);

    return () => {
      vv?.removeEventListener('resize', updateViewport);
      vv?.removeEventListener('scroll', updateViewport);
      window.removeEventListener('resize', updateSafeTop);
      window.removeEventListener('orientationchange', updateSafeTop);
    };
  }, []);
}
