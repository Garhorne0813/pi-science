import type { PromptDeliveryState } from "./types";

const PREFIX = "pi-science.prompt-request.v4.";
const TOMBSTONE_PREFIX = "pi-science.prompt-request-closed.v4.";
const FACT_PREFIX = "pi-science.prompt-request-fact.v4.";
const DRAFT_TTL_MS = 6 * 60 * 60 * 1000;
const METADATA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_REQUESTS = 512;
const MAX_REJECTED_REQUESTS = 128;
const MAX_TOMBSTONES = 8192;
export const DELIVERY_RECOVERY_CHANGED = "pi-science:delivery-recovery-changed";
export type PromptCacheWrite = "stored" | "already_persisted" | "expired" | "capacity_exceeded" | "storage_unavailable";
const STATES: PromptDeliveryState[] = ["persisted", "accepted", "rejected", "indeterminate", "pending"];

interface PromptMetadata {
  cwd: string;
  sessionId: string;
  clientMessageId: string;
  contentDigest: string;
  createdAt: number;
  status: PromptDeliveryState;
  mode?: "steer";
}

export interface LocalPromptRequest extends PromptMetadata {
  text: string;
  attempt?: string;
}

const drafts = new Map<string, ReturnType<typeof setTimeout>>();

const tombstoneKey = (id: string) => TOMBSTONE_PREFIX + encodeURIComponent(id);
const generationKey = (id: string) => factKey(id, "attempt");
const factKey = (id: string, fact: string) => FACT_PREFIX + encodeURIComponent(id) + "." + fact;

function clearDraft(key: string) {
  clearTimeout(drafts.get(key));
  drafts.delete(key);
  sessionStorage.removeItem(key);
}

function metadata(value: unknown): PromptMetadata | null {
  if (typeof value !== "object" || !value) return null;
  const { cwd, sessionId, clientMessageId, contentDigest, createdAt, status, mode } = value as PromptMetadata;
  if (typeof cwd !== "string" || typeof sessionId !== "string" || typeof clientMessageId !== "string" ||
      typeof contentDigest !== "string" || !Number.isFinite(createdAt) || !STATES.includes(status)) return null;
  return { cwd, sessionId, clientMessageId, contentDigest, createdAt, status, ...(mode === "steer" ? { mode } : {}) };
}

function clearRequestData(id: string) {
  if (localStorage.getItem(PREFIX + id) === null && localStorage.getItem(generationKey(id)) === null) return;
  const attempt = localStorage.getItem(generationKey(id));
  localStorage.removeItem(PREFIX + id);
  if (!attempt) {
    for (const fact of ["session", "workspace", ...STATES.map((state) => `status.initial.${state}`)]) localStorage.removeItem(factKey(id, fact));
    try { clearDraft(PREFIX + id); } catch { /* storage unavailable */ }
    return;
  }
  const prefix = factKey(id, "");
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  for (const key of keys) if (key?.startsWith(prefix)) localStorage.removeItem(key);
  try { clearDraft(PREFIX + id); } catch { /* storage unavailable */ }
}

function readRecord(key: string): LocalPromptRequest | null {
  try {
    const raw = localStorage.getItem(key);
    const record = raw ? metadata(JSON.parse(raw)) : null;
    if (!record || key !== PREFIX + record.clientMessageId) return null;
    if (localStorage.getItem(tombstoneKey(record.clientMessageId)) !== null) {
      clearRequestData(record.clientMessageId);
      return null;
    }
    const id = record.clientMessageId;
    if (Date.now() - record.createdAt >= METADATA_TTL_MS) {
      clearRequestData(record.clientMessageId);
      return null;
    }
    // Facts are separate, write-once keys. A late tab can record a weaker
    // observation without overwriting a stronger receipt or a tombstone.
    const attempt = localStorage.getItem(generationKey(id));
    const status = STATES.find((state) => localStorage.getItem(factKey(id, `status.${attempt ?? "initial"}.${state}`)) !== null)
      ?? (attempt === null ? record.status : "pending");
    const cwd = localStorage.getItem(factKey(id, "workspace")) ?? record.cwd;
    const sessionId = localStorage.getItem(factKey(id, "session")) ?? record.sessionId;
    let text = "";
    try {
      const remaining = DRAFT_TTL_MS - (Date.now() - record.createdAt);
      if (remaining <= 0 || (status !== "pending" && status !== "indeterminate")) clearDraft(key);
      else {
        text = sessionStorage.getItem(key) ?? "";
        if (text && !drafts.has(key)) {
          drafts.set(key, setTimeout(() => {
            try { clearDraft(key); } catch { /* storage unavailable */ }
          }, remaining));
        }
      }
    } catch { /* status recovery still uses shared metadata */ }
    return { ...record, cwd, sessionId, status, text, ...(attempt ? { attempt } : {}) };
  } catch { return null; }
}

