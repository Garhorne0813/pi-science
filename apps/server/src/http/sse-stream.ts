import { Readable } from "node:stream";

const MAX_SSE_PENDING_BYTES = 512 * 1024;
const MAX_SSE_PENDING_ITEMS = 512;

export class SseBackpressureBuffer {
  private readonly pending: string[] = [];
  private pendingBytes = 0;

  constructor(
    private readonly maxBytes = MAX_SSE_PENDING_BYTES,
    private readonly maxItems = MAX_SSE_PENDING_ITEMS,
  ) {}

  enqueue(text: string): boolean {
    const bytes = Buffer.byteLength(text);
    if (
      bytes > this.maxBytes ||
      this.pending.length >= this.maxItems ||
      this.pendingBytes + bytes > this.maxBytes
    )
      return false;
    this.pending.push(text);
    this.pendingBytes += bytes;
    return true;
  }

  drain(write: (text: string) => boolean): void {
    while (this.pending.length > 0) {
      const next = this.pending.shift()!;
      this.pendingBytes -= Buffer.byteLength(next);
      if (!write(next)) return;
    }
  }

  get bytes(): number {
    return this.pendingBytes;
  }
  get length(): number {
    return this.pending.length;
  }
  clear(): void {
    this.pending.length = 0;
    this.pendingBytes = 0;
  }
}

/** Bounded transport shared by replayable conversation events and refresh-only
 * execution notifications. Overflow disconnects; each consumer resynchronizes
 * using its own protocol (cursor replay or REST refresh). */
export class BoundedSseStream extends Readable {
  private readonly pending: SseBackpressureBuffer;
  private blocked = false;
  private oversized: { frame: string; offset: number } | null = null;

  constructor(
    private readonly maxBytes = MAX_SSE_PENDING_BYTES,
    maxItems = MAX_SSE_PENDING_ITEMS,
    private readonly allowOversized = false,
  ) {
    super({ highWaterMark: 64 * 1024 });
    this.pending = new SseBackpressureBuffer(maxBytes, maxItems);
  }

  get pendingItems(): number {
    return this.pending.length;
  }
  get bufferedBytes(): number {
    return this.readableLength + this.pending.bytes;
  }

  enqueue(text: string): boolean {
    if (this.destroyed) return false;
    if (this.allowOversized && Buffer.byteLength(text) > this.maxBytes) {
      if (this.oversized || this.pending.length > 0) {
        this.destroy();
        return false;
      }
      this.oversized = { frame: text, offset: 0 };
      if (!this.blocked) this.flush();
      return true;
    }
    if (
      this.bufferedBytes + Buffer.byteLength(text) > this.maxBytes ||
      !this.pending.enqueue(text)
    ) {
      this.destroy();
      return false;
    }
    if (!this.blocked) this.flush();
    return true;
  }

  async waitForReplayCapacity(): Promise<void> {
    while (!this.destroyed && (this.oversized || this.bufferedBytes >= 64 * 1024)) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.off("sse-read", wake);
          this.off("close", wake);
          resolve();
        };
        this.once("sse-read", wake);
        this.once("close", wake);
      });
    }
  }

  override _read(): void {
    this.blocked = false;
    this.flush();
    this.emit("sse-read");
  }

  private flush(): void {
    // Keep one oversized frame and write it incrementally under the Readable
    // high-water mark. EventSource applies its ID only once the frame ends.
    while (this.oversized && !this.blocked) {
      const { frame, offset } = this.oversized;
      let end = Math.min(frame.length, offset + 16 * 1024);
      const code = frame.charCodeAt(end - 1);
      if (end < frame.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
      this.oversized = end < frame.length ? { frame, offset: end } : null;
      if (!this.push(frame.slice(offset, end))) this.blocked = true;
    }
    if (this.blocked) return;
    this.pending.drain((text) => {
      const ready = this.push(text);
      if (!ready) this.blocked = true;
      return ready;
    });
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.pending.clear();
    this.oversized = null;
    callback(error);
  }
}
