import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getWsUrl } from '../api';
import type {
  ChatTranscript,
  HerdrClientMessage,
  HerdrServerMessage,
  HerdrSnapshot,
  PaneOutput,
} from '../types';

function isSameChat(a: ChatTranscript | null | undefined, b: ChatTranscript | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (
    a.source !== b.source ||
    a.sessionId !== b.sessionId ||
    a.updatedAt !== b.updatedAt ||
    a.lastPreview !== b.lastPreview ||
    a.messages.length !== b.messages.length
  ) {
    return false;
  }
  const aLast = a.messages[a.messages.length - 1];
  const bLast = b.messages[b.messages.length - 1];
  if (!aLast && !bLast) return true;
  if (!aLast || !bLast) return false;
  if (
    aLast.id !== bLast.id ||
    aLast.text !== bLast.text ||
    aLast.thinking !== bLast.thinking ||
    (aLast.tools?.length ?? 0) !== (bLast.tools?.length ?? 0)
  ) {
    return false;
  }
  const aTool = aLast.tools?.[aLast.tools.length - 1];
  const bTool = bLast.tools?.[bLast.tools.length - 1];
  if (aTool?.status !== bTool?.status || aTool?.output?.length !== bTool?.output?.length) {
    return false;
  }
  return true;
}

export type SocketState = 'connecting' | 'connected' | 'reconnecting';

export interface UseHerdrSocketResult {
  socketState: SocketState;
  herdrConnected: boolean;
  snapshot: HerdrSnapshot | null;
  previews: Record<string, string>;
  paneOutputs: Record<string, PaneOutput>;
  tunnelUrl: string | null;
  lastError: string | null;
  subscribePane: (paneId: string | null, lines?: number) => void;
  refreshSnapshot: () => void;
  sendKeys: (paneId: string, keys: string[]) => Promise<void>;
  sendText: (paneId: string, text: string) => Promise<void>;
  sendPrompt: (paneId: string, text: string, useAgentPrompt?: boolean) => Promise<void>;
}

