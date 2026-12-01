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

const MAX_FRAME_BYTES = 2 * 1024 * 1024 + 4096;
const MAX_CONVERSATION_BUFFER_BYTES = 6 * 1024 * 1024;
const MAX_GLOBAL_STREAM_BYTES = 64 * 1024 * 1024;
const SOCKET_READ_RESERVATION_BYTES = 128 * 1024;
let globalStreamBytes = 0;

/** Keep frame ownership until the final byte is emitted. Overflow disconnects
 * only that subscriber, which can resume from its last complete event. */
export class BoundedSseStream extends Readable {
  private readonly frames: Array<{ text: string; bytes: number; offset: number }> = [];
  private frameBytes = 0;
  private oversizedFrames = 0;
  private reserved = false;
  private blocked = false;

  constructor(
    private readonly maxBytes = MAX_SSE_PENDING_BYTES,
    private readonly maxItems = MAX_SSE_PENDING_ITEMS,
    private readonly allowOversized = false,
  ) {
    super({ highWaterMark: 64 * 1024 });
  }

  get pendingItems(): number {
    return this.frames.length;
  }

  get bufferedBytes(): number {
    return this.readableLength + this.frameBytes;
  }

  enqueue(text: string): boolean {
    if (this.destroyed) return false;
    const bytes = Buffer.byteLength(text);
    const limit =
      this.allowOversized && (bytes > this.maxBytes || this.oversizedFrames > 0)
        ? Math.max(this.maxBytes, MAX_CONVERSATION_BUFFER_BYTES)
        : this.maxBytes;
    const reservation = this.reserved ? 0 : SOCKET_READ_RESERVATION_BYTES;
    if (
      this.frames.length >= this.maxItems ||
      bytes > MAX_FRAME_BYTES ||
      this.bufferedBytes + bytes > limit ||
      globalStreamBytes + reservation + bytes > MAX_GLOBAL_STREAM_BYTES
    ) {
      this.destroy();
      return false;
    }
    this.reserved = true;
    this.frameBytes += bytes;
    globalStreamBytes += reservation + bytes;
    if (bytes > this.maxBytes) this.oversizedFrames++;
    this.frames.push({ text, bytes, offset: 0 });
    if (!this.blocked) this.flush();
    return true;
  }

  async waitForReplayCapacity(): Promise<void> {
    while (!this.destroyed && this.bufferedBytes >= 64 * 1024) {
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
    while (!this.blocked && this.frames.length) {
      const frame = this.frames[0]!;
      let end = Math.min(frame.text.length, frame.offset + 16 * 1024);
      const code = frame.text.charCodeAt(end - 1);
      if (end < frame.text.length && code >= 0xd800 && code <= 0xdbff) end--;
      const chunk = frame.text.slice(frame.offset, end);
      frame.offset = end;
      if (end === frame.text.length) {
        this.frames.shift();
        this.frameBytes -= frame.bytes;
        globalStreamBytes -= frame.bytes;
        if (frame.bytes > this.maxBytes) this.oversizedFrames--;
      }
      if (!this.push(chunk)) this.blocked = true;
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    globalStreamBytes -= this.frameBytes + (this.reserved ? SOCKET_READ_RESERVATION_BYTES : 0);
    this.frameBytes = 0;
    this.frames.length = 0;
    callback(error);
  }
}
