import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { RefreshCw, Server, Terminal as TerminalIcon } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { getWsUrl } from '../api';
import type { PtyClientMessage, PtyServerMessage } from '../types';

export interface RawTuiHandle {
  sendInput: (data: string) => boolean;
  focus: () => void;
}

interface RawTuiViewProps {
  fontSize: number;
  ptyAvailable: boolean;
  machineId: string;
  machineLabel: string;
  onMobileTap?: () => void;
}

type PtyMode = 'herdr' | 'shell';
type PtyStatus = 'connecting' | 'connected' | 'exited' | 'error';
type TuiLayoutMode = 'fit' | 'wide';

const WIDE_COLS = 110;

const TUI_THEME = {
  background: '#09090b',
  foreground: '#e4e4e7',
  cursor: '#10b981',
  cursorAccent: '#09090b',
  selectionBackground: 'rgba(16, 185, 129, 0.28)',
  black: '#18181b',
  red: '#f87171',
  green: '#34d399',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e4e4e7',
  brightBlack: '#52525b',
  brightRed: '#fca5a5',
  brightGreen: '#6ee7b7',
  brightYellow: '#fcd34d',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#fafafa',
};

function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth < 640;
}

export const RawTuiView = forwardRef<RawTuiHandle, RawTuiViewProps>(function RawTuiView(
  { fontSize, ptyAvailable, machineId, machineLabel, onMobileTap },
  ref
) {
  const [cmdMode, setCmdMode] = useState<PtyMode>('herdr');
  const [status, setStatus] = useState<PtyStatus>('connecting');
  const [statusDetail, setStatusDetail] = useState<string>('');
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [tuiFontSize, setTuiFontSize] = useState<number>(() =>
    isMobileViewport() ? 10 : fontSize
  );
  const [layoutMode, setLayoutMode] = useState<TuiLayoutMode>(() =>
    isMobileViewport() ? 'wide' : 'fit'
  );
  const [measured, setMeasured] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const dimsRef = useRef<{ cols: number; rows: number }>({ cols: 110, rows: 30 });
  const layoutModeRef = useRef<TuiLayoutMode>(layoutMode);
  layoutModeRef.current = layoutMode;

  const sendWs = useCallback((msg: PtyClientMessage): boolean => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      sendInput: (data: string) => sendWs({ type: 'input', data }),
      focus: () => {
        termRef.current?.focus();
      },
    }),
    [sendWs]
  );

  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 1) {
      touchStartRef.current = {
        x: e.touches[0].clientX,
        y: e.touches[0].clientY,
      };
    } else {
      touchStartRef.current = null;
    }
  }, []);

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (!start || e.changedTouches.length !== 1 || !onMobileTap) return;
      const dx = Math.abs(e.changedTouches[0].clientX - start.x);
      const dy = Math.abs(e.changedTouches[0].clientY - start.y);
      if (
        dx < 10 &&
        dy < 10 &&
        typeof window !== 'undefined' &&
        window.matchMedia('(pointer: coarse)').matches
      ) {
        e.preventDefault();
        termRef.current?.blur();
        onMobileTap();
      }
    },
    [onMobileTap]
  );

  const handleTouchCancel = useCallback(() => {
    touchStartRef.current = null;
  }, []);

  // Sync desktop font size updates from header menu (preserve mobile custom default unless changed)
  const prevPropFontRef = useRef(fontSize);
  useEffect(() => {
    if (prevPropFontRef.current !== fontSize) {
      prevPropFontRef.current = fontSize;
      setTuiFontSize(fontSize);
    }
  }, [fontSize]);

  const syncTerminalSize = useCallback(() => {
    const container = containerRef.current;
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!container || !term || !fitAddon) return false;
    if (container.clientWidth < 40 || container.clientHeight < 40) return false;

    try {
      const proposed = fitAddon.proposeDimensions();
      if (!proposed || proposed.cols < 20 || proposed.rows < 8) {
        fitAddon.fit();
      } else if (layoutModeRef.current === 'wide') {
        const cols = Math.max(WIDE_COLS, proposed.cols);
        term.resize(cols, proposed.rows);
      } else {
        fitAddon.fit();
      }
      if (term.cols >= 20 && term.rows >= 8) {
        dimsRef.current = { cols: term.cols, rows: term.rows };
        sendWs({ type: 'resize', cols: term.cols, rows: term.rows });
        return true;
      }
    } catch {
      // Ignore fit error when hidden
    }
    return false;
  }, [sendWs]);

  // Initialize xterm instance once and wait for real container dimensions before opening WS
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !ptyAvailable) return;

    const term = new Terminal({
      theme: TUI_THEME,
      fontFamily: '"JetBrains Mono", "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
      fontSize: tuiFontSize,
      lineHeight: 1.18,
      cursorBlink: true,
      scrollback: 3000,
    });

    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(container);
    if (term.textarea) {
      term.textarea.setAttribute('autocorrect', 'off');
      term.textarea.setAttribute('autocapitalize', 'none');
      term.textarea.setAttribute('autocomplete', 'off');
      term.textarea.spellcheck = false;
      term.textarea.setAttribute('enterkeyhint', 'send');
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    const measureAndMark = () => {
      if (syncTerminalSize()) {
        setMeasured(true);
      }
    };

    const rafId = requestAnimationFrame(measureAndMark);
    const inputDisposable = term.onData((data) => {
      sendWs({ type: 'input', data });
    });

    let resizeFrame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(measureAndMark);
    });
    ro.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      cancelAnimationFrame(resizeFrame);
      ro.disconnect();
      inputDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      setMeasured(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ptyAvailable, sendWs, syncTerminalSize]);

  // Update font size & Fit/Wide layout without reconnecting PTY
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = tuiFontSize;
    const rafId = requestAnimationFrame(() => {
      if (syncTerminalSize()) {
        setMeasured(true);
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [tuiFontSize, layoutMode, syncTerminalSize]);

  // Manage PTY WebSocket lifecycle — only opens AFTER container has valid measured cols/rows
  useEffect(() => {
    if (!ptyAvailable) {
      setStatus('error');
      setStatusDetail('ConPTY unavailable on server');
      return;
    }
    if (!measured) return;

    syncTerminalSize();
    const term = termRef.current;
    const cols = Math.max(40, dimsRef.current.cols || term?.cols || WIDE_COLS);
    const rows = Math.max(12, dimsRef.current.rows || term?.rows || 30);

    term?.reset();
    setStatus('connecting');
    setStatusDetail('');

    const ws = new WebSocket(
      getWsUrl(
        `/ws/pty?cols=${cols}&rows=${rows}&cmd=${cmdMode}&machine=${encodeURIComponent(machineId)}`
      )
    );
    wsRef.current = ws;

    ws.onopen = () => {
      setStatus('connected');
      syncTerminalSize();
    };

    ws.onmessage = (event) => {
      let msg: PtyServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as PtyServerMessage;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'output':
          termRef.current?.write(msg.data);
          break;
        case 'ready':
          setStatus('connected');
          setStatusDetail(msg.command ? `${msg.command} (pid ${msg.pid})` : `pid ${msg.pid}`);
          break;
        case 'exit':
          setStatus('exited');
          setStatusDetail(`Exit code ${msg.exitCode}`);
          termRef.current?.write(`\r\n\x1b[90m[Process exited with code ${msg.exitCode}]\x1b[0m\r\n`);
          break;
        case 'error':
          setStatus('error');
          setStatusDetail(msg.message);
          termRef.current?.write(`\r\n\x1b[31m[PTY error: ${msg.message}]\x1b[0m\r\n`);
          break;
      }
    };

    ws.onerror = () => {
      setStatus('error');
      setStatusDetail('Connection failed');
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      setStatus((prev) => (prev === 'error' ? prev : 'exited'));
    };

    return () => {
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [cmdMode, machineId, reconnectSeq, ptyAvailable, measured, syncTerminalSize]);

  const statusDot =
    status === 'connected'
      ? 'bg-emerald-400'
      : status === 'connecting'
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-400';

  const statusText =
    status === 'connected'
      ? 'Connected'
      : status === 'connecting'
        ? 'Connecting'
        : status === 'exited'
          ? 'Exited'
          : 'Unavailable';

  const wideWidthPx = Math.ceil(WIDE_COLS * tuiFontSize * 0.64) + 24;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[#09090b]">
      {/* Compact PTY Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-white/[0.07] bg-[#0d0d11] px-2.5 py-1.5 sm:px-3">
        <div className="flex min-w-0 items-center gap-2">
          <div className="inline-flex shrink-0 rounded-lg border border-white/[0.08] bg-[#141418] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setCmdMode('herdr')}
              className={`rounded-md px-2 py-1 font-medium transition-colors sm:px-2.5 ${
                cmdMode === 'herdr'
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Herdr TUI
            </button>
            <button
              type="button"
              onClick={() => setCmdMode('shell')}
              className={`rounded-md px-2 py-1 font-medium transition-colors sm:px-2.5 ${
                cmdMode === 'shell'
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Shell
            </button>
          </div>

          {machineId !== 'local' && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-200">
              <Server className="h-3 w-3 text-sky-300" />
              <span className="max-w-[140px] truncate">
                {machineLabel} · {cmdMode === 'herdr' ? 'Herdr TUI' : 'Shell'}
              </span>
            </span>
          )}

          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-400">
            <span className={`h-2 w-2 shrink-0 rounded-full ${statusDot}`} title={statusText} />
            <span className="hidden truncate sm:inline">
              {statusText}
              {statusDetail ? ` · ${statusDetail}` : ''}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Font size controls */}
          <div className="inline-flex items-center rounded-lg border border-white/[0.08] bg-[#141418] p-0.5">
            <button
              type="button"
              onClick={() => setTuiFontSize((s) => Math.max(8, s - 1))}
              disabled={tuiFontSize <= 8}
              aria-label="Decrease TUI font size"
              className="rounded-md px-1.5 py-1 font-mono text-[11px] font-semibold text-zinc-300 transition-colors hover:bg-white/[0.08] hover:text-white active:scale-95 disabled:opacity-35"
            >
              A-
            </button>
            <span className="min-w-[20px] text-center font-mono text-[10px] text-zinc-500">
              {tuiFontSize}
            </span>
            <button
              type="button"
              onClick={() => setTuiFontSize((s) => Math.min(18, s + 1))}
              disabled={tuiFontSize >= 18}
              aria-label="Increase TUI font size"
              className="rounded-md px-1.5 py-1 font-mono text-[11px] font-semibold text-zinc-300 transition-colors hover:bg-white/[0.08] hover:text-white active:scale-95 disabled:opacity-35"
            >
              A+
            </button>
          </div>

          {/* Mobile Fit / Wide (110 cols) toggle */}
          <div className="inline-flex rounded-lg border border-white/[0.08] bg-[#141418] p-0.5 text-[11px] md:hidden">
            <button
              type="button"
              onClick={() => setLayoutMode('fit')}
              className={`rounded-md px-2 py-1 font-medium transition-colors ${
                layoutMode === 'fit'
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Fit
            </button>
            <button
              type="button"
              onClick={() => setLayoutMode('wide')}
              className={`rounded-md px-2 py-1 font-medium transition-colors ${
                layoutMode === 'wide'
                  ? 'bg-zinc-100 text-zinc-950'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Wide
            </button>
          </div>

          <button
            type="button"
            onClick={() => setReconnectSeq((n) => n + 1)}
            aria-label="Reconnect PTY"
            title="Reconnect"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/[0.08] bg-[#141418] px-2 py-1.5 text-[11px] font-medium text-zinc-300 transition-colors hover:border-white/20 hover:text-white active:scale-95 sm:px-2.5"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Reconnect</span>
          </button>
        </div>
      </div>

      {/* Terminal Viewport */}
      {!ptyAvailable ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center text-zinc-400">
          <TerminalIcon className="mb-3 h-8 w-8 text-zinc-600" />
          <p className="text-sm font-medium text-zinc-200">Raw PTY mode is not available</p>
          <p className="mt-1 max-w-xs text-xs text-zinc-500">
            The backend reported ConPTY is unavailable. Use Chat or Term mode to interact with Herdr panes.
          </p>
        </div>
      ) : (
        <div
          className={`min-h-0 flex-1 overflow-y-hidden ${
            layoutMode === 'wide' ? 'overflow-x-auto' : 'overflow-x-hidden'
          }`}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
        >
          <div
            ref={containerRef}
            className="h-full"
            style={
              layoutMode === 'wide'
                ? { width: `${wideWidthPx}px`, minWidth: '100%' }
                : { width: '100%' }
            }
          />
        </div>
      )}
    </div>
  );
});
