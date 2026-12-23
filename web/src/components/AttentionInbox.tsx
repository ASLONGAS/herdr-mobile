import { useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { snoozedUntil } from '../../../server/src/alert-schedule';
import { api, type AttentionData } from '../api';
import type { MachineSummary } from '../types';
import type { UsePushNotificationsResult } from '../hooks/usePushNotifications';
import { UsageDashboard } from './UsageDashboard';

interface Props {
  machines: MachineSummary[];
  push: UsePushNotificationsResult;
  onOpen: (machineId: string, paneId: string) => void;
  onClose: () => void;
}

const tabs = ['Inbox', 'Timeline', 'Usage'] as const;
const button = 'rounded-lg border border-white/10 px-2.5 py-2 text-xs hover:bg-white/10 disabled:opacity-50';

export function AttentionInbox({ machines, push, onOpen, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<typeof tabs[number]>('Inbox');
  const [all, setAll] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [refresh, setRefresh] = useState(0);
  const [results, setResults] = useState<Record<string, AttentionData>>({});
  // Machine connection flags can change on every poll. Restart only for membership changes.
  const ids = JSON.stringify(machines.map((m) => m.id));
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    if (tab === 'Usage') return;
    const controller = new AbortController();
    const { signal } = controller;
    const timers = new Map<string, number>();
    async function poll(id: string) {
      if (!document.hidden) {
        const result = await api.attention(id, signal).catch(() => null);
        if (signal.aborted) return;
        setResults((prev) => ({
          ...prev, [id]: result ?? { sessions: null, activity: prev[id]?.activity ?? [] },
        }));
        setNow(Date.now());
      }
      timers.set(id, window.setTimeout(() => void poll(id), 10000));
    }
    for (const id of JSON.parse(ids) as string[]) void poll(id);
    return () => {
      controller.abort();
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [ids, refresh, tab]);

  const rows = machines.flatMap((machine) => (results[machine.id]?.sessions ?? []).map((session) => ({
    ...session, machine, until: snoozedUntil(push.prefs, machine.id, session.paneId),
  })));
  const waiting = rows.filter((s) => s.status === 'blocked' && s.until <= now);
  const snoozed = rows.filter((s) => s.until > now);
  const timeline = machines.flatMap((machine) =>
    (results[machine.id]?.activity ?? []).map((item) => ({ ...item, machine })),
  ).sort((a, b) => b.at - a.at);

  function snooze(machineId: string, paneId: string, duration: string) {
    const time = Date.now();
    const snoozes = (push.prefs.snoozes ?? []).filter((s) =>
      s.until > time && (s.machineId !== machineId || s.paneId !== paneId));
    if (duration !== 'off') {
      const tomorrow = new Date(time);
      tomorrow.setDate(tomorrow.getDate() + 1);
      const until = duration === 'tomorrow' ? tomorrow.setHours(9, 0, 0, 0) : time + Number(duration) * 60000;
      snoozes.unshift({ machineId, paneId, until });
    }
    setNow(time);
    void push.updatePrefs({ snoozes });
  }

  function card({ machine, paneId, title, agent, status, archived, until }: typeof rows[number]) {
    const paused = until > now;
    return (
      <div key={JSON.stringify([machine.id, paneId])} className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] p-3">
        <button className="min-w-0 flex-1 text-left" onClick={() => onOpen(machine.id, paneId)}>
          <span className="block truncate text-xs text-zinc-400">{machine.label} · {agent || paneId}</span>
          <span className="block truncate font-semibold">{title}</span>
          <span className={status === 'blocked' ? 'text-xs text-amber-300' : 'text-xs text-zinc-400'}>
            {status}{archived && ' · Archived'}
          </span>
          {paused && <span className="block text-xs text-violet-300">Until {new Date(until).toLocaleString()}</span>}
        </button>
        <select className={`${button} max-w-28 bg-zinc-900`} disabled={push.busy} aria-label={`Snooze ${title}`}
          value="" onChange={(e) => snooze(machine.id, paneId, e.target.value)}>
          <option value="" disabled>{paused ? 'Snoozed' : 'Snooze'}</option>
          {paused && <option value="off">Resume</option>}
          <option value="15">15 minutes</option>
          <option value="60">1 hour</option>
          <option value="tomorrow">Tomorrow 9 AM</option>
        </select>
      </div>
    );
  }

  return (
    <dialog ref={dialog} aria-label="Attention inbox" onCancel={onClose}
      className="m-auto w-[min(94vw,32rem)] rounded-2xl border border-white/10 bg-[#111115] text-sm text-zinc-100 backdrop:bg-black/75">
      <div className="flex max-h-[85dvh] flex-col">
        <header className="space-y-3 border-b border-white/10 p-4">
          <div className="flex items-center gap-2">
            <h2 className="flex-1 text-base font-semibold">Attention inbox</h2>
            {tab !== 'Usage' && <button className={button} aria-label="Refresh inbox" onClick={() => setRefresh((n) => n + 1)}><RefreshCw size={16} /></button>}
            <button className={button} aria-label="Close inbox" onClick={onClose}><X size={16} /></button>
          </div>
          <div className="flex gap-1">
            {tabs.map((name) => <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}
              className={`${button} flex-1 aria-pressed:bg-violet-500/25 aria-pressed:text-violet-200`}>
              {name}{name === 'Inbox' && ` (${waiting.length})`}
            </button>)}
          </div>
        </header>
        <div key={tab} className="space-y-3 overflow-y-auto p-4">
          {tab !== 'Usage' && machines.map(({ id, label }) => !results[id]?.sessions && (
            <p key={id} className="break-words text-xs text-zinc-400">{label}: {results[id] ? 'Unavailable' : 'Checking…'}</p>
          ))}
          {tab === 'Inbox' && <>
            <label className="flex items-center gap-2 text-xs text-zinc-300">
              <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show all sessions
            </label>
            {push.error && <p role="alert" className="text-xs text-red-300">{push.error}</p>}
            {(all ? rows.filter((s) => s.until <= now) : waiting).map(card)}
            {!all && !waiting.length && machines.length > 0 && machines.every((m) => results[m.id]?.sessions) &&
              <p className="text-zinc-400">No sessions need your attention right now.</p>}
            {snoozed.length > 0 && <h3 className="text-xs font-semibold text-violet-300">Snoozed on this device</h3>}
            {snoozed.map(card)}
          </>}
          {tab === 'Timeline' && <>
            <p className="text-xs text-zinc-400">Last 100 status changes observed per machine since the bridge started.</p>
            {!timeline.length && <p>No changes recorded yet.</p>}
            {timeline.map(({ machine, paneId, title, status, at }, i) => (
              <button key={i} className="block w-full border-b border-white/10 pb-2 text-left disabled:opacity-60"
                disabled={!results[machine.id]?.sessions?.some((s) => s.paneId === paneId)}
                onClick={() => onOpen(machine.id, paneId)}>
                <span className="block truncate text-xs text-zinc-400">{new Date(at).toLocaleString()} · {machine.label}</span>
                <span className="block truncate">{status} · {title}</span>
              </button>
            ))}
          </>}
          {tab === 'Usage' && <UsageDashboard />}
        </div>
      </div>
    </dialog>
  );
}
