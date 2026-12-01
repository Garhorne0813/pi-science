import type { PromptDeliveryState } from "./types";

const LEGACY_KEY = "pi-science.pending-prompt-requests.v2";
const PREFIX = "pi-science.prompt-request.v3.";
const TOMBSTONE_PREFIX = "pi-science.prompt-request-closed.v3.";
const FACT_PREFIX = "pi-science.prompt-request-fact.v3.";
const DRAFT_TTL_MS = 6 * 60 * 60 * 1000;
const METADATA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_REQUESTS = 512;
const MAX_METADATA_RECORDS = 2048;
const STATES: PromptDeliveryState[] = ["persisted", "accepted", "rejected", "indeterminate", "pending"];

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
let migrationFailed = false;
export const promptRecoveryMigrationFailed = () => migrationFailed;

const tombstoneKey = (id: string) => TOMBSTONE_PREFIX + encodeURIComponent(id);
const factKey = (id: string, fact: string) => FACT_PREFIX + encodeURIComponent(id) + "." + fact;

function clearDraft(key: string) {
  clearTimeout(drafts.get(key));
  drafts.delete(key);
  sessionStorage.removeItem(key);
}

function metadata(value: unknown): PromptMetadata | null {
  if (typeof value !== "object" || !value) return null;
  const { cwd, sessionId, clientMessageId, contentDigest, createdAt, status } = value as PromptMetadata;
  if (typeof cwd !== "string" || typeof sessionId !== "string" || typeof clientMessageId !== "string" ||
      typeof contentDigest !== "string" || !Number.isFinite(createdAt) || !STATES.includes(status)) return null;
  return { cwd, sessionId, clientMessageId, contentDigest, createdAt, status };
}

function clearRequestData(id: string) {
  localStorage.removeItem(PREFIX + id);
  for (const fact of [...STATES, "session", "workspace"]) localStorage.removeItem(factKey(id, fact));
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
    const status = STATES.find((state) => state === record.status || localStorage.getItem(factKey(id, state)) !== null) ?? record.status;
    const cwd = localStorage.getItem(factKey(id, "workspace")) ?? record.cwd;
    const sessionId = localStorage.getItem(factKey(id, "session")) ?? record.sessionId;
    let text = "";
    try {
      const remaining = DRAFT_TTL_MS - (Date.now() - record.createdAt);
      if (remaining <= 0 || status !== "pending") clearDraft(key);
      else {
        text = sessionStorage.getItem(key) ?? "";
        if (text && !drafts.has(key)) {
          drafts.set(key, setTimeout(() => {
            try { clearDraft(key); } catch { /* storage unavailable */ }
          }, remaining));
        }
      }
    } catch { /* status recovery still uses shared metadata */ }
    return { ...record, cwd, sessionId, status, text };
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

function writeFacts(id: string, update: Partial<Pick<LocalPromptRequest, "cwd" | "sessionId" | "status">>) {
  if (update.cwd !== undefined) localStorage.setItem(factKey(id, "workspace"), update.cwd);
  if (update.sessionId) localStorage.setItem(factKey(id, "session"), update.sessionId);
  if (update.status && update.status !== "pending") localStorage.setItem(factKey(id, update.status), "1");
}

function write(record: LocalPromptRequest, existing = readRecord(PREFIX + record.clientMessageId)): boolean {
  const { clientMessageId: id, text, status } = record;
  const key = PREFIX + id;
  try {
    if (existing?.status === "persisted" || localStorage.getItem(tombstoneKey(id)) !== null) return true;
    if (status === "persisted") {
      closeRecord(record);
      return true;
    }
    const createdAt = existing?.createdAt ?? record.createdAt;
    if (Date.now() - createdAt >= METADATA_TTL_MS) return true;
    if (!existing) {
      const records = readRecords();
      const closed = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
        .filter((key) => key?.startsWith(TOMBSTONE_PREFIX)).length;
      if (records.length + closed >= MAX_METADATA_RECORDS ||
          records.filter((entry) => entry.status !== "persisted").length >= MAX_ACTIVE_REQUESTS) return false;
      const initial = metadata(record);
      if (!initial) return false;
      // Leave changing state and session binding outside the base record.
      localStorage.setItem(key, JSON.stringify({ ...initial, sessionId: "", status: "pending" }));
    }
    writeFacts(id, { sessionId: record.sessionId, status });
    const current = readRecord(key);
    if (current?.status === "pending" && text && Date.now() - createdAt < DRAFT_TTL_MS) {
      sessionStorage.setItem(key, text);
      readRecord(key);
    }
    return true;
  } catch { return false; }
}

function migrateLegacy() {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (raw === null) { migrationFailed = false; return; }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) { migrationFailed = true; return; }
    let complete = true;
    for (const row of parsed) {
      if (row?.schemaVersion !== 2) continue;
      const record = metadata(row);
      if (record && !write({ ...record, text: typeof row.text === "string" ? row.text : "" })) complete = false;
    }
    if (complete) localStorage.removeItem(LEGACY_KEY);
    migrationFailed = !complete;
  } catch { migrationFailed = true; }
}

function read(): LocalPromptRequest[] {
  migrateLegacy();
  try { return readRecords(); } catch { return []; }
}

if (typeof window !== "undefined") {
  // Startup migrates v2 before relying on v3. A failed write retains the v2
  // source so the next access can retry without losing the original request ID.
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
    .filter((record) => record.cwd === cwd && record.sessionId === sessionId && record.contentDigest === contentDigest && record.status !== "persisted")
    .sort((left, right) => right.createdAt - left.createdAt)[0] ?? null;
}

export function localPromptRequests(cwd: string, sessionId: string): LocalPromptRequest[] {
  return read().filter((record) => record.cwd === cwd && record.sessionId === sessionId && record.status !== "persisted");
}

export function pendingPromptRequests(cwd: string): LocalPromptRequest[] {
  return read().filter((record) => record.cwd === cwd && record.status !== "persisted" && record.status !== "rejected");
}

export function saveLocalPromptRequest(record: LocalPromptRequest): boolean {
  migrateLegacy();
  return write(record) && !migrationFailed;
}

export function updateLocalPromptRequest(
  clientMessageId: string,
  update: Partial<Pick<LocalPromptRequest, "cwd" | "sessionId" | "status">>,
): LocalPromptRequest | null {
  const key = PREFIX + clientMessageId;
  const existing = readRecord(key);
  if (!existing || existing.status === "persisted") return null;
  try {
    if (update.status === "persisted") {
      closeRecord(existing);
      return { ...existing, status: "persisted", text: "" };
    }
    writeFacts(clientMessageId, update);
    return readRecord(key);
  } catch { return null; }
}

function closeRecord(record: PromptMetadata) {
  // Write the tombstone before scrubbing workspace, session and digest data.
  // Even a base record written afterward by a late tab stays invisible.
  localStorage.setItem(tombstoneKey(record.clientMessageId), String(record.createdAt + METADATA_TTL_MS));
  clearRequestData(record.clientMessageId);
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
