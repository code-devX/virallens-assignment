/**
 * LRU cache with O(1) get, set and eviction.
 *
 * Why this is here: embedding the user's question is a network round-trip on
 * the critical path of every answer, billed per call. People re-ask things —
 * they refresh, they retry a question they phrased slightly better, they open
 * the same conversation twice — and the embedding of a given string never
 * changes for a given model. Caching it turns a repeat question into a local
 * lookup.
 *
 * The structure is the classic one: a **hash map for lookup** plus an
 * **intrusive doubly-linked list for recency**. The map holds nodes, not
 * values, so a `get` can find a node in O(1) and then unlink and relink it in
 * O(1) — no array shifting, no scan for the least-recent entry, no timestamp
 * comparison. Eviction is "remove the tail", also O(1).
 *
 * Why not simply a `Map`, whose iteration order is insertion order? Because
 * promoting an entry on read would mean `delete` then `set`, and that is O(1)
 * amortised but allocates and rehashes; worse, it makes the *intent* invisible.
 * The explicit list states the policy in the data structure, and the sentinel
 * head/tail nodes remove every null check from the splice operations — the
 * usual source of bugs in hand-written LRUs.
 *
 * Deliberately not included: TTL and cross-process sharing. An embedding is a
 * pure function of (text, model), so it cannot go stale, and the cache key
 * includes the model. One cache per process is correct; a shared cache would
 * be a network call to avoid a network call.
 */

/**
 * A list node. `prev`/`next` are non-null for real entries because the list is
 * always bracketed by sentinels, which is what keeps the splice code
 * branch-free.
 */
interface Node<K, V> {
  key: K;
  value: V;
  prev: Node<K, V>;
  next: Node<K, V>;
}

export interface LruStats {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
  capacity: number;
}

export class LruCache<K, V> {
  private readonly index = new Map<K, Node<K, V>>();
  /** Sentinels. `head.next` is the most recent, `tail.prev` the least. */
  private readonly head: Node<K, V>;
  private readonly tail: Node<K, V>;

  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(private readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`LruCache capacity must be a positive integer, got ${capacity}`);
    }
    // The sentinels are never returned to callers and their key/value are never
    // read, so the casts below are safe and keep `Node` free of optionals.
    this.head = { key: undefined as K, value: undefined as V } as Node<K, V>;
    this.tail = { key: undefined as K, value: undefined as V } as Node<K, V>;
    this.head.next = this.tail;
    this.tail.prev = this.head;
    this.head.prev = this.head;
    this.tail.next = this.tail;
  }

  get size(): number {
    return this.index.size;
  }

  /** Look up a key and mark it most-recently-used. O(1). */
  get(key: K): V | undefined {
    const node = this.index.get(key);
    if (!node) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    this.moveToFront(node);
    return node.value;
  }

  /** Whether a key is cached, without affecting its recency. */
  has(key: K): boolean {
    return this.index.has(key);
  }

  /**
   * Insert or overwrite, marking the key most-recently-used and evicting the
   * least-recent entry if that pushes the cache over capacity. O(1).
   */
  set(key: K, value: V): void {
    const existing = this.index.get(key);
    if (existing) {
      existing.value = value;
      this.moveToFront(existing);
      return;
    }

    const node = { key, value } as Node<K, V>;
    this.index.set(key, node);
    this.linkAtFront(node);

    if (this.index.size > this.capacity) this.evictLeastRecent();
  }

  delete(key: K): boolean {
    const node = this.index.get(key);
    if (!node) return false;
    this.unlink(node);
    this.index.delete(key);
    return true;
  }

  clear(): void {
    this.index.clear();
    this.head.next = this.tail;
    this.tail.prev = this.head;
  }

  /**
   * Keys from most- to least-recently used.
   *
   * For tests and for the health endpoint's diagnostics; not used on any hot
   * path, since walking the list is O(n).
   */
  keysByRecency(): K[] {
    const out: K[] = [];
    for (let node = this.head.next; node !== this.tail; node = node.next) out.push(node.key);
    return out;
  }

  stats(): LruStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      size: this.index.size,
      capacity: this.capacity,
    };
  }

  private linkAtFront(node: Node<K, V>): void {
    const first = this.head.next;
    node.prev = this.head;
    node.next = first;
    this.head.next = node;
    first.prev = node;
  }

  private unlink(node: Node<K, V>): void {
    node.prev.next = node.next;
    node.next.prev = node.prev;
  }

  private moveToFront(node: Node<K, V>): void {
    if (this.head.next === node) return; // already most recent
    this.unlink(node);
    this.linkAtFront(node);
  }

  private evictLeastRecent(): void {
    const victim = this.tail.prev;
    if (victim === this.head) return; // empty; unreachable at capacity >= 1
    this.unlink(victim);
    this.index.delete(victim.key);
    this.evictions += 1;
  }
}
