interface Entry<Value> {
  bytes: number;
  value: Value;
}

export class ByteLruCache<Key, Value> {
  private readonly entries = new Map<Key, Entry<Value>>();
  private used = 0;

  constructor(
    readonly byteLimit: number,
    private readonly dispose: (value: Value) => void = () => undefined,
    readonly entryLimit = Number.POSITIVE_INFINITY,
  ) {
    if (!Number.isSafeInteger(byteLimit) || byteLimit < 0 || !(entryLimit > 0)) {
      throw new Error("Cache limits must be positive finite values.");
    }
  }

  get byteLength(): number {
    return this.used;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    for (const { value } of this.entries.values()) this.dispose(value);
    this.entries.clear();
    this.used = 0;
  }

  delete(key: Key): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.used -= entry.bytes;
    this.dispose(entry.value);
    return true;
  }

  get(key: Key): Value | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: Key, value: Value, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Cached byte size must be a non-negative integer.");
    this.delete(key);
    if (bytes > this.byteLimit) {
      this.dispose(value);
      return;
    }
    this.entries.set(key, { bytes, value });
    this.used += bytes;
    while (this.used > this.byteLimit || this.entries.size > this.entryLimit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }
}
