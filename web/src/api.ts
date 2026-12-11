import type {
  CheckImagesResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  FoldersResponse,
  HealthResponse,
  SnapshotResponse,
  TunnelStatus,
  UploadImageResponse,
} from './types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
  onUnauthorized = handler;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  if (res.status === 401) {
    onUnauthorized?.();
    throw new ApiError('Authentication required', 401);
  }

  const contentType = res.headers.get('content-type') ?? '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => ({}))
    : await res.text().catch(() => '');

  if (!res.ok) {
    const message =
      typeof data === 'object' && data && 'error' in data && typeof data.error === 'string'
        ? data.error
        : typeof data === 'object' && data && 'message' in data && typeof data.message === 'string'
          ? data.message
          : `Request failed (${res.status})`;
    throw new ApiError(message, res.status);
  }

  return data as T;
}

export function getWsUrl(path: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}

export const api = {
  health: () => request<HealthResponse>('/api/health'),
  snapshot: () => request<SnapshotResponse>('/api/snapshot'),
  getTunnel: () => request<TunnelStatus>('/api/tunnel'),
  startTunnel: (anonymous = false) =>
    request<TunnelStatus>('/api/tunnel/start', {
      method: 'POST',
      body: JSON.stringify({ anonymous }),
    }),
  stopTunnel: () =>
    request<TunnelStatus>('/api/tunnel/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  sendPrompt: (paneId: string, text: string, useAgentPrompt?: boolean) =>
    request<{ ok: boolean; method?: string }>(`/api/pane/${encodeURIComponent(paneId)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ text, useAgentPrompt }),
    }),
  sendKeys: (paneId: string, keys: string[]) =>
    request<{ ok: boolean }>(`/api/pane/${encodeURIComponent(paneId)}/keys`, {
      method: 'POST',
      body: JSON.stringify({ keys }),
    }),
  sendText: (paneId: string, text: string) =>
    request<{ ok: boolean }>(`/api/pane/${encodeURIComponent(paneId)}/text`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  focusPane: (paneId: string) =>
    request<{ ok: boolean }>(`/api/pane/${encodeURIComponent(paneId)}/focus`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  splitPane: (paneId: string, opts?: { direction?: 'right' | 'down'; cwd?: string; focus?: boolean }) =>
    request<{ ok: boolean; paneId?: string }>(`/api/pane/${encodeURIComponent(paneId)}/split`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),
  closePane: (paneId: string) =>
    request<{ ok: boolean }>(`/api/pane/${encodeURIComponent(paneId)}/close`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  createTab: (opts?: { workspaceId?: string; cwd?: string; label?: string; focus?: boolean }) =>
    request<{ ok: boolean; tabId?: string; paneId?: string }>('/api/tab/create', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),
  createWorkspace: (opts?: { cwd?: string; label?: string; focus?: boolean }) =>
    request<{ ok: boolean; workspaceId?: string; tabId?: string; paneId?: string }>(
      '/api/workspace/create',
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      }
    ),
  startAgent: (opts: { paneId: string; kind: string; name?: string; args?: string[] }) =>
    request<{ ok: boolean }>('/api/agent/start', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  getFolders: () => request<FoldersResponse>('/api/folders'),
  createSession: (opts: CreateSessionRequest) =>
    request<CreateSessionResponse>('/api/session/create', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  checkImages: (candidates: string[], cwd?: string) =>
    request<CheckImagesResponse>('/api/images/check', {
      method: 'POST',
      body: JSON.stringify({ candidates, cwd }),
    }),
  uploadImage: (name: string, dataUrl: string) =>
    request<UploadImageResponse>('/api/upload', {
      method: 'POST',
      body: JSON.stringify({ name, dataUrl }),
    }),
  login: (token: string) =>
    request<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
};