function readRecords(): LocalPromptRequest[] {
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  const records = keys
    .filter((key): key is string => key?.startsWith(PREFIX) === true)
    .map(readRecord)
    .filter((record): record is LocalPromptRequest => record !== null);
  for (const key of keys) {
    if (key?.startsWith(TOMBSTONE_PREFIX) && Number(localStorage.getItem(key)) <= Date.now()) {
      clearRequestData(decodeURIComponent(key.slice(TOMBSTONE_PREFIX.length)));
      localStorage.removeItem(key);
    }
  }
  return records;
}

function writeFacts(id: string, update: Partial<Pick<LocalPromptRequest, "cwd" | "sessionId" | "status">>, attempt: string | null) {
  if (update.cwd !== undefined) localStorage.setItem(factKey(id, "workspace"), update.cwd);
  if (update.sessionId) localStorage.setItem(factKey(id, "session"), update.sessionId);
  if (update.status && update.status !== "pending") localStorage.setItem(factKey(id, `status.${attempt ?? "initial"}.${update.status}`), "1");
}

function write(record: LocalPromptRequest, retryAttempt: string | undefined): PromptCacheWrite {
  const { clientMessageId: id, text, status } = record;
  const key = PREFIX + id;
  try {
    const existing = readRecord(key);
    if (existing?.status === "persisted" || localStorage.getItem(tombstoneKey(id)) !== null) return "already_persisted";
    if (existing && (existing.cwd !== record.cwd || existing.mode !== record.mode || existing.contentDigest !== record.contentDigest ||
        (existing.sessionId && record.sessionId && existing.sessionId !== record.sessionId))) return "storage_unavailable";
    const createdAt = existing?.createdAt ?? record.createdAt;
    if (Date.now() - createdAt >= METADATA_TTL_MS) return "expired";
    if (status === "persisted") {
      closeRecord(record);
      return "already_persisted";
    }
    const retry = retryAttempt && existing?.status === "rejected";
    const records = !existing || retry ? readRecords() : [];
    if (records.filter((entry) => entry.status !== "persisted" && entry.status !== "rejected").length >= MAX_ACTIVE_REQUESTS) return "capacity_exceeded";
    if (retry) {
      // Publish a caller-owned token, never a counter derived from shared state.
      localStorage.setItem(generationKey(id), retryAttempt);
    }
    const attempt = retryAttempt ?? existing?.attempt ?? null;
    if (!existing) {
      const rejected = records.filter((entry) => entry.status === "rejected").sort((a, b) => a.createdAt - b.createdAt);
      for (const entry of rejected.slice(0, Math.max(0, rejected.length - MAX_REJECTED_REQUESTS + 1))) clearRequestData(entry.clientMessageId);
      const initial = metadata(record);
      if (!initial) return "storage_unavailable";
      localStorage.setItem(key, JSON.stringify({ ...initial, sessionId: "", status: "pending" }));
    }
    writeFacts(id, { sessionId: record.sessionId, status }, attempt);
    if (localStorage.getItem(tombstoneKey(id)) !== null) {
      clearRequestData(id);
      return "already_persisted";
    }
    const current = readRecord(key);
    if (!record.mode && current?.status === "pending" && text && Date.now() - createdAt < DRAFT_TTL_MS) {
      sessionStorage.setItem(key, text);
      readRecord(key);
    }
    return "stored";
  } catch { return "storage_unavailable"; }
}

function read(): LocalPromptRequest[] {
  try { return readRecords(); } catch { return []; }
}