export function useHerdrSocket(enabled: boolean): UseHerdrSocketResult {
  const [socketState, setSocketState] = useState<SocketState>('connecting');
  const [herdrConnected, setHerdrConnected] = useState(false);
  const [snapshot, setSnapshot] = useState<HerdrSnapshot | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [paneOutputs, setPaneOutputs] = useState<Record<string, PaneOutput>>({});
  const [tunnelUrl, setTunnelUrl] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const retryCountRef = useRef(0);
  const subscribedRef = useRef<{ paneId: string | null; lines?: number }>({
    paneId: null,
    lines: 400,
  });

  const sendRaw = useCallback((msg: HerdrClientMessage): boolean => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const connect = useCallback(() => {
    if (!enabled) return;

    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    const existing = wsRef.current;
    if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
      return;
    }

    setSocketState(retryCountRef.current > 0 ? 'reconnecting' : 'connecting');

    const ws = new WebSocket(getWsUrl('/ws/herdr'));
    wsRef.current = ws;

    ws.onopen = () => {
      retryCountRef.current = 0;
      setSocketState('connected');
      setLastError(null);
      if (subscribedRef.current.paneId) {
        ws.send(
          JSON.stringify({
            type: 'subscribe_pane',
            paneId: subscribedRef.current.paneId,
            lines: subscribedRef.current.lines ?? 400,
          } satisfies HerdrClientMessage)
        );
      }
      ws.send(JSON.stringify({ type: 'refresh_snapshot' } satisfies HerdrClientMessage));
    };

    ws.onmessage = (event) => {
      let msg: HerdrServerMessage;
      try {
        msg = JSON.parse(String(event.data)) as HerdrServerMessage;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'snapshot':
          setSnapshot(msg.snapshot);
          setPreviews(msg.previews ?? {});
          setHerdrConnected(Boolean(msg.connected));
          if (msg.connected) setLastError(null);
          break;
        case 'pane_output':
          setPaneOutputs((prev) => {
            const current = prev[msg.paneId];
            const prevInline = current?.inlineImages ?? [];
            const nextInline = msg.inlineImages ?? [];
            const sameInline =
              prevInline.length === nextInline.length &&
              prevInline.every((img, idx) => img.id === nextInline[idx]?.id);
            const nextChat = msg.chat ?? null;
            if (
              current &&
              current.revision === msg.revision &&
              current.ansi === msg.ansi &&
              sameInline &&
              isSameChat(current.chat, nextChat)
            ) {
              return prev;
            }
            return {
              ...prev,
              [msg.paneId]: {
                paneId: msg.paneId,
                ansi: msg.ansi,
                clean: msg.clean,
                revision: msg.revision,
                ts: msg.ts,
                inlineImages: msg.inlineImages,
                chat: nextChat,
              },
            };
          });
          break;
        case 'status':
          setHerdrConnected(Boolean(msg.herdrConnected));
          setTunnelUrl(msg.tunnelUrl ?? null);
          if (msg.error) setLastError(msg.error);
          else if (msg.herdrConnected) setLastError(null);
          break;
        case 'error':
          setLastError(msg.message);
          break;
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      if (!enabled) return;

      setSocketState('reconnecting');
      const delay = Math.min(4000, 500 * Math.pow(2, retryCountRef.current));
      retryCountRef.current += 1;
      reconnectTimerRef.current = window.setTimeout(() => {
        connect();
      }, delay);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      wsRef.current?.close();
      wsRef.current = null;
      return;
    }

    connect();

    // Hydrate initial snapshot via REST in parallel for instant first paint
    api
      .snapshot()
      .then((res) => {
        if (res.snapshot) {
          setSnapshot((prev) => prev ?? res.snapshot);
          setPreviews((prev) => (Object.keys(prev).length > 0 ? prev : res.previews ?? {}));
        }
      })
      .catch(() => {
        // WS will retry
      });

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        const ws = wsRef.current;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          retryCountRef.current = 0;
          connect();
        } else if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'refresh_snapshot' } satisfies HerdrClientMessage));
        }
      }
    };

    const handleOnline = () => {
      retryCountRef.current = 0;
      connect();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [enabled, connect]);

  const subscribePane = useCallback(
    (paneId: string | null, lines = 400) => {
      subscribedRef.current = { paneId, lines };
      sendRaw({ type: 'subscribe_pane', paneId, lines });
    },
    [sendRaw]
  );

  const refreshSnapshot = useCallback(() => {
    if (!sendRaw({ type: 'refresh_snapshot' })) {
      api
        .snapshot()
        .then((res) => {
          setSnapshot(res.snapshot);
          setPreviews(res.previews ?? {});
        })
        .catch(() => {});
    }
  }, [sendRaw]);

  const sendKeys = useCallback(
    async (paneId: string, keys: string[]) => {
      if (!sendRaw({ type: 'pane_keys', paneId, keys })) {
        await api.sendKeys(paneId, keys);
      }
    },
    [sendRaw]
  );

  const sendText = useCallback(
    async (paneId: string, text: string) => {
      if (!sendRaw({ type: 'pane_text', paneId, text })) {
        await api.sendText(paneId, text);
      }
    },
    [sendRaw]
  );

  const sendPrompt = useCallback(
    async (paneId: string, text: string, useAgentPrompt?: boolean) => {
      if (!sendRaw({ type: 'pane_prompt', paneId, text, useAgentPrompt })) {
        await api.sendPrompt(paneId, text, useAgentPrompt);
      }
    },
    [sendRaw]
  );

  return {
    socketState,
    herdrConnected,
    snapshot,
    previews,
    paneOutputs,
    tunnelUrl,
    lastError,
    subscribePane,
    refreshSnapshot,
    sendKeys,
    sendText,
    sendPrompt,
  };
}
