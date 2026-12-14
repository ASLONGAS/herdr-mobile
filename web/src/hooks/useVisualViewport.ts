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
 * Syncs CSS `--app-height` and `--vv-top` with `window.visualViewport` when the
 * mobile software keyboard is open (using rAF deduplication and never fighting
 * iOS WebKit with `window.scrollTo(0, 0)` on IME keystrokes), and computes
 * `--safe-top-effective` on mount / orientation changes so iOS standalone PWAs
 * never get their header clipped under the status bar / Dynamic Island.
 */
export function useVisualViewport() {
  useEffect(() => {
    const rootStyle = document.documentElement.style;

    const updateSafeTop = () => {
      const isIos = detectIsIosDevice();
      const isStandalone = detectIsStandalonePwa();
      const probedTop = measureEnvSafeAreaTop();

      if (isIos && isStandalone) {
        const isPortrait = window.innerHeight >= window.innerWidth;
        const maxScreenDim = Math.max(window.screen?.width ?? 0, window.screen?.height ?? 0);
        const isIpad =
          /iPad/.test(navigator.userAgent || '') ||
          (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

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
        rootStyle.setProperty('--safe-top-effective', `${effectiveTop}px`);
      } else if (probedTop > 0) {
        rootStyle.setProperty('--safe-top-effective', `${Math.round(probedTop)}px`);
      } else {
        rootStyle.setProperty('--safe-top-effective', 'env(safe-area-inset-top, 0px)');
      }
    };

    const vv = window.visualViewport;
    let rafId = 0;
    let lastKeyboardOpen = false;
    let lastAppliedHeight = -1;
    let lastAppliedTop = -1;
    let lastOrientationPortrait = window.innerHeight >= window.innerWidth;

    const applyViewport = () => {
      rafId = 0;
      if (!vv) return;

      const keyboardDelta = window.innerHeight - vv.height;
      const isKeyboardOpen = keyboardDelta >= 100;

      if (isKeyboardOpen) {
        const nextHeight = Math.round(vv.height);
        const nextTop = Math.max(0, Math.round(vv.offsetTop));

        // Ignore 1px IME candidate-bar subpixel jitter so the composer stays rock-steady
        if (!lastKeyboardOpen || Math.abs(nextHeight - lastAppliedHeight) >= 2) {
          rootStyle.setProperty('--app-height', `${nextHeight}px`);
          lastAppliedHeight = nextHeight;
        }
        if (!lastKeyboardOpen || Math.abs(nextTop - lastAppliedTop) >= 2) {
          rootStyle.setProperty('--vv-top', `${nextTop}px`);
          lastAppliedTop = nextTop;
        }
      } else {
        if (lastKeyboardOpen || lastAppliedHeight !== -1) {
          rootStyle.setProperty('--app-height', '100dvh');
          lastAppliedHeight = -1;
        }
        if (lastKeyboardOpen || lastAppliedTop !== 0) {
          rootStyle.setProperty('--vv-top', '0px');
          lastAppliedTop = 0;
        }
        // Only reset document scroll ONCE when the keyboard closes (never while typing)
        if (lastKeyboardOpen && (vv.offsetTop > 0 || window.scrollY > 0)) {
          window.scrollTo(0, 0);
        }
      }

      lastKeyboardOpen = isKeyboardOpen;
    };

    const scheduleViewportUpdate = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(applyViewport);
    };

    const handleOrientationOrWindowResize = () => {
      const nextPortrait = window.innerHeight >= window.innerWidth;
      if (nextPortrait !== lastOrientationPortrait) {
        lastOrientationPortrait = nextPortrait;
        updateSafeTop();
      }
      scheduleViewportUpdate();
    };

    updateSafeTop();
    applyViewport();

    vv?.addEventListener('resize', scheduleViewportUpdate);
    vv?.addEventListener('scroll', scheduleViewportUpdate);
    window.addEventListener('resize', handleOrientationOrWindowResize);
    window.addEventListener('orientationchange', updateSafeTop);

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      vv?.removeEventListener('resize', scheduleViewportUpdate);
      vv?.removeEventListener('scroll', scheduleViewportUpdate);
      window.removeEventListener('resize', handleOrientationOrWindowResize);
      window.removeEventListener('orientationchange', updateSafeTop);
    };
  }, []);
}
