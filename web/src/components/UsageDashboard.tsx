import { useEffect, useSyncExternalStore } from 'react';
import type { ChatTranscript, PaneInfo } from '../types';
import { historyLimit, recordUsage, summarizeUsage, validSnapshot, type UsageSnapshot } from '../utils/usageHistory';

const key = 'herdr:usage:v1';
const listeners = new Set<() => void>();
let history: UsageSnapshot[] | undefined;

function readHistory(): UsageSnapshot[] {
  if (!history) {
    try {
      const data = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(data)) history = data.filter(validSnapshot).slice(0, historyLimit);
    } catch {
      // Storage may be disabled or contain malformed data.
    }
  }
  return history ??= [];
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUsageHistory(machineId: string, pane: PaneInfo | null | undefined, chat: ChatTranscript | null | undefined) {
  useEffect(() => {
    function refresh(event: StorageEvent) {
      if (event.key !== key && event.key !== null) return;
      history = undefined;
      listeners.forEach((listener) => listener());
    }
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, []);

  useEffect(() => {
    if (!pane || !chat?.usage) return;
    const previous = readHistory();
    const next = recordUsage(previous, machineId, pane.cwd, chat);
    if (next === previous) return;
    history = next;
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Keep the dashboard usable in memory when storage is full.
    }
    listeners.forEach((listener) => listener());
  }, [machineId, pane, chat]);
}

const tokens = new Intl.NumberFormat('en-US');
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
function dollars(value: number) {
  return value > 0 && value < 0.000001 ? '<$0.000001' : usd.format(value);
}

function Breakdown({ title, groups }: { title: string; groups: Map<string, UsageSnapshot[]> }) {
  return (
    <section>
      <h3 className="mb-2 text-sm font-medium text-zinc-200">{title}</h3>
      <div className="divide-y divide-white/10 rounded-xl border border-white/10">
        {[...groups].map(([name, rows]) => {
          const totals = summarizeUsage(rows);
          return (
            <div key={name} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <div className="min-w-0 flex-1 break-all">
                <div className="text-zinc-100">{name}</div>
                <div className="text-xs text-zinc-400">{rows.length} session{rows.length !== 1 && 's'}</div>
              </div>
              <div className="text-right tabular-nums">
                <div>{totals.tokenSessions ? `${tokens.format(totals.totalTokens)} tokens` : '—'}</div>
                <div className="text-xs text-emerald-300">{totals.costSessions ? dollars(totals.costUsd) : '—'}</div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function UsageDashboard() {
  const rows = useSyncExternalStore(subscribe, readHistory);
  const totals = summarizeUsage(rows);
  const agents = new Map<string, UsageSnapshot[]>();
  const projects = new Map<string, UsageSnapshot[]>();
  for (const row of rows) {
    const project = `${row.machine} · ${row.project}`;
    if (!agents.has(row.source)) agents.set(row.source, []);
    if (!projects.has(project)) projects.set(project, []);
    agents.get(row.source)!.push(row);
    projects.get(project)!.push(row);
  }

  return (
    <div className="space-y-4 text-zinc-100">
      <h2 className="text-base font-semibold">Reported usage</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-zinc-400">Open a chat that reports tokens or cost to see its usage here.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 text-xs text-zinc-400">
            <div className="rounded-xl bg-white/5 p-3">
              Tokens
              <div className="break-all py-1 text-xl font-semibold tabular-nums text-zinc-100">
                {totals.tokenSessions ? tokens.format(totals.totalTokens) : '—'}
              </div>
              {totals.tokenSessions} of {rows.length} sessions
            </div>
            <div className="rounded-xl bg-emerald-400/10 p-3">
              Cost (USD)
              <div className="break-all py-1 text-xl font-semibold tabular-nums text-emerald-300">
                {totals.costSessions ? dollars(totals.costUsd) : '—'}
              </div>
              {totals.costSessions} of {rows.length} sessions
            </div>
          </div>
          <Breakdown title="By agent" groups={agents} />
          <Breakdown title="By project" groups={projects} />
        </>
      )}
      <p className="text-xs leading-relaxed text-zinc-400">
        Up to {historyLimit} sessions with usage opened in this browser, grouped by working folder.
        Only reported values count, up to 4,000 records per transcript. Missing values (—), truncated
        transcripts and unvisited sessions can leave totals incomplete. Not a billing statement.
      </p>
    </div>
  );
}
