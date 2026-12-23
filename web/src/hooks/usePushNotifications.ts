import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { parseSchedule } from '../../../server/src/alert-schedule';
import type { PushPreferences, PushSubscriptionPayload } from '../types';

const STORAGE_KEY = 'herdr_push_prefs';

const DEFAULT_PREFS: PushPreferences = {
  enabled: false,
  notifyBlocked: true,
  notifyDone: true,
};

function loadStoredPrefs(): { prefs: PushPreferences; hasStored: boolean } {
  if (typeof window === 'undefined') {
    return { prefs: { ...DEFAULT_PREFS }, hasStored: false };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { prefs: { ...DEFAULT_PREFS }, hasStored: false };
    }
    const parsed = JSON.parse(raw) as Partial<PushPreferences>;
    return {
      hasStored: true,
      prefs: {
        enabled: Boolean(parsed.enabled),
        ...parseSchedule(parsed),
        notifyBlocked:
          typeof parsed.notifyBlocked === 'boolean' ? parsed.notifyBlocked : DEFAULT_PREFS.notifyBlocked,
        notifyDone:
          typeof parsed.notifyDone === 'boolean' ? parsed.notifyDone : DEFAULT_PREFS.notifyDone,
      },
    };
  } catch {
    return { prefs: { ...DEFAULT_PREFS }, hasStored: false };
  }
}

function saveStoredPrefs(prefs: PushPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function detectIsIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

function detectIsStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function extractSubscriptionPayload(sub: PushSubscription): PushSubscriptionPayload | null {
  const json = sub.toJSON();
  const endpoint = json.endpoint || sub.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) return null;
  return {
    endpoint,
    keys: { p256dh, auth },
  };
}

async function ensureServiceWorkerRegistration(): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.register('/sw.js');
  if (reg.active) {
    return reg;
  }
  try {
    return await navigator.serviceWorker.ready;
  } catch {
    return reg;
  }
}

export interface PushActionResult {
  ok: boolean;
  error?: string;
}

export interface UsePushNotificationsResult {
  isIos: boolean;
  isStandalone: boolean;
  needsHomeScreenInstall: boolean;
  pushSupported: boolean;
  notificationSupported: boolean;
  permission: NotificationPermission;
  subscribed: boolean;
  fallbackOnly: boolean;
  isActive: boolean;
  endpoint: string | null;
  prefs: PushPreferences;
  busy: boolean;
  error: string | null;
  enablePush: (initialPrefs?: Partial<PushPreferences>) => Promise<PushActionResult>;
  disablePush: () => Promise<void>;
  updatePrefs: (partial: Partial<PushPreferences>) => Promise<PushActionResult>;
  sendTest: () => Promise<PushActionResult>;
  clearError: () => void;
}

