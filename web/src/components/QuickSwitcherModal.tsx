import { useEffect, useMemo, useState } from 'react';
import { Folder, Search, X } from 'lucide-react';
import type { HerdrSnapshot, TabInfo } from '../types';
import { basenamePath, getAgentMeta, getPaneTitle, getStatusMeta } from '../utils/format';

interface QuickSwitcherModalProps {
  open: boolean;
  snapshot: HerdrSnapshot | null;
  previews: Record<string, string>;
  selectedPaneId: string | null;
  onSelect: (paneId: string) => void;
  onClose: () => void;
}

export function QuickSwitcherModal({
  open,
  snapshot,
  previews,
  selectedPaneId,
  onSelect,
  onClose,
}: QuickSwitcherModalProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);

  const tabsById = useMemo(() => {
    const map = new Map<string, TabInfo>();
    for (const tab of snapshot?.tabs ?? []) map.set(tab.tab_id, tab);
    return map;
  }, [snapshot]);

  const items = useMemo(() => {
    const panes = snapshot?.panes ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return panes;
    return panes.filter((pane) => {
      const tab = tabsById.get(pane.tab_id);
      const haystack = [
        getPaneTitle(pane, tab),
        basenamePath(pane.cwd),
        pane.display_agent || pane.agent || '',
        previews[pane.pane_id] || '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [snapshot, query, tabsById, previews]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setCursor(0);
    }
  }, [open]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCursor((c) => (items.length ? (c + 1) % items.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCursor((c) => (items.length ? (c - 1 + items.length) % items.length : 0));
      } else if (e.key === 'Enter' && items[cursor]) {
        e.preventDefault();
        onSelect(items[cursor].pane_id);
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, items, cursor, onSelect, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 px-4 pt-[12vh] backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-2xl border border-white/12 bg-[#111114] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-white/[0.08] px-4 py-3">
          <Search className="h-4 w-4 text-zinc-500" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to session, agent, or folder..."
            className="flex-1 bg-transparent text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-500">No sessions found</div>
          ) : (
            items.map((pane, idx) => {
              const tab = tabsById.get(pane.tab_id);
              const agent = getAgentMeta(pane, tab);
              const status = getStatusMeta(pane.agent_status);
              const folder = basenamePath(pane.cwd);
              const highlighted = idx === cursor;

              return (
                <button
                  key={pane.pane_id}
                  type="button"
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => {
                    onSelect(pane.pane_id);
                    onClose();
                  }}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                    highlighted ? 'bg-white/[0.08]' : 'hover:bg-white/[0.04]'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${agent.badgeClass}`}>
                        {agent.label}
                      </span>
                      <span className="truncate text-sm font-medium text-zinc-100">
                        {getPaneTitle(pane, tab)}
                      </span>
                      {pane.pane_id === selectedPaneId && (
                        <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-zinc-400">
                          current
                        </span>
                      )}
                    </div>
                    {folder && (
                      <div className="mt-0.5 flex items-center gap-1 font-mono text-[11px] text-zinc-500">
                        <Folder className="h-3 w-3" />
                        <span className="truncate">{folder}</span>
                      </div>
                    )}
                  </div>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${status.pillClass}`}>
                    {status.shortLabel}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-white/[0.06] bg-[#0d0d10] px-4 py-2 text-[11px] text-zinc-500">
          <span>↑↓ Navigate · ↵ Select</span>
          <span>Esc Close</span>
        </div>
      </div>
    </div>
  );
}
