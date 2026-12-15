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
    let settleTimers: number[] = [];
    let lastKeyboardOpen = false;
    let lastAppliedHeight = -1;
    let lastAppliedTop = -1;
    let lastOrientationPortrait = window.innerHeight >= window.innerWidth;

    const clearSettleTimers = () => {
      for (const id of settleTimers) {
        window.clearTimeout(id);
      }
      settleTimers = [];
    };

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
        if (!lastKeyboardOpen) {
          rootStyle.setProperty('--composer-safe-bottom', '0.45rem');
          document.documentElement.dataset.keyboardOpen = 'true';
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
        if (lastKeyboardOpen || document.documentElement.dataset.keyboardOpen === 'true') {
          rootStyle.removeProperty('--composer-safe-bottom');
          document.documentElement.dataset.keyboardOpen = 'false';
        }
        // Reset stale document/viewport scroll left behind by iOS keyboard dismissal (never while typing)
        if (vv.offsetTop > 0 || window.scrollY > 0) {
          window.scrollTo(0, 0);
        }
      }

      const transitionChanged = isKeyboardOpen !== lastKeyboardOpen;
      lastKeyboardOpen = isKeyboardOpen;

      if (transitionChanged) {
        clearSettleTimers();
        for (const delay of [120, 320]) {
          settleTimers.push(window.setTimeout(scheduleViewportUpdate, delay));
        }
      }
    };

    const scheduleViewportUpdate = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(applyViewport);
    };

    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'TEXTAREA' || tag === 'INPUT' || target.isContentEditable;
    };

    // iOS Safari often finishes animating the keyboard & shifting visualViewport.offsetTop
    // 200-400ms AFTER focusin/focusout without emitting a final resize event. Resyncing at
    // focus transitions (never during typing/IME keystrokes) keeps the composer locked cleanly.
    const scheduleFocusResync = (e: FocusEvent) => {
      if (!isEditableTarget(e.target)) return;
      clearSettleTimers();
      scheduleViewportUpdate();
      for (const delay of [60, 220, 420]) {
        settleTimers.push(window.setTimeout(scheduleViewportUpdate, delay));
      }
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
    document.addEventListener('focusin', scheduleFocusResync, true);
    document.addEventListener('focusout', scheduleFocusResync, true);

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      clearSettleTimers();
      vv?.removeEventListener('resize', scheduleViewportUpdate);
      vv?.removeEventListener('scroll', scheduleViewportUpdate);
      window.removeEventListener('resize', handleOrientationOrWindowResize);
      window.removeEventListener('orientationchange', updateSafeTop);
      document.removeEventListener('focusin', scheduleFocusResync, true);
      document.removeEventListener('focusout', scheduleFocusResync, true);
    };
  }, []);
}
