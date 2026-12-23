import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Loader2,
  Send,
  Share,
  Smartphone,
  X,
} from 'lucide-react';
import type { UsePushNotificationsResult } from '../hooks/usePushNotifications';

interface NotificationsModalProps {
  open: boolean;
  onClose: () => void;
  push: UsePushNotificationsResult;
}

interface SwitchProps {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}

function ToggleSwitch({ checked, disabled, label, onToggle }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 ${
        checked
          ? 'border-emerald-400/50 bg-emerald-500 shadow-[0_0_12px_rgba(16,185,129,0.35)]'
          : 'border-white/10 bg-zinc-800'
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5.5 w-5.5 transform rounded-full bg-white shadow-md transition-transform duration-200 ${
          checked ? 'translate-x-[22px]' : 'translate-x-[2px]'
        }`}
      />
    </button>
  );
}

export function NotificationsModal({ open, onClose, push }: NotificationsModalProps) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!open) {
      setTestResult(null);
      setTesting(false);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const masterDisabled =
    push.busy ||
    (push.needsHomeScreenInstall && !push.notificationSupported) ||
    (!push.pushSupported && !push.notificationSupported);

  const handleToggleMaster = async () => {
    setTestResult(null);
    await push.updatePrefs({ enabled: !push.isActive });
  };

  const handleToggleBlocked = async () => {
    await push.updatePrefs({ notifyBlocked: !push.prefs.notifyBlocked });
  };

  const handleToggleDone = async () => {
    await push.updatePrefs({ notifyDone: !push.prefs.notifyDone });
  };

  const handleSendTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    const res = await push.sendTest();
    setTesting(false);
    if (res.ok) {
      setTestResult({ ok: true, message: 'Test push sent!' });
    } else {
      setTestResult({ ok: false, message: res.error || 'Failed to send test push' });
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Notifications"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88dvh] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-white/10 bg-[#111115] shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div className="flex shrink-0 justify-center pt-2.5 pb-1 sm:hidden">
          <div className="h-1 w-10 rounded-full bg-white/20" />
        </div>

        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.08] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-9 w-9 items-center justify-center rounded-xl border ${
                push.isActive
                  ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-400'
                  : 'border-white/10 bg-zinc-900 text-zinc-400'
              }`}
            >
              <Bell className="h-4.5 w-4.5" />
            </div>
            <div className="flex items-center gap-2">
              <h2 className="text-[16px] font-semibold tracking-tight text-zinc-50">
                Notifications
              </h2>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                  push.isActive
                    ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                    : 'border-white/10 bg-zinc-800/80 text-zinc-400'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    push.isActive ? 'bg-emerald-400' : 'bg-zinc-500'
                  }`}
                />
                {push.isActive ? 'Active' : 'Off'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close notifications"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-400 transition-colors hover:bg-white/[0.07] hover:text-zinc-100"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {/* iOS Safari regular tab banner */}
          {push.needsHomeScreenInstall && (
            <div className="flex items-start gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-left">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-300">
                <Share className="h-4 w-4" />
              </div>
              <div className="space-y-1 text-xs leading-relaxed">
                <p className="font-semibold text-amber-200">
                  Install to Home Screen for iPhone Push
                </p>
                <p className="text-amber-100/80">
                  On iOS, tap <span className="font-medium text-amber-100">Share → Add to Home Screen</span>, then open Herdr from your Home Screen icon to receive lock-screen alerts.
                </p>
              </div>
            </div>
          )}

          {/* Denied permission hint */}
          {push.permission === 'denied' && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-xs leading-relaxed text-rose-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
              <div>
                <p className="font-semibold text-rose-100">Notifications are blocked</p>
                <p className="mt-0.5 text-rose-200/85">
                  Allow notifications for Herdr in your iOS Settings (Notifications → Herdr) or browser site settings, then try again.
                </p>
              </div>
            </div>
          )}

          {/* Runtime error banner */}
          {push.error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {push.error}
            </div>
          )}

          {/* Master Toggle Card */}
          <div className="rounded-2xl border border-white/[0.09] bg-[#0c0c10] p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-[14px] font-semibold text-zinc-100">Push Notifications</p>
                  {push.busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">
                  {push.fallbackOnly && push.isActive
                    ? 'In-tab browser alerts active (Web Push unavailable on this browser)'
                    : 'Receive lock-screen & background alerts on this device'}
                </p>
              </div>
              <ToggleSwitch
                checked={push.isActive}
                disabled={masterDisabled}
                label="Toggle push notifications"
                onToggle={() => void handleToggleMaster()}
              />
            </div>
          </div>

          {/* Granular Triggers */}
          <div className="space-y-2">
            <p className="px-1 text-[11.5px] font-semibold tracking-wide text-zinc-400 uppercase">
              Notify me when…
            </p>
            <div
              className={`divide-y divide-white/[0.07] overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0c0c10] transition-opacity ${
                push.isActive ? 'opacity-100' : 'opacity-65'
              }`}
            >
              {/* Blocked / Needs Input */}
              <div className="flex items-center justify-between gap-3 px-4 py-3.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-medium text-zinc-100">
                      Agent needs input
                    </span>
                    <span className="rounded-full border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                      blocked
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    Approval prompts or questions waiting for you
                  </p>
                </div>
                <ToggleSwitch
                  checked={push.prefs.notifyBlocked}
                  disabled={push.busy}
                  label="Notify when agent needs input"
                  onToggle={() => void handleToggleBlocked()}
                />
              </div>

              {/* Done / Finished */}
              <div className="flex items-center justify-between gap-3 px-4 py-3.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-medium text-zinc-100">Task finishes</span>
                    <span className="rounded-full border border-emerald-500/25 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                      done
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    When Claude, Codex, or Copilot completes a turn
                  </p>
                </div>
                <ToggleSwitch
                  checked={push.prefs.notifyDone}
                  disabled={push.busy}
                  label="Notify when task finishes"
                  onToggle={() => void handleToggleDone()}
                />
              </div>
            </div>
          </div>

          <QuietHours push={push} />

          {/* Send Test Notification */}
          {push.isActive && push.subscribed && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => void handleSendTest()}
                disabled={testing || push.busy}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-white/12 bg-white/[0.06] text-sm font-semibold text-zinc-100 transition-all hover:border-white/20 hover:bg-white/[0.1] active:scale-[0.99] disabled:opacity-50"
              >
                {testing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                <span>{testing ? 'Sending test push…' : 'Send Test Notification'}</span>
              </button>

              {testResult && (
                <div
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium ${
                    testResult.ok
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                  }`}
                >
                  {testResult.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{testResult.message}</span>
                </div>
              )}
            </div>
          )}

          {/* Footer Note */}
          <div className="flex items-start gap-2.5 rounded-2xl border border-white/[0.06] bg-white/[0.02] p-3 text-xs leading-relaxed text-zinc-400">
            <Smartphone className="mt-0.5 h-4 w-4 shrink-0 text-zinc-500" />
            <p>
              Works even when your iPhone is locked (iOS 16.4+ PWA) and across Local &amp; remote SSH machines.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function QuietHours({ push }: { push: UsePushNotificationsResult }) {
  const schedule = push.prefs.quietHours;
  const [start, setStart] = useState(schedule?.start ?? '22:00');
  const [end, setEnd] = useState(schedule?.end ?? '08:00');
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <section className="space-y-2 rounded-xl border border-white/10 p-4">
      <h3 className="font-medium">Quiet hours</h3>
      <p className="text-xs text-zinc-400">
        {schedule ? `${schedule.start} – ${schedule.end} · ${schedule.timeZone}` : 'Off'}.
        {' '}Updates remain in the attention inbox and timeline.
      </p>
      <div className="flex flex-wrap gap-3 text-xs">
        <label>From <input type="time" className="rounded bg-zinc-800 p-1" value={start} onChange={(e) => setStart(e.target.value)} /></label>
        <label>To <input type="time" className="rounded bg-zinc-800 p-1" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
      </div>
      <div className="flex flex-wrap gap-2 text-xs">
        <button disabled={push.busy || !start || !end || start === end}
          className="rounded-lg bg-violet-500/20 px-3 py-2 text-violet-200 disabled:opacity-50"
          onClick={() => void push.updatePrefs({ quietHours: { start, end, timeZone } })}>
          Save quiet hours ({timeZone})
        </button>
        {schedule && <button disabled={push.busy} onClick={() => void push.updatePrefs({ quietHours: null })}>Turn off quiet hours</button>}
      </div>
    </section>
  );
}