export function usePushNotifications(authenticated = true): UsePushNotificationsResult {
  const isIos = useMemo(() => detectIsIos(), []);
  const isStandalone = useMemo(() => detectIsStandalone(), []);
  const needsHomeScreenInstall = isIos && !isStandalone;

  const notificationSupported = typeof window !== 'undefined' && 'Notification' in window;
  const pushSupported =
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    notificationSupported;

  const [permission, setPermission] = useState<NotificationPermission>(() =>
    notificationSupported ? Notification.permission : 'default'
  );
  const [prefs, setPrefs] = useState<PushPreferences>(() => loadStoredPrefs().prefs);
  const [subscribed, setSubscribed] = useState(false);
  const [fallbackOnly, setFallbackOnly] = useState(() => !pushSupported && notificationSupported);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const endpointRef = useRef(endpoint);
  endpointRef.current = endpoint;

  const subscribedRef = useRef(subscribed);
  subscribedRef.current = subscribed;

  const clearError = useCallback(() => setError(null), []);

  // Always register /sw.js cleanly on mount when service workers are supported
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Service worker registration is optional (e.g. non-secure HTTP origins)
    });
  }, []);

  // Check existing browser push subscription & quietly re-sync prefs with backend once authenticated
  useEffect(() => {
    if (!authenticated || !pushSupported) return;
    let cancelled = false;

    const syncExistingSubscription = async () => {
      try {
        if (notificationSupported) {
          setPermission(Notification.permission);
        }
        const reg = await ensureServiceWorkerRegistration();
        if (cancelled) return;

        const existingSub = await reg.pushManager.getSubscription();
        if (cancelled) return;

        if (!existingSub) {
          setSubscribed(false);
          setEndpoint(null);
          // Avoid showing push as active if browser subscription no longer exists
          if (prefsRef.current.enabled) {
            const resetPrefs: PushPreferences = { ...prefsRef.current, enabled: false };
            setPrefs(resetPrefs);
            saveStoredPrefs(resetPrefs);
          }
          return;
        }

        const payload = extractSubscriptionPayload(existingSub);
        if (!payload) return;

        const stored = loadStoredPrefs();
        const syncedPrefs: PushPreferences = stored.hasStored
          ? stored.prefs
          : { ...DEFAULT_PREFS, enabled: true };

        setSubscribed(true);
        setFallbackOnly(false);
        setEndpoint(payload.endpoint);
        setPrefs(syncedPrefs);

        try {
          const res = await api.subscribePush(payload, syncedPrefs);
          if (cancelled) return;
          if (res?.prefs) {
            setPrefs(res.prefs);
            saveStoredPrefs(res.prefs);
          }
        } catch {
          // Quiet background re-sync; server may be temporarily restarting
        }
      } catch {
        // Ignore SW / PushManager lookup failures on mount
      }
    };

    void syncExistingSubscription();

    return () => {
      cancelled = true;
    };
  }, [authenticated, pushSupported, notificationSupported]);

  // Keep permission state fresh when returning from iOS / browser Settings
  useEffect(() => {
    if (!notificationSupported) return;
    const syncPermission = () => {
      if (document.visibilityState === 'visible') {
        setPermission(Notification.permission);
      }
    };
    document.addEventListener('visibilitychange', syncPermission);
    return () => document.removeEventListener('visibilitychange', syncPermission);
  }, [notificationSupported]);

  const enablePush = useCallback(
    async (initialPrefs?: Partial<PushPreferences>): Promise<PushActionResult> => {
      setError(null);

      if (needsHomeScreenInstall && !notificationSupported) {
        const msg = 'Add Herdr to your iPhone Home Screen first to enable Push Notifications.';
        setError(msg);
        return { ok: false, error: msg };
      }

      if (!notificationSupported) {
        const msg = 'Notifications are not supported in this browser.';
        setError(msg);
        return { ok: false, error: msg };
      }

      setBusy(true);
      try {
        let perm: NotificationPermission = Notification.permission;
        if (perm === 'default') {
          perm = await Notification.requestPermission();
        }
        setPermission(perm);

        if (perm !== 'granted') {
          const msg = 'Notification permission was denied in browser/iOS Settings';
          setError(msg);
          return { ok: false, error: msg };
        }

        const nextPrefs: PushPreferences = {
          ...prefsRef.current,
          ...initialPrefs,
          enabled: true,
        };

        // Fallback to lightweight in-tab notifications if Web Push isn't supported
        if (!pushSupported) {
          setFallbackOnly(true);
          setSubscribed(false);
          setEndpoint(null);
          setPrefs(nextPrefs);
          saveStoredPrefs(nextPrefs);
          return { ok: true };
        }

        const config = await api.getPushConfig();
        if (!config.supported || !config.publicKey) {
          setFallbackOnly(true);
          setSubscribed(false);
          setEndpoint(null);
          setPrefs(nextPrefs);
          saveStoredPrefs(nextPrefs);
          const msg = 'Web Push is not configured on the server; using in-tab alerts only.';
          setError(msg);
          return { ok: true, error: msg };
        }

        const reg = await ensureServiceWorkerRegistration();
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(config.publicKey),
          });
        }

        const payload = extractSubscriptionPayload(sub);
        if (!payload) {
          throw new Error('Could not read push subscription keys from browser.');
        }

        const res = await api.subscribePush(payload, nextPrefs);
        const finalPrefs = res?.prefs ?? nextPrefs;

        setEndpoint(payload.endpoint);
        setSubscribed(true);
        setFallbackOnly(false);
        setPrefs(finalPrefs);
        saveStoredPrefs(finalPrefs);

        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to enable push notifications';
        setError(msg);
        return { ok: false, error: msg };
      } finally {
        setBusy(false);
      }
    },
    [needsHomeScreenInstall, notificationSupported, pushSupported]
  );

  const disablePush = useCallback(async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const nextPrefs: PushPreferences = { ...prefsRef.current, enabled: false };
      setPrefs(nextPrefs);
      saveStoredPrefs(nextPrefs);

      const currentEndpoint = endpointRef.current;
      if (currentEndpoint) {
        await api.unsubscribePush(currentEndpoint).catch(() => {});
      }

      if (pushSupported) {
        try {
          const reg = await navigator.serviceWorker.getRegistration('/sw.js');
          const sub = await reg?.pushManager.getSubscription();
          if (sub) {
            await sub.unsubscribe();
          }
        } catch {
          // Ignore browser unsubscribe errors
        }
      }

      setSubscribed(false);
      setEndpoint(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disable push notifications');
    } finally {
      setBusy(false);
    }
  }, [pushSupported]);

  const updatePrefs = useCallback(
    async (partial: Partial<PushPreferences>): Promise<PushActionResult> => {
      setError(null);
      const nextPrefs: PushPreferences = { ...prefsRef.current, ...partial };

      // Master toggle turned ON
      if (partial.enabled === true) {
        if (subscribedRef.current && endpointRef.current && permission === 'granted') {
          setBusy(true);
          try {
            const res = await api.updatePushPreferences(endpointRef.current, nextPrefs);
            const finalPrefs = res?.prefs ?? nextPrefs;
            setPrefs(finalPrefs);
            saveStoredPrefs(finalPrefs);
            return { ok: true };
          } catch {
            // Subscription may have been purged on server; re-subscribe cleanly
            setBusy(false);
            return enablePush(nextPrefs);
          } finally {
            setBusy(false);
          }
        }
        return enablePush(nextPrefs);
      }

      // Master toggle turned OFF or sub-preference toggled
      setPrefs(nextPrefs);
      saveStoredPrefs(nextPrefs);

      if (subscribedRef.current && endpointRef.current) {
        setBusy(true);
        try {
          const res = await api.updatePushPreferences(endpointRef.current, nextPrefs);
          if (res?.prefs) {
            setPrefs(res.prefs);
            saveStoredPrefs(res.prefs);
          }
          return { ok: true };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to save notification preferences';
          setError(msg);
          return { ok: false, error: msg };
        } finally {
          setBusy(false);
        }
      }

      return { ok: true };
    },
    [permission, enablePush]
  );

  const sendTest = useCallback(async (): Promise<PushActionResult> => {
    const currentEndpoint = endpointRef.current;
    if (!currentEndpoint) {
      return { ok: false, error: 'Push notifications are not subscribed on this device yet.' };
    }
    try {
      await api.sendTestPush(currentEndpoint);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to send test push notification',
      };
    }
  }, []);

  const isActive = Boolean(
    prefs.enabled && permission === 'granted' && (subscribed || fallbackOnly)
  );

  return {
    isIos,
    isStandalone,
    needsHomeScreenInstall,
    pushSupported,
    notificationSupported,
    permission,
    subscribed,
    fallbackOnly,
    isActive,
    endpoint,
    prefs,
    busy,
    error,
    enablePush,
    disablePush,
    updatePrefs,
    sendTest,
    clearError,
  };
}
