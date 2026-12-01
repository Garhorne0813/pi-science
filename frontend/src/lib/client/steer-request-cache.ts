import { promptContentDigest } from "./prompt-request-cache";

const PREFIX = "pi-science.steer-request.";
const MAX_REQUESTS = 256;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

function key(cwd: string, sessionId: string, message: string): string {
  return PREFIX + JSON.stringify([cwd, sessionId, promptContentDigest(message)]);
}

function read(storageKey: string): { id: string; createdAt: number } | null {
  const raw = localStorage.getItem(storageKey);
  if (!raw) return null;
  const record = JSON.parse(raw) as { id: string; createdAt: number };
  if (typeof record.id === "string" && Date.now() - record.createdAt < TTL_MS) return record;
  localStorage.removeItem(storageKey);
  return null;
}

export function pendingSteerId(cwd: string, sessionId: string, message: string): string | null {
  try { return read(key(cwd, sessionId, message))?.id ?? null; }
  catch { return null; }
}

export function reserveSteerId(cwd: string, sessionId: string, message: string, id: string): string {
  const storageKey = key(cwd, sessionId, message);
  const existing = read(storageKey);
  if (existing) return existing.id;
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  const active = keys.filter((candidate) => candidate?.startsWith(PREFIX) && read(candidate));
  if (active.length >= MAX_REQUESTS) throw new Error("Steer recovery storage is full");
  localStorage.setItem(storageKey, JSON.stringify({ id, createdAt: Date.now() }));
  return id;
}

export function clearSteerId(cwd: string, sessionId: string, message: string, id: string): void {
  const storageKey = key(cwd, sessionId, message);
  try {
    if (read(storageKey)?.id === id) localStorage.removeItem(storageKey);
  } catch { /* A later lookup can retry local cleanup. */ }
}

export function clearPendingSteers(cwd: string | undefined, sessionId?: string): void {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    for (const storageKey of keys) {
      if (!storageKey?.startsWith(PREFIX)) continue;
      try {
        const [workspace, session] = JSON.parse(storageKey.slice(PREFIX.length)) as string[];
        if ((cwd === undefined || workspace === cwd) && (sessionId === undefined || session === sessionId)) {
          localStorage.removeItem(storageKey);
        }
      } catch { /* Ignore invalid keys. */ }
    }
  } catch { /* Browser storage is unavailable. */ }
}
