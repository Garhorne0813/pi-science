import { inputLimitMiB as limits } from "@pi-science/contracts/viewers";
import { request } from "@/lib/client/http";
import { sha256Hex } from "@/lib/client/random-id";
import { previewUrl } from "@/lib/files";
import type { Panel } from "@pi-science/contracts/workbench";

export function sourceUrl(cwd: string, id: string, source: Panel["source"], revision?: number) {
  if (source.binding === "snapshot")
    return (
      "/api/workbenches/" +
      id +
      "/content/" +
      source.sha256 +
      "?" +
      new URLSearchParams({
        cwd,
        path: source.path,
        ...(revision ? { revision: String(revision) } : {}),
      })
    );
  return previewUrl(source.path, "workspace", cwd, source.sha256);
}
export type Observe = (url: string, hash: string, etag: string | null, size: number) => void;
export class SizeLimit extends Error {}
const MiB = 1024 * 1024;
export function suppliedTooLarge(
  value: string | ArrayBuffer | null | undefined,
  kind: keyof typeof limits,
) {
  const limit = limits[kind] * MiB;
  if (value == null) return false;
  if (typeof value !== "string") return value.byteLength > limit;
  if (value.length > limit) return true;
  if (value.length <= limit / 3) return false;
  return new Blob([value]).size > limit;
}
let active = 0;
const pending = new Set<() => void>();

/** Cap simultaneous buffers, including responses without Content-Length. */
export async function readBytes(
  url: string,
  parent: AbortSignal,
  kind: keyof typeof limits = "bytes",
  observe?: Observe,
) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(60000)]);
  if (active >= 2)
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        pending.delete(start);
        signal.removeEventListener("abort", stop);
        resolve();
      };
      const stop = () => {
        pending.delete(start);
        reject(signal.reason);
      };
      pending.add(start);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    });
  else active++;
  try {
    signal.throwIfAborted();
    const response = await request(url, { signal, timeoutMs: null, cache: "no-cache" });
    const limit = limits[kind] * MiB;
    const length = Number(response.headers.get("content-length"));
    if (response.status !== 200 || length > limit || !response.body) {
      await response.body?.cancel();
      if (length > limit) throw new SizeLimit();
      throw new Error(response.statusText);
    }
    const reader = response.body.getReader();
    let bytes = new Uint8Array(length > 0 && length <= limit ? length : 65536);
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.length > limit) throw new SizeLimit();
        if (size + value.length > bytes.length) {
          const next = new Uint8Array(
            Math.min(limit, Math.max(size + value.length, bytes.length * 2)),
          );
          next.set(bytes);
          bytes = next;
        }
        bytes.set(value, size);
        size += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const buffer = size === bytes.length ? bytes.buffer : bytes.buffer.slice(0, size);
    if (observe) {
      const hash = await sha256Hex(new Uint8Array(buffer));
      signal.throwIfAborted();
      observe(url, hash, response.headers.get("etag"), size);
    }
    return buffer;
  } finally {
    const next = pending.values().next().value;
    if (next) next();
    else active--;
  }
}
// MRC/CCP4 dimensions are signed 32-bit values. Mol* expands even byte grids.
export function checkDensity(buffer: ArrayBuffer) {
  if (buffer.byteLength < 1024) throw new Error("Missing density header");
  const header = new DataView(buffer);
  const little =
    header.getUint8(212) !== 0x11 &&
    (header.getUint8(212) === 0x44 ||
      (header.getUint32(12, true) <= 16 && header.getUint32(0, true) < 65536));
  const dims = [0, 4, 8].map((offset) => header.getInt32(offset, little));
  const cells = dims.reduce((n, x) => n * x, 1);
  if (dims.some((n) => n <= 0) || cells > 256 ** 3 || cells > buffer.byteLength - 1024)
    throw new SizeLimit();
}

export async function probe(url: string, signal: AbortSignal) {
  const response = await request(url, {
    headers: { Range: "bytes=0-0" },
    signal,
    cache: "no-store",
  });
  await response.body?.cancel();
  if (![200, 206, 416].includes(response.status)) throw new Error(response.statusText);
  return response.headers.get("etag");
}
