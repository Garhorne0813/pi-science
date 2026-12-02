import type { PromptDeliveryState } from "./types";

const PREFIX = "pi-science.prompt-request.v4.";
const TOMBSTONE_PREFIX = "pi-science.prompt-request-closed.v4.";
const WAIT_DISMISSAL_PREFIX = "pi-science.prompt-wait-dismissed.v4.";
const FACT_PREFIX = "pi-science.prompt-request-fact.v4.";
const DRAFT_TTL_MS = 6 * 60 * 60 * 1000;
const METADATA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Admission uses a local snapshot. Simultaneous tabs can go over this
// soft limit; existing recovery IDs remain readable and updatable.
const MAX_ACTIVE_REQUESTS = 512;
const MAX_REJECTED_REQUESTS = 128;
const MAX_TOMBSTONES = 8192;
const MAX_DISMISSED_STEERS = 32;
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
  dismissedAt?: number;
}

export interface LocalPromptRequest extends PromptMetadata {
  text: string;
  attempt?: string;
  waitDismissed?: boolean;
}

const drafts = new Map<string, ReturnType<typeof setTimeout>>();

const tombstoneKey = (id: string) => TOMBSTONE_PREFIX + encodeURIComponent(id);
const generationKey = (id: string) => factKey(id, "attempt");
const factKey = (id: string, fact: string) => FACT_PREFIX + encodeURIComponent(id) + "." + fact;

type WaitDismissal = { cwd: string; sessionId: string; expiresAt: number };
const volatileWaitDismissals = new Map<string, WaitDismissal>();
const waitDismissalKey = (id: string) => WAIT_DISMISSAL_PREFIX + encodeURIComponent(id);

function readWaitDismissal(key: string): WaitDismissal | undefined {
  let marker = volatileWaitDismissals.get(key);
  try {
    const raw = localStorage.getItem(key);
    if (raw) marker = JSON.parse(raw) as WaitDismissal;
  } catch { /* use the in-memory marker when storage is unavailable */ }
  if (marker && marker.expiresAt > Date.now()) return marker;
  if (marker) clearWaitDismissal(key);
}

