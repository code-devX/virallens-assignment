/**
 * Disjoint-set union (union-find) over a fixed number of elements.
 *
 * Why this is here: reconstructing a table out of a PDF means deciding which
 * text fragments belong to the same column, and that decision is *transitive*
 * in a way pairwise comparison is not. If fragment A overlaps B horizontally
 * and B overlaps C, all three are one column even when A and C do not overlap
 * each other at all — which happens constantly with ragged right-aligned
 * numbers. Any approach that compares pairs and assigns labels has to then
 * reconcile the labels it already handed out; union-find *is* that
 * reconciliation, in near-constant time and about twenty lines.
 *
 * Both standard optimisations are implemented, and together they matter:
 *
 *   - **Union by size.** The smaller tree is hung under the larger root, which
 *     keeps depth logarithmic instead of letting a pathological merge order
 *     build a linked list.
 *   - **Path compression.** `find` re-points every node it walks straight at
 *     the root, so the same query is O(1) afterwards.
 *
 * With both, a sequence of m operations over n elements costs O(m · α(n)),
 * where α is the inverse Ackermann function — below 5 for any n that fits in
 * this universe, so it is constant for practical purposes. Union by size alone
 * would be O(m log n); path compression alone O(m log n) amortised.
 *
 * The structure is index-based rather than generic over keys. Callers hold
 * their own array of elements and pass indices, which avoids hashing on the
 * hot path and keeps the whole thing in two flat `Int32Array`s — contiguous
 * memory, no pointer chasing, no garbage.
 */
export class DisjointSet {
  /** `parent[i]` is i's parent, or i itself when i is a root. */
  private readonly parent: Int32Array;
  /** Size of the tree rooted at i. Only meaningful when i is a root. */
  private readonly treeSize: Int32Array;
  private groupCount: number;

  constructor(size: number) {
    if (!Number.isInteger(size) || size < 0) {
      throw new RangeError(`DisjointSet size must be a non-negative integer, got ${size}`);
    }
    this.parent = new Int32Array(size);
    this.treeSize = new Int32Array(size).fill(1);
    // Every element starts in its own set.
    for (let i = 0; i < size; i++) this.parent[i] = i;
    this.groupCount = size;
  }

  get size(): number {
    return this.parent.length;
  }

  /** How many distinct sets remain. Starts at `size`, decreases on each union. */
  get groups(): number {
    return this.groupCount;
  }

  /**
   * The representative of i's set, compressing the path walked on the way.
   *
   * Iterative rather than recursive: a deliberately adversarial input (or
   * simply a very wide PDF) could otherwise reach a stack depth proportional
   * to the tree height, and a crash in a parser is a denial of service.
   */
  find(i: number): number {
    this.assertIndex(i);
    let root = i;
    while (this.parent[root] !== root) root = this.parent[root] as number;

    // Second pass: point everything from i up to the root directly at it.
    let node = i;
    while (this.parent[node] !== root) {
      const next = this.parent[node] as number;
      this.parent[node] = root;
      node = next;
    }
    return root;
  }

  /**
   * Merge the sets containing a and b.
   *
   * @returns true if they were separate and are now joined; false if they were
   *          already in the same set. Callers use the return value to count
   *          genuine merges without a second `find`.
   */
  union(a: number, b: number): boolean {
    let rootA = this.find(a);
    let rootB = this.find(b);
    if (rootA === rootB) return false;

    // Union by size: the larger tree keeps its root, so depth grows slowly.
    if ((this.treeSize[rootA] as number) < (this.treeSize[rootB] as number)) {
      [rootA, rootB] = [rootB, rootA];
    }
    this.parent[rootB] = rootA;
    this.treeSize[rootA] = (this.treeSize[rootA] as number) + (this.treeSize[rootB] as number);
    this.groupCount -= 1;
    return true;
  }

  connected(a: number, b: number): boolean {
    return this.find(a) === this.find(b);
  }

  /** Size of the set containing i. */
  sizeOf(i: number): number {
    return this.treeSize[this.find(i)] as number;
  }

  /**
   * The sets, as arrays of indices.
   *
   * Each group's members are ascending, and the groups themselves are ordered
   * by their smallest member — so the output is deterministic regardless of the
   * order the unions happened in. Callers downstream of this (column ordering,
   * for one) depend on stable output, and "whatever order the Map iterated" is
   * not stable across input permutations.
   */
  groupsAsArrays(): number[][] {
    const byRoot = new Map<number, number[]>();
    for (let i = 0; i < this.parent.length; i++) {
      const root = this.find(i);
      const bucket = byRoot.get(root);
      if (bucket) bucket.push(i);
      else byRoot.set(root, [i]);
    }
    return [...byRoot.values()].sort((a, b) => (a[0] as number) - (b[0] as number));
  }

  private assertIndex(i: number): void {
    if (!Number.isInteger(i) || i < 0 || i >= this.parent.length) {
      throw new RangeError(`index ${i} is outside DisjointSet of size ${this.parent.length}`);
    }
  }
}
