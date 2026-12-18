import type { ChatTranscript } from '../types';

/**
 * Saved copies of recently read transcripts, so reopening a session (even after the PWA was
 * killed) paints its conversation at once while the live one loads. A saved copy is only ever
 * shown marked as updating and never answers anything.
 */

const DB_NAME = 'herdr-mobile-cache';
const DB_VERSION = 1;
const STORE = 'transcripts';
/** Sessions kept on the device (most recently saved first). */
const MAX_ENTRIES = 12;
/** Upper bound for one saved transcript, as JSON text. Older messages are dropped to fit. */
const MAX_ENTRY_CHARS = 1_500_000;
/**
 * Live transcripts change on every poll while an agent works: a session's copy is written at most
 * this often, and never later than this after it changed (a throttle, not a debounce, so a long
 * run still gets saved).
 */
const WRITE_INTERVAL_MS = 4000;
const SAVED_AT_INDEX = 'savedAt';

/** Which session a copy came from, so a pane id reused by another session never shows it. */
export interface CachedTranscriptRef {
  agent?: string;
  cwd?: string;
  session?: string;
}

export interface CachedTranscript {
  key: string;
  chat: ChatTranscript;
  savedAt: number;
  ref?: CachedTranscriptRef;
}

/** False when any detail both sides know differs (another agent, folder or session). */
export function cachedTranscriptFits(saved: CachedTranscriptRef | undefined, current: CachedTranscriptRef): boolean {
  if (!saved) return true;
  return (['agent', 'cwd', 'session'] as const).every(
    (field) => !saved[field] || !current[field] || saved[field] === current[field]
  );
}

const memory = new Map<string, CachedTranscript>();
const pendingWrites = new Map<string, number>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

export function transcriptCacheKey(machineId: string, paneId: string): string {
  return `${machineId}:${paneId}`;
}

function openAt(version: number | undefined): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        const store = db.objectStoreNames.contains(STORE)
          ? req.transaction!.objectStore(STORE)
          : db.createObjectStore(STORE, { keyPath: 'key' });
        if (!store.indexNames.contains(SAVED_AT_INDEX)) {
          store.createIndex(SAVED_AT_INDEX, 'savedAt');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another tab upgrading the database: let it, and open again next time.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function hasSchema(db: IDBDatabase): boolean {
  if (!db.objectStoreNames.contains(STORE)) return false;
  try {
    return db.transaction(STORE, 'readonly').objectStore(STORE).indexNames.contains(SAVED_AT_INDEX);
  } catch {
    return false;
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    if (typeof indexedDB === 'undefined') return null;
    // Open at whatever version exists; if the store or its index is missing (created by
    // something else, or by an earlier build), add them with a version bump.
    const db = await openAt(undefined);
    if (!db || hasSchema(db)) return db;
    const next = Math.max(db.version, DB_VERSION) + 1;
    db.close();
    return openAt(next);
  })();
  return dbPromise;
}