function clearWaitDismissal(key: string) {
  volatileWaitDismissals.delete(key);
  try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

export function isLocalPromptWaitDismissed(cwd: string, sessionId: string, id: string): boolean {
  const marker = readWaitDismissal(waitDismissalKey(id));
  return marker?.cwd === cwd && marker.sessionId === sessionId;
}

// This is local presentation and replay state. Keep the request metadata so
// later status reads can still associate an original POST that arrived late.
export function dismissLocalPromptWait(cwd: string, sessionId: string, id: string): void {
  const key = waitDismissalKey(id);
  const marker = { cwd, sessionId, expiresAt: Date.now() + METADATA_TTL_MS };
  try { localStorage.setItem(key, JSON.stringify(marker)); }
  catch { volatileWaitDismissals.set(key, marker); }
  try { clearDraft(PREFIX + id); } catch { /* storage unavailable */ }
}

function clearDraft(key: string) {
  clearTimeout(drafts.get(key));
  drafts.delete(key);
  sessionStorage.removeItem(key);
}

function metadata(value: unknown): PromptMetadata | null {
  if (typeof value !== "object" || !value) return null;
  const { cwd, sessionId, clientMessageId, contentDigest, createdAt, status, mode, dismissedAt } = value as PromptMetadata;
  if (typeof cwd !== "string" || typeof sessionId !== "string" || typeof clientMessageId !== "string" ||
      typeof contentDigest !== "string" || !Number.isFinite(createdAt) || !STATES.includes(status)) return null;
  return { cwd, sessionId, clientMessageId, contentDigest, createdAt, status, ...(mode === "steer" ? { mode, ...(Number.isFinite(dismissedAt) ? { dismissedAt } : {}) } : {}) };
}

function clearRequestData(id: string) {
  if (localStorage.getItem(PREFIX + id) === null && localStorage.getItem(generationKey(id)) === null) return;
  const attempt = localStorage.getItem(generationKey(id));
  localStorage.removeItem(PREFIX + id);
  if (!attempt) {
    for (const fact of ["session", ...STATES.map((state) => `status.initial.${state}`)]) localStorage.removeItem(factKey(id, fact));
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
    const sessionId = localStorage.getItem(factKey(id, "session")) ?? record.sessionId;
    const waitDismissed = !record.mode && isLocalPromptWaitDismissed(record.cwd, sessionId, id);
    let text = "";
    try {
      const remaining = DRAFT_TTL_MS - (Date.now() - record.createdAt);
      if (waitDismissed || remaining <= 0 || (status !== "pending" && status !== "indeterminate")) clearDraft(key);
      else {
        text = sessionStorage.getItem(key) ?? "";
        if (text && !drafts.has(key)) {
          drafts.set(key, setTimeout(() => {
            try { clearDraft(key); } catch { /* storage unavailable */ }
          }, remaining));
        }
      }
    } catch { /* status recovery still uses shared metadata */ }
    return { ...record, sessionId, status, text, ...(attempt ? { attempt } : {}), ...(waitDismissed ? { waitDismissed } : {}) };
  } catch { return null; }
}

function readRecords(): LocalPromptRequest[] {
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  const records = keys
    .filter((key): key is string => key?.startsWith(PREFIX) === true)
    .map(readRecord)
    .filter((record): record is LocalPromptRequest => record !== null);
  for (const key of keys) {
    if (key?.startsWith(WAIT_DISMISSAL_PREFIX)) readWaitDismissal(key);
    if (key?.startsWith(TOMBSTONE_PREFIX) && Number(localStorage.getItem(key)) <= Date.now()) {
      clearRequestData(decodeURIComponent(key.slice(TOMBSTONE_PREFIX.length)));
      localStorage.removeItem(key);
    }
  }
  for (const key of volatileWaitDismissals.keys()) readWaitDismissal(key);
  return records;
}

function pruneAttemptFacts(id: string) {
  const prefix = factKey(id, "status.");
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
  for (const key of keys) {
    if (!key?.startsWith(prefix)) continue;
    const token = key.slice(prefix.length, key.lastIndexOf("."));
    if (token !== (localStorage.getItem(generationKey(id)) ?? "initial")) localStorage.removeItem(key);
  }
}

function writeFacts(id: string, update: Partial<Pick<LocalPromptRequest, "sessionId" | "status">>, attempt: string | null) {
  if (localStorage.getItem(generationKey(id)) !== attempt) return;
  if (update.sessionId) localStorage.setItem(factKey(id, "session"), update.sessionId);
  if (!update.status || update.status === "pending") return;
  const key = factKey(id, `status.${attempt ?? "initial"}.${update.status}`);
  localStorage.setItem(key, "1");
  // Another tab can publish a fresh token between the fence check and write.
  if (localStorage.getItem(generationKey(id)) !== attempt ||
      localStorage.getItem(tombstoneKey(id)) !== null) localStorage.removeItem(key);
}

export function saveLocalPromptRequest(record: LocalPromptRequest, retryAttempt?: string): { status: PromptCacheWrite; attempt: string | null } {
  const result = (status: PromptCacheWrite, attempt: string | null = null) => ({ status, attempt });
  const { clientMessageId: id, text, status } = record;
  const key = PREFIX + id;
  try {
    const existing = readRecord(key);
    if (existing?.status === "persisted" || localStorage.getItem(tombstoneKey(id)) !== null) return result("already_persisted");
    if (existing && (existing.cwd !== record.cwd || existing.mode !== record.mode || existing.contentDigest !== record.contentDigest ||
        (existing.sessionId && record.sessionId && existing.sessionId !== record.sessionId))) return result("storage_unavailable");
    const createdAt = existing?.createdAt ?? record.createdAt;
    if (Date.now() - createdAt >= METADATA_TTL_MS) return result("expired");
    if (status === "persisted") {
      closeRecord(record);
      return result("already_persisted");
    }
    const records = !existing || existing.status === "rejected" ? readRecords() : [];
    if (records.filter((entry) => entry.dismissedAt === undefined && !entry.waitDismissed && entry.status !== "persisted" && entry.status !== "rejected").length >= MAX_ACTIVE_REQUESTS) return result("capacity_exceeded");
    const attempt = retryAttempt ?? existing?.attempt ?? null;
    if (!existing) {
      const rejected = records.filter((entry) => entry.status === "rejected").sort((a, b) => a.createdAt - b.createdAt);
      for (const entry of rejected.slice(0, Math.max(0, rejected.length - MAX_REJECTED_REQUESTS + 1))) clearRequestData(entry.clientMessageId);
      const initial = metadata(record);
      if (!initial) return result("storage_unavailable");
      localStorage.setItem(key, JSON.stringify({ ...initial, sessionId: "", status: "pending" }));
    }
    // The caller supplies a token only after the server reports rejection. Publish
    // it regardless of which status (if any) survived in this browser.
    if (retryAttempt) {
      localStorage.setItem(generationKey(id), retryAttempt);
      pruneAttemptFacts(id);
    }
    writeFacts(id, { sessionId: record.sessionId, status }, attempt);
    if (localStorage.getItem(tombstoneKey(id)) !== null) {
      clearRequestData(id);
      return result("already_persisted");
    }
    const current = readRecord(key);
    if (!record.mode && current?.status === "pending" && !current.waitDismissed && text && Date.now() - createdAt < DRAFT_TTL_MS) {
      sessionStorage.setItem(key, text);
      readRecord(key);
    }
    return result("stored", attempt);
  } catch { return result("storage_unavailable", retryAttempt ?? null); }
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
    } else if (event.key?.startsWith(PREFIX) || event.key?.startsWith(FACT_PREFIX) || event.key?.startsWith(WAIT_DISMISSAL_PREFIX)) read();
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
    .filter((record) => record.mode !== "steer" && record.cwd === cwd && record.sessionId === sessionId && record.contentDigest === contentDigest && !record.waitDismissed && record.status !== "persisted")
    .sort((left, right) => right.createdAt - left.createdAt)[0] ?? null;
}

