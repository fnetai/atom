// Safe incremental reader over a ReadableStream<Uint8Array> that keeps one pending
// `reader.read()` promise across timeout slices so chunks arriving after a timeout are preserved.

type ByteReadResult = { done: boolean; value?: Uint8Array };
type ByteReader = {
  read(): Promise<ByteReadResult>;
  cancel(): Promise<void>;
  releaseLock(): void;
};

export class StreamReader {
  #reader: ByteReader;
  #decoder = new TextDecoder();
  #pending: Promise<ByteReadResult> | null = null;
  #closed = false;
  #buf = "";

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader() as unknown as ByteReader;
  }

  get text(): string {
    return this.#buf;
  }

  async readUntil<T>(match: (text: string) => T | null | undefined | false, timeoutMs: number): Promise<T | null> {
    const first = match(this.#buf);
    if (first !== null && first !== undefined && first !== false) return first;

    const deadline = Date.now() + timeoutMs;
    while (!this.#closed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      this.#pending ??= this.#reader.read();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const result = await Promise.race([
        this.#pending.then(r => ({ kind: "read" as const, r })),
        new Promise<{ kind: "timeout" }>(resolve => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
        }),
      ]);
      if (timer !== null) clearTimeout(timer);
      if (result.kind === "timeout") break;

      this.#pending = null;
      if (result.r.done) {
        this.#buf += this.#decoder.decode();
        this.#closed = true;
        break;
      }
      if (result.r.value) {
        this.#buf += this.#decoder.decode(result.r.value, { stream: true });
      }
      const hit = match(this.#buf);
      if (hit !== null && hit !== undefined && hit !== false) return hit;
    }

    const finalHit = match(this.#buf);
    return finalHit !== null && finalHit !== undefined && finalHit !== false ? finalHit : null;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      try {
        this.#reader.releaseLock();
      } catch {
        // already released
      }
      return;
    }
    this.#closed = true;
    await this.#reader.cancel().catch(() => {});
    try {
      this.#reader.releaseLock();
    } catch {
      // already released
    }
  }
}
