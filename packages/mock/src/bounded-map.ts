/**
 * A Map that forgets its oldest entries past a limit. The mock keeps tokens,
 * payments and receipts in memory; without a cap, a long-running or exposed mock
 * could be made to grow until it runs out of memory.
 */
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(private readonly limit = 10_000) {
    super();
  }

  override set(key: K, value: V): this {
    if (!this.has(key) && this.size >= this.limit) {
      const oldest = this.keys().next();
      if (!oldest.done) this.delete(oldest.value);
    }
    return super.set(key, value);
  }
}
