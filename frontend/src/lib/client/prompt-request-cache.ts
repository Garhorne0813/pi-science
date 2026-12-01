import type { PromptDeliveryState } from "./types";

const LEGACY_KEY = "pi-science.pending-prompt-requests.v2";
const PREFIX = "pi-science.prompt-request.v3.";
const DRAFT_TTL_MS = 6 * 60 * 60 * 1000;

interface PromptMetadata {
  cwd: string;
  sessionId: string;
  clientMessageId: string;
  contentDigest: string;
  createdAt: number;
  status: PromptDeliveryState;
}

export interface LocalPromptRequest extends PromptMetadata {
  text: string;
}

const drafts = new Map<string, ReturnType<typeof setTimeout>>();

function clearDraft(key: string) {
  clearTimeout(drafts.get(key));
  drafts.delete(key);
  sessionStorage.removeItem(key);
}

function readRecord(key: string): LocalPromptRequest | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const record = JSON.parse(raw) as PromptMetadata;
    if (key !== PREFIX + record.clientMessageId || typeof record.cwd !== "string" ||
        typeof record.sessionId !== "string" || typeof record.contentDigest !== "string" ||
        !Number.isFinite(record.createdAt) ||
        !["pending", "accepted", "persisted", "rejected", "indeterminate"].includes(record.status)) return null;
    let text = "";
    try {
      const remaining = DRAFT_TTL_MS - (Date.now() - record.createdAt);
      if (remaining <= 0 || record.status !== "pending") clearDraft(key);
      else {
        text = sessionStorage.getItem(key) ?? "";
        if (text && !drafts.has(key)) {
          drafts.set(key, setTimeout(() => {
            try { clearDraft(key); } catch { /* storage is no longer available */ }
          }, remaining));
        }
      }
    } catch { /* status recovery can still use the shared metadata */ }
    return { ...record, text };
  } catch { return null; }
}

function read(): LocalPromptRequest[] {
  try {
    localStorage.removeItem(LEGACY_KEY);
    return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((key): key is string => key?.startsWith(PREFIX) === true)
      .map(readRecord)
      .filter((record): record is LocalPromptRequest => record !== null);
  } catch { return []; }
}

function write(record: LocalPromptRequest): boolean {
  const { text, ...metadata } = record;
  const key = PREFIX + record.clientMessageId;
  if (record.status === "persisted") {
    removeLocalPromptRequest(record.clientMessageId);
    return true;
  }
  try {
    localStorage.removeItem(LEGACY_KEY);
    const value = JSON.stringify(metadata);
    try {
      localStorage.setItem(key, value);
    } catch {
      // Clear terminal receipts before sacrificing any unfinished request.
      for (const prior of read()) {
        if (prior.status === "rejected" && prior.clientMessageId !== record.clientMessageId) {
          removeLocalPromptRequest(prior.clientMessageId);
        }
      }
      localStorage.setItem(key, value);
    }
    if (record.status === "pending" && text && Date.now() - record.createdAt < DRAFT_TTL_MS) {
      sessionStorage.setItem(key, text);
      readRecord(key);
    } else if (record.status !== "pending") {
      clearDraft(key);
    }
    return true;
  } catch {
    return false;
  }
}

if (typeof window !== "undefined") {
  // Erase the legacy shared cache at startup, even when no prompt is sent.
  read();
  window.addEventListener("storage", (event) => {
    if (event.key?.startsWith(PREFIX)) {
      try {
        if (event.newValue === null) clearDraft(event.key);
        else readRecord(event.key);
      } catch { /* storage is no longer available */ }
    }
  });
}

export function promptContentDigest(message: string): string {
  const bytes = new TextEncoder().encode(message);
  // This digest is only a local lookup key. The server always checks the full
  // SHA-256 digest before accepting an ID reuse, so collisions fail closed.
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (const byte of bytes) {
    first = Math.imul(first ^ byte, 0x01000193);
    second = Math.imul(second ^ byte, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}

export function findLocalPromptRequest(cwd: string, sessionId: string, contentDigest: string): LocalPromptRequest | null {
  return read()
    .filter((record) => record.cwd === cwd && record.sessionId === sessionId && record.contentDigest === contentDigest)
    .sort((left, right) => right.createdAt - left.createdAt)[0] ?? null;
}

export function localPromptRequests(cwd: string, sessionId: string): LocalPromptRequest[] {
  return read().filter((record) => record.cwd === cwd && record.sessionId === sessionId && record.status !== "persisted");
}

export function pendingPromptRequests(cwd: string): LocalPromptRequest[] {
  return read().filter((record) => record.cwd === cwd && record.status !== "persisted" && record.status !== "rejected");
}

export function saveLocalPromptRequest(record: LocalPromptRequest): boolean {
  const existing = readRecord(PREFIX + record.clientMessageId);
  return write({ ...record, createdAt: existing?.createdAt ?? record.createdAt });
}

export function updateLocalPromptRequest(
  clientMessageId: string,
  update: Partial<Pick<LocalPromptRequest, "cwd" | "sessionId" | "status">>,
): LocalPromptRequest | null {
  const existing = readRecord(PREFIX + clientMessageId);
  if (!existing) return null;
  const updated = { ...existing, ...update };
  return write(updated) ? updated : null;
}

export function removeLocalPromptRequest(clientMessageId: string): void {
  const key = PREFIX + clientMessageId;
  try { localStorage.removeItem(key); } catch { /* storage is no longer available */ }
  try { clearDraft(key); } catch { /* storage is no longer available */ }
}

export function clearLocalPromptRequests(cwd: string | undefined, sessionId?: string): void {
  for (const record of read()) {
    if ((cwd === undefined || record.cwd === cwd) && (sessionId === undefined || record.sessionId === sessionId)) {
      removeLocalPromptRequest(record.clientMessageId);
    }
  }
}