export function localPromptRequests(cwd: string, sessionId: string): LocalPromptRequest[] {
  return read().filter((record) => record.mode !== "steer" && record.cwd === cwd && record.sessionId === sessionId && record.status !== "persisted");
}

export function pendingPromptRequests(cwd: string): LocalPromptRequest[] {
  return read().filter((record) => record.mode !== "steer" && !record.waitDismissed && record.cwd === cwd && record.status !== "persisted" && record.status !== "rejected");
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
  update: Partial<Pick<LocalPromptRequest, "sessionId" | "status">>,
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
  const keys = new Set(volatileWaitDismissals.keys());
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(WAIT_DISMISSAL_PREFIX)) keys.add(key);
    }
  } catch { /* storage unavailable */ }
  for (const key of keys) {
    const marker = readWaitDismissal(key);
    if (marker && (cwd === undefined || marker.cwd === cwd) && (sessionId === undefined || marker.sessionId === sessionId)) {
      clearWaitDismissal(key);
    }
  }
}

export function pendingSteerRequests(cwd: string, sessionId: string): LocalPromptRequest[] {
  return read().filter((record) => record.mode === "steer" && record.dismissedAt === undefined && record.cwd === cwd && record.sessionId === sessionId);
}

export function dismissSteerRequest(cwd: string, sessionId: string, id: string): boolean {
  try {
    const key = PREFIX + id;
    const found = readRecord(key);
    if (found?.mode !== "steer" || found.cwd !== cwd || found.sessionId !== sessionId) return false;
    const record = metadata(found);
    localStorage.setItem(key, JSON.stringify({ ...record, dismissedAt: Date.now() }));
    const dismissed = readRecords().filter((entry) => entry.dismissedAt !== undefined)
      .sort((a, b) => b.dismissedAt! - a.dismissedAt!);
    for (const entry of dismissed.slice(MAX_DISMISSED_STEERS)) clearRequestData(entry.clientMessageId);
    return true;
  } catch { return false; }
}

export function saveSteerRequest(cwd: string, sessionId: string, id: string, message: string): PromptCacheWrite {
  return saveLocalPromptRequest({
    cwd, sessionId, clientMessageId: id, mode: "steer", contentDigest: promptContentDigest(message),
    createdAt: Date.now(), status: "pending", text: "",
  }).status;
}
