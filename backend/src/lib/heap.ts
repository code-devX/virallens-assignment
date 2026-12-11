/**
 * Binary heap, and the bounded top-k selection built on it.
 *
 * Why this is here: retrieval fuses two candidate lists of up to
 * `RETRIEVAL_CANDIDATES` entries each and then needs the best handful. Sorting
 * the whole fused set to read the first eight items is O(n log n) work to
 * answer an O(n log k) question. With n = 80 and k = 24 the saving is small in
 * absolute terms; the reason to do it properly is that n is a tuning knob
 * someone will raise — `RETRIEVAL_CANDIDATES` is an environment variable — and
 * an algorithm whose cost grows with the *answer* size rather than the input
 * size does not need revisiting when they do.
 *
 * The approach is the standard one: keep a **min-heap of exactly k elements**
 * while scanning. The heap's root is the weakest of the current best k, so each
 * new element needs one comparison to reject and one O(log k) sift to accept.
 * Memory is O(k) rather than O(n), which also matters: the alternative holds a
 * fully materialised sorted copy of everything.
 *
 *   sort-then-slice   time O(n log n)   space O(n)
 *   bounded heap      time O(n log k)   space O(k)
 *
 * The heap is a flat array with implicit children at 2i+1 and 2i+2. No nodes,
 * no pointers — one contiguous allocation and cache-friendly traversal.
 */

/**
 * Orders two elements. Negative means `a` sorts before `b`.
 *
 * Same contract as `Array.prototype.sort`, so a comparator written for one
 * works in the other.
 */
export type Comparator<T> = (a: T, b: T) => number;

export class BinaryHeap<T> {
  private readonly items: T[] = [];

  /**
   * @param compare Ordering. The element that compares smallest is the root,
   *                so pass an ascending comparator for a min-heap.
   */
  constructor(private readonly compare: Comparator<T>) {}

  get size(): number {
    return this.items.length;
  }

  get isEmpty(): boolean {
    return this.items.length === 0;
  }

  /** The root — smallest under `compare` — without removing it. O(1). */
  peek(): T | undefined {
    return this.items[0];
  }

  /** O(log n). */
  push(value: T): void {
    this.items.push(value);
    this.siftUp(this.items.length - 1);
  }

  /** Remove and return the root. O(log n). */
  pop(): T | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const root = items[0] as T;
    const last = items.pop() as T;
    if (items.length > 0) {
      items[0] = last;
      this.siftDown(0);
    }
    return root;
  }

  /**
   * Replace the root with `value` in one pass. O(log n).
   *
   * This is the operation bounded top-k is built on, and it is why it is worth
   * having: `pop()` then `push()` would sift twice for the same net effect.
   */
  replaceRoot(value: T): T | undefined {
    const items = this.items;
    if (items.length === 0) {
      items.push(value);
      return undefined;
    }
    const previous = items[0] as T;
    items[0] = value;
    this.siftDown(0);
    return previous;
  }

  /**
   * Drain the heap into an array, root first — i.e. sorted by `compare`.
   *
   * O(n log n), and it empties the heap. Used once at the end of a selection,
   * never inside a loop.
   */
  drainSorted(): T[] {
    const out: T[] = new Array(this.items.length);
    for (let i = 0; i < out.length; i++) out[i] = this.pop() as T;
    return out;
  }

  /**
   * Build a heap from an array in O(n) rather than n pushes at O(n log n).
   *
   * Floyd's method: sift down from the last internal node backwards. Cheaper
   * than it looks — most nodes are leaves and sift zero levels, and the total
   * work telescopes to O(n).
   */
  static from<T>(values: readonly T[], compare: Comparator<T>): BinaryHeap<T> {
    const heap = new BinaryHeap<T>(compare);
    // Intentional: seed the backing array directly, then restore the invariant
    // in one O(n) pass.
    heap.items.push(...values);
    for (let i = (heap.items.length >> 1) - 1; i >= 0; i--) heap.siftDown(i);
    return heap;
  }

  /** Move items[index] up until its parent is no larger than it. */
  private siftUp(index: number): void {
    const items = this.items;
    const value = items[index] as T;
    let child = index;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      const parentValue = items[parent] as T;
      if (this.compare(value, parentValue) >= 0) break;
      items[child] = parentValue;
      child = parent;
    }
    items[child] = value;
  }

  /** Move items[index] down until both children are no smaller than it. */
  private siftDown(index: number): void {
    const items = this.items;
    const length = items.length;
    const value = items[index] as T;
    let parent = index;

    for (;;) {
      const left = 2 * parent + 1;
      if (left >= length) break;
      const right = left + 1;

      // Descend towards the smaller child, or the only one.
      let smallest = left;
      if (right < length && this.compare(items[right] as T, items[left] as T) < 0) {
        smallest = right;
      }
      const smallestValue = items[smallest] as T;
      if (this.compare(smallestValue, value) >= 0) break;

      items[parent] = smallestValue;
      parent = smallest;
    }
    items[parent] = value;
  }
}

/**
 * The k best elements of `values` under `compare`, best first.
 *
 * O(n log k) time, O(k) space, and it never materialises a sorted copy of the
 * input. `compare` is an ascending "best first" comparator — the same one you
 * would hand to `sort` to get the desired order — and this function inverts it
 * internally to maintain the min-heap.
 *
 * Returns fewer than k elements only when the input is smaller than k. The
 * result is a stable *ordering* given a total comparator; ties between
 * genuinely equal elements may come out in either order, so comparators used
 * here should break ties explicitly (retrieval breaks them on id).
 */
export function selectTopK<T>(values: Iterable<T>, k: number, compare: Comparator<T>): T[] {
  if (!Number.isInteger(k) || k < 0) {
    throw new RangeError(`k must be a non-negative integer, got ${k}`);
  }
  if (k === 0) return [];

  // A min-heap under the *inverted* comparator, so its root is the worst of the
  // current best k — the one a new candidate has to beat.
  const worstFirst = new BinaryHeap<T>((a, b) => compare(b, a));

  for (const value of values) {
    if (worstFirst.size < k) {
      worstFirst.push(value);
      continue;
    }
    // One comparison rejects the common case: most candidates are not top-k.
    const incumbent = worstFirst.peek() as T;
    if (compare(value, incumbent) < 0) worstFirst.replaceRoot(value);
  }

  // Draining a worst-first heap yields worst → best, so reverse once.
  return worstFirst.drainSorted().reverse();
}
