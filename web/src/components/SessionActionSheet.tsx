import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
  Folder,
  Loader2,
  Monitor,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';
import type { PaneInfo, TabInfo } from '../types';
import { basenamePath, getAgentMeta, getPaneDisplayInfo } from '../utils/format';

interface SessionActionSheetProps {
  open: boolean;
  pane: PaneInfo | null;
  tab?: TabInfo;
  workspaceLabel?: string;
  isArchived: boolean;
  onClose: () => void;
  onToggleArchive: (pane: PaneInfo, nextArchived: boolean) => Promise<void>;
  onRename: (pane: PaneInfo, label: string) => Promise<void>;
  onFocusDesktop: (pane: PaneInfo) => Promise<void>;
  onClosePane: (pane: PaneInfo) => Promise<void>;
}

type BusyAction = 'archive' | 'rename' | 'focus' | 'close' | null;

export function SessionActionSheet({
  open,
  pane,
  tab,
  workspaceLabel,
  isArchived,
  onClose,
  onToggleArchive,
  onRename,
  onFocusDesktop,
  onClosePane,
}: SessionActionSheetProps) {
  const [renaming, setRenaming] = useState(false);
  const [draftLabel, setDraftLabel] = useState('');
  const [confirmingClose, setConfirmingClose] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);

  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setRenaming(false);
    setDraftLabel('');
    setConfirmingClose(false);
    setBusyAction(null);
    setError(null);
  }, [open, pane?.pane_id]);

  useEffect(() => {
    if (!renaming) return;
    const id = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(id);
  }, [renaming]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (renaming) {
        e.preventDefault();
        setRenaming(false);
        setError(null);
        return;
      }
      if (!busyAction) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, renaming, busyAction, onClose]);

  if (!open || !pane) return null;

  const display = getPaneDisplayInfo(pane, tab);
  const agent = getAgentMeta(pane, tab);
  const folder = basenamePath(pane.cwd);
  const subtitleParts = [workspaceLabel, folder].filter(Boolean);
  const isBusy = busyAction !== null;

  const handleToggleArchive = async () => {
    if (isBusy) return;
    setBusyAction('archive');
    setError(null);
    try {
      await onToggleArchive(pane, !isArchived);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update archive');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartRename = () => {
    if (isBusy) return;
    setConfirmingClose(false);
    setError(null);
    setDraftLabel(display.title);
    setRenaming(true);
  };

  const handleSubmitRename = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isBusy) return;
    const trimmed = draftLabel.trim();
    if (!trimmed) {
      setError('Session name cannot be empty');
      return;
    }
    setBusyAction('rename');
    setError(null);
    try {
      await onRename(pane, trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rename session');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFocus = async () => {
    if (isBusy) return;
    setBusyAction('focus');
    setError(null);
    try {
      await onFocusDesktop(pane);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to focus session');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCloseAction = async () => {
    if (isBusy) return;
    if (!confirmingClose) {
      setRenaming(false);
      setError(null);
      setConfirmingClose(true);
      return;
    }
    setBusyAction('close');
    setError(null);
    try {
      await onClosePane(pane);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to close session');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Session actions"
      className="modal-viewport z-50 flex items-end justify-center bg-black/75 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => {
        if (!isBusy) onClose();
      }}
    >
      <div
        className="flex max-h-[94%] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-white/10 bg-[#111115] shadow-2xl sm:max-h-[88dvh] sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab handle */}
        <div className="flex shrink-0 justify-center pt-2.5 pb-1 sm:hidden">
          <div className="h-1 w-10 rounded-full bg-white/20" />
        </div>

        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/[0.07] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[16px] font-semibold tracking-tight text-zinc-50">
                {display.title}
              </h2>
              <span
                className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold tracking-wide ${agent.badgeClass}`}
              >
                {agent.label}
              </span>
            </div>
            {subtitleParts.length > 0 && (
              <p className="mt-1 flex items-center gap-1.5 truncate text-[12px] text-zinc-400">
                {folder && !workspaceLabel && <Folder className="h-3 w-3 shrink-0 text-zinc-500" />}
                <span className="truncate">{subtitleParts.join(' · ')}</span>
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="Close actions"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-zinc-400 transition-colors hover:bg-white/[0.07] hover:text-zinc-100 disabled:opacity-40"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        {/* Action rows */}
        <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3.5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {/* Primary Action: Archive / Restore */}
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleToggleArchive()}
            className={`flex w-full items-center gap-3.5 rounded-2xl border px-3.5 py-3 text-left transition-all active:scale-[0.99] disabled:opacity-50 ${
              isArchived
                ? 'border-emerald-500/30 bg-emerald-500/[0.09] hover:border-emerald-400/45 hover:bg-emerald-500/[0.14]'
                : 'border-violet-500/30 bg-violet-500/[0.09] hover:border-violet-400/45 hover:bg-violet-500/[0.14]'
            }`}
          >
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                isArchived
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'bg-violet-500/20 text-violet-300'
              }`}
            >
              {busyAction === 'archive' ? (
                <Loader2 className="h-4.5 w-4.5 animate-spin" />
              ) : isArchived ? (
                <ArchiveRestore className="h-4.5 w-4.5" />
              ) : (
                <Archive className="h-4.5 w-4.5" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold text-zinc-100">
                {isArchived ? 'Restore from Archive' : 'Archive Session'}
              </p>
              <p className="mt-0.5 text-[12px] text-zinc-400">
                {isArchived
                  ? 'Move back to active list'
                  : 'Hide from list — keeps terminal running'}
              </p>
            </div>
          </button>

          {/* Rename Session */}
          {renaming ? (
            <form
              onSubmit={(e) => void handleSubmitRename(e)}
              className="rounded-2xl border border-white/15 bg-[#0c0c10] p-3"
            >
              <label className="mb-2 block text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
                Rename Session
              </label>
              <div className="flex items-center gap-2">
                <input
                  ref={renameInputRef}
                  type="text"
                  value={draftLabel}
                  disabled={isBusy}
                  onChange={(e) => setDraftLabel(e.target.value)}
                  onFocus={(e) => {
                    const el = e.currentTarget;
                    window.setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'center' }), 140);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      setRenaming(false);
                      setError(null);
                    }
                  }}
                  placeholder="Session title"
                  className="h-11 min-w-0 flex-1 rounded-xl border border-white/12 bg-[#14141a] px-3 text-[16px] text-zinc-100 placeholder:text-zinc-600 focus:border-violet-400/50 focus:outline-none sm:h-10 sm:text-[13.5px]"
                />
                <button
                  type="submit"
                  disabled={isBusy || !draftLabel.trim()}
                  className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 transition-all hover:bg-white active:scale-95 disabled:opacity-45 sm:h-10"
                >
                  {busyAction === 'rename' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5 stroke-[2.5]" />
                  )}
                  <span>Save</span>
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              disabled={isBusy}
              onClick={handleStartRename}
              className="flex w-full items-center gap-3.5 rounded-2xl border border-white/[0.07] bg-[#0d0d11] px-3.5 py-3 text-left transition-all hover:border-white/15 hover:bg-[#14141a] active:scale-[0.99] disabled:opacity-50"
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-zinc-300">
                <Pencil className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium text-zinc-100">Rename Session</p>
                <p className="mt-0.5 text-[12px] text-zinc-500">
                  Update the tab label in Herdr
                </p>
              </div>
            </button>
          )}

          {/* Focus on Desktop */}
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleFocus()}
            className="flex w-full items-center gap-3.5 rounded-2xl border border-white/[0.07] bg-[#0d0d11] px-3.5 py-3 text-left transition-all hover:border-white/15 hover:bg-[#14141a] active:scale-[0.99] disabled:opacity-50"
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-zinc-300">
              {busyAction === 'focus' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Monitor className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-medium text-zinc-100">Focus on Desktop</p>
              <p className="mt-0.5 text-[12px] text-zinc-500">
                Switch active Herdr pane to this session
              </p>
            </div>
          </button>

          <div className="my-1.5 h-px bg-white/[0.07]" />

          {/* Destructive Action: Close Session in Herdr (2-tap inline confirmation) */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleCloseAction()}
              className={`flex min-w-0 flex-1 items-center gap-3.5 rounded-2xl border px-3.5 py-3 text-left transition-all active:scale-[0.99] disabled:opacity-50 ${
                confirmingClose
                  ? 'border-rose-500/50 bg-gradient-to-r from-rose-500/20 to-amber-500/15 hover:border-rose-400/70'
                  : 'border-rose-500/20 bg-rose-500/[0.07] hover:border-rose-500/35 hover:bg-rose-500/[0.12]'
              }`}
            >
              <div
                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                  confirmingClose
                    ? 'bg-rose-500/30 text-rose-200'
                    : 'bg-rose-500/15 text-rose-300'
                }`}
              >
                {busyAction === 'close' ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : confirmingClose ? (
                  <AlertTriangle className="h-4.5 w-4.5 text-amber-300" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-semibold text-rose-200">
                  {confirmingClose ? 'Tap again to terminate terminal' : 'Close Session in Herdr'}
                </p>
                <p
                  className={`mt-0.5 text-[12px] ${
                    confirmingClose ? 'text-amber-300/90' : 'text-rose-300/65'
                  }`}
                >
                  {confirmingClose
                    ? 'This kills the running agent process'
                    : 'Permanently close this pane'}
                </p>
              </div>
            </button>

            {confirmingClose && !isBusy && (
              <button
                type="button"
                onClick={() => setConfirmingClose(false)}
                className="flex h-12 shrink-0 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.05] px-3 text-xs font-medium text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
              >
                Cancel
              </button>
            )}
          </div>

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