function remember(record: CachedTranscript): void {
  memory.delete(record.key);
  memory.set(record.key, record);
  while (memory.size > MAX_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

function isTranscript(value: unknown): value is ChatTranscript {
  return Boolean(
    value &&
      typeof value === 'object' &&
      Array.isArray((value as ChatTranscript).messages) &&
      typeof (value as ChatTranscript).source === 'string'
  );
}

/** The saved copy already in memory (no waiting). */
export function peekCachedTranscript(key: string): CachedTranscript | null {
  return memory.get(key) ?? null;
}

/** The saved copy for `key`, from memory or the device store; null when there is none. */
export async function loadCachedTranscript(key: string): Promise<CachedTranscript | null> {
  const hit = memory.get(key);
  if (hit) return hit;
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result as Partial<CachedTranscript> | undefined;
        if (!rec || !isTranscript(rec.chat) || rec.chat.messages.length === 0) {
          resolve(null);
          return;
        }
        // A newer copy may have been saved in memory while this read was in flight.
        const current = memory.get(key);
        if (current) {
          resolve(current);
          return;
        }
        const record: CachedTranscript = { key, chat: rec.chat, savedAt: rec.savedAt ?? 0, ref: rec.ref };
        remember(record);
        resolve(record);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Keeps the newest messages that fit in MAX_ENTRY_CHARS. */
function fitForStorage(chat: ChatTranscript): ChatTranscript | null {
  let messages = chat.messages;
  let candidate: ChatTranscript = chat;
  while (messages.length > 0 && JSON.stringify(candidate).length > MAX_ENTRY_CHARS) {
    messages = messages.slice(Math.ceil(messages.length / 4));
    candidate = { ...chat, messages };
  }
  return messages.length > 0 ? candidate : null;
}

/** Bumped by clearCachedTranscripts so a write already under way does not bring a copy back. */
let generation = 0;

/** Drops the oldest copies beyond MAX_ENTRIES, reading only keys (never the transcripts). */
function pruneOldest(store: IDBObjectStore): void {
  if (!store.indexNames.contains(SAVED_AT_INDEX)) return;
  const countReq = store.count();
  countReq.onsuccess = () => {
    let excess = countReq.result - MAX_ENTRIES;
    if (excess <= 0) return;
    const cursorReq = store.index(SAVED_AT_INDEX).openKeyCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor || excess <= 0) return;
      store.delete(cursor.primaryKey);
      excess -= 1;
      cursor.continue();
    };
  };
}

async function writeRecord(record: CachedTranscript, writeGeneration: number): Promise<void> {
  const fitted = fitForStorage(record.chat);
  const db = await openDb();
  if (!db || !fitted || writeGeneration !== generation) return;
  try {
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
    store.put({ key: record.key, chat: fitted, savedAt: record.savedAt, ref: record.ref });
    pruneOldest(store);
  } catch {
    // Storage full or unavailable: the copy in memory still serves this visit
  }
}

function writeLatest(key: string): void {
  const timer = pendingWrites.get(key);
  if (timer !== undefined) window.clearTimeout(timer);
  pendingWrites.delete(key);
  const latest = memory.get(key);
  if (latest) void writeRecord(latest, generation);
}

/** Saves the latest transcript of a session; the device store is written within a few seconds. */
export function saveCachedTranscript(
  key: string,
  chat: ChatTranscript | null | undefined,
  ref?: CachedTranscriptRef
): void {
  if (!chat || chat.messages.length === 0) return;
  remember({ key, chat, savedAt: Date.now(), ref });
  // Throttle: a write already scheduled will pick up this newer copy from memory.
  if (pendingWrites.has(key)) return;
  pendingWrites.set(
    key,
    window.setTimeout(() => writeLatest(key), WRITE_INTERVAL_MS)
  );
}

/** Writes every pending copy now (the app is going to the background and may be killed). */
export function flushCachedTranscripts(): void {
  for (const key of Array.from(pendingWrites.keys())) writeLatest(key);
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushCachedTranscripts();
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushCachedTranscripts);
}

/** Forgets one session's saved copy (the live view says it has no conversation now). */
export function forgetCachedTranscript(key: string): void {
  const timer = pendingWrites.get(key);
  if (timer !== undefined) window.clearTimeout(timer);
  pendingWrites.delete(key);
  memory.delete(key);
  void openDb().then((db) => {
    if (!db) return;
    try {
      db.transaction(STORE, 'readwrite').objectStore(STORE).delete(key);
    } catch {
      // Nothing more to do
    }
  });
}

/** Forgets every saved transcript (used when the session is signed out). */
export async function clearCachedTranscripts(): Promise<void> {
  generation += 1;
  memory.clear();
  for (const timer of pendingWrites.values()) window.clearTimeout(timer);
  pendingWrites.clear();
  const db = await openDb();
  if (!db) return;
  try {
    db.transaction(STORE, 'readwrite').objectStore(STORE).clear();
  } catch {
    // Nothing more to do
  }
}
