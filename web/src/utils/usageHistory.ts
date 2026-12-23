import type { ChatTranscript, ChatUsage } from '../types';

export interface UsageSnapshot extends ChatUsage {
  machine: string;
  source: string;
  session: string;
  project: string;
  updatedAt: number;
}

export const historyLimit = 200;

export function validSnapshot(row: UsageSnapshot): boolean {
  return Boolean(row && [row.machine, row.source, row.session, row.project].every(
    (field) => typeof field === 'string' && field.length > 0,
  ) && Number.isFinite(row.updatedAt)
    && (row.totalTokens !== undefined || row.costUsd !== undefined)
    && (row.totalTokens === undefined || (Number.isSafeInteger(row.totalTokens) && row.totalTokens >= 0))
    && (row.costUsd === undefined || (Number.isFinite(row.costUsd) && row.costUsd >= 0)));
}

export function recordUsage(
  history: UsageSnapshot[], machine: string, cwd: string | undefined, chat: ChatTranscript,
): UsageSnapshot[] {
  if (!chat.usage) return history;
  const { source, sessionId, updatedAt, usage: { totalTokens, costUsd } } = chat;
  // Codex folder discovery can identify the same thread by rollout filename or UUID.
  const session = source === 'codex'
    ? /^rollout-.*-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(sessionId)?.[1] ?? sessionId
    : sessionId;
  const previous = history.find((row) => row.machine === machine && row.source === source && row.session === session);
  const project = cwd?.trim() || previous?.project || 'Unknown folder';
  const next = { machine, source, session, project, totalTokens, costUsd, updatedAt };
  if (!validSnapshot(next) || (previous && (
    updatedAt < previous.updatedAt || (previous.project === project && previous.totalTokens === totalTokens
      && previous.costUsd === costUsd && previous.updatedAt === updatedAt)
  ))) return history;
  return [next, ...history.filter((row) => row !== previous)].slice(0, historyLimit);
}

export function summarizeUsage(rows: UsageSnapshot[]) {
  let totalTokens = 0;
  let costUsd = 0;
  let tokenSessions = 0;
  let costSessions = 0;
  for (const row of rows) {
    if (row.totalTokens !== undefined) {
      totalTokens += row.totalTokens;
      tokenSessions++;
    }
    if (row.costUsd !== undefined) {
      costUsd += row.costUsd;
      costSessions++;
    }
  }
  return { totalTokens, costUsd, tokenSessions, costSessions };
}