if (typeof window !== "undefined") {
  read();
  window.addEventListener("storage", (event) => {
    if (event.key?.startsWith(TOMBSTONE_PREFIX) && event.newValue !== null) {
      try { clearDraft(PREFIX + decodeURIComponent(event.key.slice(TOMBSTONE_PREFIX.length))); }
      catch { /* storage unavailable */ }
    } else if (event.key?.startsWith(PREFIX) || event.key?.startsWith(FACT_PREFIX)) read();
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
    .filter((record) => record.mode !== "steer" && record.cwd === cwd && record.sessionId === sessionId && record.contentDigest === contentDigest && record.status !== "persisted")
    .sort((left, right) => right.createdAt - left.createdAt)[0] ?? null;
}

export function localPromptRequests(cwd: string, sessionId: string): LocalPromptRequest[] {
  return read().filter((record) => record.mode !== "steer" && record.cwd === cwd && record.sessionId === sessionId && record.status !== "persisted");
}

export function pendingPromptRequests(cwd: string): LocalPromptRequest[] {
  return read().filter((record) => record.mode !== "steer" && record.cwd === cwd && record.status !== "persisted" && record.status !== "rejected");
}

export function saveLocalPromptRequest(record: LocalPromptRequest, retryAttempt?: string): PromptCacheWrite {
  return write(record, retryAttempt);
}

export function isPromptRequestClosed(clientMessageId: string): boolean {
  try { return Number(localStorage.getItem(tombstoneKey(clientMessageId))) > Date.now(); }
  catch { return false; }
}

export function promptRequestAttempt(clientMessageId: string): string | null {
  return readRecord(PREFIX + clientMessageId)?.attempt ?? null;
}

export function updateLocalPromptRequest(
  clientMessageId: string,
  update: Partial<Pick<LocalPromptRequest, "cwd" | "sessionId" | "status">>,
  expectedAttempt?: string | null,
  scope?: { cwd: string; sessionId: string },
): LocalPromptRequest | null {
  const key = PREFIX + clientMessageId;
  const existing = readRecord(key);
  if (!existing || existing.status === "persisted" ||
      (scope && (existing.cwd !== scope.cwd || existing.sessionId !== scope.sessionId))) return null;
  if (update.status !== "persisted" && expectedAttempt !== undefined && expectedAttempt !== (existing.attempt ?? null)) return null;
  try {
    if (update.status === "persisted") {
      closeRecord(existing);
      return { ...existing, status: "persisted", text: "" };
    }
    writeFacts(clientMessageId, update, existing.attempt ?? null);
    if (localStorage.getItem(tombstoneKey(clientMessageId)) !== null) clearRequestData(clientMessageId);
    return readRecord(key);
  } catch { return null; }
}

function closeRecord(record: PromptMetadata) {
  // Write the tombstone before scrubbing workspace, session and digest data.
  // Even a base record written afterward by a late tab stays invisible.
  localStorage.setItem(tombstoneKey(record.clientMessageId), String(record.createdAt + METADATA_TTL_MS));
  clearRequestData(record.clientMessageId);
  if (localStorage.length <= MAX_TOMBSTONES) return;
  const markers = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => key?.startsWith(TOMBSTONE_PREFIX) === true);
  if (markers.length <= MAX_TOMBSTONES) return;
  markers.sort((a, b) => Number(localStorage.getItem(a)) - Number(localStorage.getItem(b)));
  for (const key of markers.slice(0, markers.length - MAX_TOMBSTONES)) {
    clearRequestData(decodeURIComponent(key.slice(TOMBSTONE_PREFIX.length)));
    localStorage.removeItem(key);
  }
}

export function removeLocalPromptRequest(clientMessageId: string): void {
  const record = readRecord(PREFIX + clientMessageId);
  if (record) {
    try { closeRecord(record); } catch { /* storage unavailable */ }
  }
  try { clearDraft(PREFIX + clientMessageId); } catch { /* storage unavailable */ }
}

export function clearLocalPromptRequests(cwd: string | undefined, sessionId?: string): void {
  for (const record of read()) {
    if ((cwd === undefined || record.cwd === cwd) && (sessionId === undefined || record.sessionId === sessionId)) {
      removeLocalPromptRequest(record.clientMessageId);
    }
  }
}

export function pendingSteerRequests(cwd: string, sessionId: string): LocalPromptRequest[] {
  return read().filter((record) => record.mode === "steer" && record.cwd === cwd && record.sessionId === sessionId);
}

export function saveSteerRequest(cwd: string, sessionId: string, id: string, message: string): PromptCacheWrite {
  return write({
    cwd, sessionId, clientMessageId: id, mode: "steer", contentDigest: promptContentDigest(message),
    createdAt: Date.now(), status: "pending", text: "",
  }, undefined);
}
