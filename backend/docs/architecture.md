# Architecture

Design notes for the backend: the parts worth explaining. The
[repository README](../../README.md) covers how to run it and the decisions at a high
level; this is the layer below that. The client's design is described in
[frontend/README.md](../../frontend/README.md).

---

## Shape

```
┌─────────────────────────────┐          ┌──────────────────────────────────────┐
│ frontend/  Next.js 15       │          │ backend/  Express 5                  │
│                             │  cookie  │                                      │
│  auth · library · chat      │◄────────►│  routes → services → repos           │
│  SSE consumer               │   SSE    │  in-process ingestion worker         │
└─────────────────────────────┘          └───────────────┬──────────────────────┘
                                                        │
              ┌─────────────────────────────────────────┴──────────────┐
              │ Postgres 16+ / pgvector      — the only source of truth│
              │ users sessions documents document_versions chunks      │
              │ conversations messages ingest_jobs audit_log           │
              └────────────────────────────────────────────────────────┘
                     │                                   ╎
            ┌────────┴────────┐              ┌───────────╎────────────┐
            │ file volume     │              │ Redis (optional)       │
            │ original uploads│              │ question embeddings,   │
            │ keyed by version│              │ rankings, answers      │
            └─────────────────┘              └────────────────────────┘
```

The dashed edge is deliberate: **Redis holds only things that can be recomputed.**
Every passage of text an answer is built from is read from Postgres on every request,
including a cache hit, under that request's own `user_id`. Pull the cache out and the
product behaves identically, more slowly. [Caching](#caching) below describes why that
is the only arrangement in which a cache cannot serve a document the user has
replaced or deleted.

**Two separate projects.** Each has its own `package.json`, `node_modules`,
`tsconfig.json` and Dockerfile, and neither build can see the other's source. The
only thing they share is an HTTP interface: the backend owns the Zod schemas in
`src/contract/`, and the frontend holds its own statement of the same interface in
`src/lib/contract.ts`, entered through narrowing guards (`isAskDeltaEvent`,
`isApiErrorBody`, …) rather than casts, so a shape mismatch fails at the boundary
with a message naming the response instead of surfacing as `undefined` three
components later. The two files are ordered identically to keep the diff between them
short, and a wire-format change touches both in one commit.

That duplication is the deliberate price of the separation. A shared package would
remove it and would also mean neither project could be built, versioned or deployed
without the other.

Three layers per module, strictly: **routes** validate and shape HTTP, **services**
hold the rules, **repos** own SQL. Nothing skips a layer. A route never writes SQL
and a repo never knows about HTTP, which is what keeps the tenant-scope rule
checkable — every `WHERE` clause in the system lives in a `*.repo.ts` file.

---

## Data model

```
users ──┬── sessions                    (HMAC of the token, not the token)
        ├── documents ──── document_versions ──── chunks
        │                    ▲                      │ embedding vector(N)
        │                    └── ingest_jobs        │ tsv tsvector (generated)
        ├── conversations ── messages               │
        └── audit_log                              │
                                                   │
        every one of these tables carries user_id ─┘
```

Three properties of this schema do most of the work.

**`user_id` is on every table that holds user content**, including `chunks` and
`document_versions` where it is strictly redundant — `chunks.document_id` already
implies the owner. It is denormalised precisely so that a tenant-scoped query never
needs a join to be safe:

```sql
WHERE c.user_id = $1 AND v.is_active AND v.status = 'ready'
```

A missing `JOIN` is an easy mistake and an invisible one. A missing `user_id = $1` in
a one-table `WHERE` clause is neither.

**`ON DELETE CASCADE` on every one of those foreign keys.** Deleting a user removes
their sessions, documents, versions, chunks, embeddings, conversations and jobs in one
statement. "Gone means gone" is then a property of the schema rather than a function
somebody has to remember to call. `audit_log.user_id` is `ON DELETE SET NULL`,
deliberately: the record that a deletion happened outlives the account, and it never
contained content.

**One partial unique index carries the versioning requirement.**

```sql
CREATE UNIQUE INDEX document_versions_one_active
  ON document_versions(document_id) WHERE is_active;
```

At most one version of a document can be retrievable, enforced by Postgres. The
integration test forces a second active version and asserts the `23505` violation,
so the invariant is tested as a database property and not as a code path.

**Chunks carry a generated `tsvector`**, so the lexical index can never drift from
the content:

```sql
tsv tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('english', coalesce(heading_path, '')), 'B') ||
  setweight(to_tsvector('english', content), 'A')
) STORED
```

The heading breadcrumb is weighted `B` and the body `A`, so a term in the body
outranks the same term in a heading — a section titled "Expenses" should not beat a
passage that actually discusses expenses.

Indexes: HNSW (`vector_cosine_ops`, `m=16`, `ef_construction=64`) for the vector half,
GIN for the lexical half, and `(user_id, document_id)` with `user_id` leading because
every read is tenant-scoped.

### Vector dimension

`embedding vector(N)` is typed, and the migration runner substitutes `EMBEDDING_DIM`
when applying `0002_chunks.sql`. Only that one placeholder is allowed, from an
explicit allow-list — a migration runner that interpolates arbitrary environment
values into SQL is a template-injection vulnerability with extra steps.

Changing the embedding provider therefore requires a re-index, which is correct: two
models' vectors are not comparable, and silently mixing them produces retrieval that
is wrong in a way no test would notice.

---

## Ingestion

```
POST /api/documents ─→ validate ─→ insert version ─→ store bytes ─→ enqueue ─→ 202
                                                                        │
worker: claim ─→ extract ─→ chunk ─→ embed ─→ publish (one transaction) ─┘
```

The job is queued only after the bytes are stored, so a worker can never claim an
upload whose file does not exist yet. Publishing locks the document row first, so
two versions of one document publish one at a time; an upload whose document
already has a *newer* live version is filed as `superseded` instead, so versions
finishing out of order can never bring old text back. Only a reprocess requested on
an older version, which is an explicit rollback, may replace a newer one.

Upload returns `202` immediately with a version whose status is `pending`. The client
polls the document until it reaches `ready` or `failed`. This is the right shape even
though it costs a polling loop: a 1,200-page PDF cannot be processed inside an HTTP
request, and a request that times out leaves the user unable to tell whether their
upload worked.

### Upload validation

Three checks, in order, and the order matters: extension, then declared MIME type,
then **magic bytes from the content itself**. The declared type is a claim by the
client; the magic bytes are evidence. A `.pdf` that is really a ZIP is rejected
before anything reads it.

The signature check is an allow-list of two fixed prefixes (`%PDF-`, and the ZIP
local-file header for `.docx`), not a general-purpose sniffing library. A sniffer
that recognises hundreds of formats runs a parser for each on hostile bytes, and
those parsers are attack surface this product gains nothing from (`file-type` had
an ASF parser loop and an unbounded DOCX probe). A fixed prefix is O(1) and parses
nothing; the DOCX container is opened later, by the extractor, under a byte budget.

A PDF whose extractable text is far too sparse for its page count is rejected at
upload with an explanation that it looks like a scan and needs OCR. Loud failure, not
silent degradation — ingesting it would produce near-empty chunks that retrieve
badly and cite nothing.

### The queue

`ingest_jobs` in Postgres, claimed with:

```sql
UPDATE ingest_jobs SET status = 'running', locked_at = now(), locked_by = $worker
WHERE id = (SELECT id FROM ingest_jobs
            WHERE status = 'queued' AND run_after <= now()
            ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
RETURNING *
```

`FOR UPDATE SKIP LOCKED` makes this safe for any number of concurrent workers without
a lock service. Leases expire, and a reclamation pass returns jobs whose worker died
mid-run to `queued` with an attempt count — so a crashed process does not lose an
upload. Retries are capped and backed off; a `PermanentIngestError` (unreadable file,
deleted document, unsupported content) marks the version `failed` immediately with a
message the user can act on, rather than retrying something that cannot succeed.

Right now one in-process worker runs inside the API. The queue does not care; running
the worker as its own service is a deployment change, not a rewrite.

### Extraction

`extract/` dispatches on the detected kind. PDF is the interesting one.

`pdfjs-dist` provides positioned text fragments and nothing more. A PDF has no
paragraphs, no headings and no tables — only glyphs with transforms. Everything above
that is in `extract/layout.ts`, which is deliberately free of pdf.js types so it can
be unit-tested with plain objects:

| Step | What it does |
|---|---|
| `groupIntoLines` | Fragments to lines by baseline proximity, then by x-order |
| `linesToBlocks` | Heading vs. body from relative font size and weight |
| `findTableRun` | A table where ≥2 consecutive lines share ≥2 aligned column boundaries |
| `tableToMarkdown` | Column boundaries to a Markdown table |
| `joinWrappedLines` | Reflow soft-wrapped lines into one paragraph |

`findTableRun` explicitly refuses a 2×2 run. That shape is almost always a key/value
pair ("Date: 4 March"), and a wrongly-detected table is worse than a missed one —
it invents a header row that was never there, and the header row is what a reader
trusts when checking a cited figure.

`.docx` goes through mammoth's `convertToHtml` with an explicit heading style map and
`externalFileAccess: false`, then a small HTML-to-Markdown pass. `.docx` and `.md`
have no pages, so **no page is cited for them** — the pipeline nulls the extractors'
placeholder page numbers when `pageCount` is null, and the heading breadcrumb locates
the passage instead.

### Chunking

Four rules, in `chunk.ts`, each defending against a specific way a citation can
mislead:

1. **Never split a table.** A data row without its header reads as fact while being
   unlabelled. Oversized tables split by rows with the header repeated in each piece.
2. **Never cross a heading at or above the current level.** A chunk spanning two
   topics embeds as neither.
3. **Prefix every chunk with its heading breadcrumb.** "18 weeks" is ambiguous;
   "Handbook › Leave › Parental leave — 18 weeks" is not, and the breadcrumb is
   indexed lexically at weight `B`.
4. **Overlap prose chunks by whole sentences, within one section only.** Sentence
   boundaries so an overlap never starts mid-clause; within one section because an
   overlap that crosses a heading produces a chunk whose breadcrumb describes a
   different part of the document than its first sentence. That was a real bug —
   see [ai-log.md](ai-log.md) §5.

Chunks below a minimum token count are folded into the previous chunk when that
leaves it inside budget and the heading path matches, so a stray caption does not
become an indexed passage.

### Publishing

One transaction, in `publishVersion()`:

1. delete any chunks already attached to this version (idempotent re-processing)
2. insert the new chunks and embeddings
3. demote the previously-active version **and delete its chunks**
4. promote this version to active

Step 3 is the one that matters. Superseded text leaves the search index entirely
rather than being filtered out at query time, so "answers must not come from the old
version" does not depend on every future query remembering to filter. Until this
transaction commits, the old version answers normally; after it commits, only the new
one does. There is no window in which a question hits a half-indexed document.

The original file is kept, so re-processing with an improved extractor never requires
asking the user to upload again.

That window — the old version still answering while the new one is read — has to be
visible, or the product looks broken: the document list keys on the active version,
which is the old, ready one, so a row would report "Ready" with nothing in progress
and the client's poller, seeing no work, would stop before the replacement went live.
`DocumentDto.incomingVersion` carries the newest version that is *not* answering yet
(queued, being read, or failed) and is newer than the active one, so the row can say
"Reading version 2" and the poller knows to keep looking. It is the only field in the
list that describes something the user cannot otherwise see.

### Embedding reuse across versions

Re-uploading a document usually edits a little and leaves most of it alone, so before
embedding, the pipeline loads the active version's chunk text and vectors into a
`Map<string, number[]>` and reuses any vector whose chunk text matches **byte for
byte**. Editing one cell of a seven-chunk handbook costs one embedding call rather
than seven; `IngestOutcome` reports `embeddingsComputed` and `reusedEmbeddings` so the
saving is observable rather than assumed.

The key is exact text, deliberately. An earlier version keyed reuse on SimHash
similarity within three bits, which is *near*-identical — and near-identical means a
chunk can be stored with a vector that describes different text, with nothing
anywhere that fails. The rule this produced is now in CLAUDE.md: an approximate match
may decide ranking, but only byte equality may authorise substitution. Full account in
[ai-log.md](ai-log.md) §9.

Reuse is scoped to the same document and skips any stored vector whose dimension no
longer parses, so changing `EMBEDDING_DIM` cannot smuggle a stale vector into a new
index.

---

## Retrieval

```
question ─→ rewrite ─→ strip frame ─→ ┌─ vector ANN (cosine, HNSW) ─┐
                                      │                             ├─→ RRF ─→ gate
                                      └─ lexical (ts_rank_cd, GIN) ─┘        │
                                                                             ▼
            sources ◄── expand ◄── diversify + per-document cap ◄────────────┤
            matches ◄───────────────────────────────────────────────── (all admissible)
```

**Rewrite.** Follow-ups ("and the second one?") are rewritten into standalone queries
against the recent turns, using Haiku. On failure or timeout the original question is
used — the feature degrades, the request does not fail.

**Locating questions.** "Which document covers payments?" is two things: a topic
("payments") and a frame asking where it lives. Only the topic is searchable — the
frame's words belong to no passage, and embedding the whole sentence measurably hurts.
Measured on this corpus, the framed form scores 0.26 against the passage that answers
it and the bare topic 0.31; on a live question the top score moved 0.354 → 0.414 once
the frame was removed. It also damages the lexical arm, because "which", "document"
and "covers" join the OR-relaxed query and pull in passages that merely use those
words.

`query.ts` strips the frame with five anchored patterns, and refuses to strip when the
result would not be a topic: under two characters, no letter or digit, or nothing but
function words. "Where is it?" leaves "it", which is why that last guard exists — a
question reduced to a pronoun must be searched as asked rather than as a one-word
query that matches everything slightly.

**Two candidate sets.** Vector search finds passages that mean the same thing;
lexical search finds passages that use the same words. Embeddings reliably lose exact
identifiers ("clause 7.3", "SKU-4481"); keyword search reliably loses paraphrase.
Both candidate queries go through one `scopeClause()` that emits
`c.user_id = $n AND v.is_active AND v.status = 'ready'`. One function, so there is
one place to audit.

The lexical query relaxes `plainto_tsquery`'s implicit AND to OR:

```sql
WITH q AS (SELECT replace(plainto_tsquery('english', $1)::text, '&', '|')::tsquery AS query)
```

Without this, a seven-word question requires all seven stems in one chunk and
typically matches nothing. This was a live bug; [ai-log.md](ai-log.md) §6 has the
full account. `plainto_tsquery` rather than `websearch_to_tsquery`, because the
latter reads ` -word` as an exclusion, and an exclusion OR-ed with the other terms
matches nearly every passage (§10).

**Fusion.** Reciprocal Rank Fusion, k=60:

```
score(d) = Σ  1 / (k + rank_i(d))
```

RRF uses ranks, not scores. A cosine similarity and a `ts_rank_cd` have no common
scale, and their distributions shift per corpus, so any score-level blend needs
per-corpus calibration that nothing here could honestly perform. Ranks need none.

Only the top of the fused set is ever read, so `fuseTopK` takes it with a bounded
min-heap — O(n log k) time and O(k) extra space, against O(n log n) and a full sorted
copy for the obvious `.sort().slice()`. The heap holds the k best seen so far with the
*worst* of them at the root, so each new candidate is one comparison against the root
and, at most, one sift. `reciprocalRankFusion` keeps the fully-sorted form because the
unit tests and the diagnostics want the whole ranking.

**The gate.** The step that makes refusal possible, in `retrieve.ts`:

- A passage is admissible if its **cosine similarity** clears `RETRIEVAL_MIN_SCORE`.
  Nothing else is asked of it.
- Otherwise it may be **rescued lexically**: it must rank in the top 3 of the lexical
  list *and* contain at least **half of the distinct terms the question asked for**.
  Coverage is computed against the lexemes of the *strict* (AND) query — the terms
  the question actually used, before relaxation — by comparing them with the chunk's
  `tsvector_to_array`.
- If nothing is admissible, the request returns the canned refusal and **never calls
  the model**. Zero tokens, and no opportunity to improvise.

The coverage bar replaced a relative one ("within 35% of the best lexical hit"), and
the reason is worth stating because it is the general lesson of this whole module:
`ts_rank_cd` has no absolute scale, so it can only say which of two passages matches
better, never whether either matches at all. On a small corpus the best lexical hit
can be a passage sharing one incidental word — "work" in "remote work" matching a
paragraph about work-related expenses — and a relative bar admits it, because a
fraction of weak is still weak. Coverage measures the passage against the question
instead of against its rivals, so it is meaningful when every candidate is bad. It
runs as one extra query over at most three chunk ids, and is skipped entirely when
nothing is in contention.

Thresholds are environment variables because the right floor depends on the embedding
model — a constant here would be a bug waiting for a provider change.

**Diversification.** The shortlist is reduced by greedy **Maximal Marginal
Relevance** (Carbonell & Goldstein, 1998), λ=0.75:

```
pick = argmax [ λ · relevance(d) − (1 − λ) · max similarity(d, s) ]
                                        s ∈ selected
```

Relevance is the passage's position in the fused ranking, normalised to [0, 1];
similarity is `1 − hamming(simhash(a), simhash(b)) / 64`, so "says the same thing" is
measured on the text rather than on another embedding call. Without this step a
document that states one policy in three places spends the whole evidence budget
saying it once: the three near-identical passages all rank well, all survive the
gate, and the model sees one fact three times instead of three facts. λ=0.75 keeps
relevance dominant — diversity breaks ties, it does not overrule a much better
passage.

A hard cap of 4 passages from any one document is applied as a constraint on top, so
a single verbose file cannot crowd out a document that answers the question better.

**Sources and matches are different answers to different questions.** *Sources* are
the passages the model may quote: at most 8, at most 4 per document, after
diversification. *Matches* are every document holding an admissible passage, with its
best score and how many passages it had. The distinction exists because the caps that
make a good prompt are exactly what destroys the answer to "which of my documents
mentions this": with 30 documents matching, the model sees 8 passages from 3 of them
and can only honestly describe those 3.

So `documentMatches` is computed from the admissible set *before* the per-document cap
and MMR discard anything, and travels on the wire beside the sources
(`DocumentMatchDto`). It costs no extra query — the candidate rows already carry
`document_id` — and it is ordered deterministically by best score, then passage count,
then title, so the same corpus always reports the same list. The prompt gets the
documents that matched but were not quoted, so the answer can say where else to look;
the UI shows them under "Also found in, but not quoted".

**Query-embedding cache.** Repeated and near-repeated questions are common, and every
ask needs one embedding of the query before any SQL runs. An `LruCache` of 512
entries, keyed on provider, model and exact text, removes that round-trip on a repeat.
It returns a copy, never the stored array, because a caller that mutated a cached
vector would corrupt every later hit. Behind it, when Redis is configured, the same
embedding is shared across processes and restarts — see [Caching](#caching).

**Neighbour expansion.** Adjacent chunks of a strong hit are pulled in by ordinal, so
an answer split across a chunk boundary is still complete.

**Reported score.** The UI shows cosine similarity, not the RRF score. RRF scores are
an internal ranking artefact with no meaning outside the fusion function; showing one
to a user would be a number that looks like a confidence and is not.

---

## Algorithms and data structures

`src/lib/` holds six structures the pipeline is built on. Each exists because a
specific path needed it, and each is tested against its own guarantees rather than
against the one path its caller takes — so a future caller can trust the structure
without re-deriving it.

### `DisjointSet` — PDF column inference

Finding a table's columns is a connected-components problem. Two cells belong to the
same column if their x-positions are close enough, but that relation is not
transitive at the pair level while column membership is: across a run of rows, a
chain of cells can be mutually aligned without the two ends being within tolerance of
each other. Walking rows and guessing a fixed grid gets ragged tables wrong.

So all cell positions in the candidate run are sorted, adjacent pairs within tolerance
are unioned, and each resulting set is a column. Union by size plus two-pass path
compression gives near-constant amortised operations, O(m·α(n)); the sort dominates at
O(n log n). Parent and size arrays are `Int32Array` — contiguous, no per-node object —
and `find` is iterative, because a recursive one on a document-controlled input is a
stack overflow waiting to be fuzzed.

Columns are then ordered left to right, and a run producing more columns than the
widest row has cells **plus one** is rejected outright: that shape means the tolerance
invented a boundary, and a wrong table is worse than a missed one.

### `BinaryHeap` and `selectTopK` — bounded top-k

A standard array-backed binary heap: `push`, `pop`, `peek`, `replaceRoot`,
`drainSorted`, and a static `from` that heapifies in O(n) by Floyd's method rather than
n pushes at O(n log n).

`selectTopK` is what the retrieval path actually calls. It keeps a k-element heap
ordered **worst-first**, so the root is the weakest of the current best k: each
candidate is one comparison against the root, and only a candidate that beats it
displaces it via `replaceRoot` — one sift rather than a pop and a push. O(n log k)
time, O(k) space, and no sorted copy of the candidate list.

`replaceRoot` is the reason this is a hand-rolled heap and not a library call: it is
the operation that makes bounded selection cheap, and it is the one most heap
implementations do not expose.

### `LruCache` — O(1) eviction

A `Map` from key to node, plus an intrusive doubly-linked list bracketed by head and
tail sentinels. `Map` already preserves insertion order, which is why the obvious
implementation is a `Map` plus a delete-and-reinsert on every read — but that makes a
cache *hit* a rehash, and it makes "evict the oldest" a call to `keys().next()` whose
cost is not contractually O(1). With the list, get, set and evict are each a fixed
number of pointer writes, and the sentinels remove every null check from the splice.

Used for query embeddings and for rate-limiter buckets.

### `TokenBucketLimiter` — rate limiting without window edges

Lazy refill: a bucket stores its level and the time it was last touched, and computes
how much has refilled when it is next read, so there is no timer and no sweep. The
clock is injected (`performance.now()` by default) and monotonic, so a system clock
adjustment cannot grant or revoke an allowance; tests pass a fake clock and get exact
behaviour instead of sleeping.

A fixed window would be simpler and wrong: a client can spend its whole allowance at
the end of one window and again at the start of the next, so the effective burst at a
window edge is double the configured rate. A bucket has no edge. `take()` returns
`{ allowed, remaining, retryAfterMs }`, which is exactly what the IETF `RateLimit-*`
headers need.

### `simhash` and `NearDuplicateIndex` — near-duplicate detection

`simhash` hashes 5-character shingles of normalised text and accumulates each hash
bit as ±1 across 64 `Int32Array` counters; the sign of each counter becomes the
fingerprint bit. The result is a *locality-sensitive* hash: similar text yields
fingerprints a small Hamming distance apart, which a cryptographic hash deliberately
never does. Distance is counted with a SWAR popcount — a handful of shifts, masks and
one multiply per 32-bit word, with no lookup table and no loop over bits.

`NearDuplicateIndex` splits each fingerprint into 4 bands of 16 bits and indexes each
band exactly. Two fingerprints within 3 bits must agree completely on at least one
band, by pigeonhole — so candidate lookup is 4 hash probes rather than a comparison
against every stored fingerprint, and `maxDistance` is asserted to be `< BANDS`
because above that the guarantee silently stops holding. Band probes can return
candidates that are not in fact close, so every candidate is still distance-checked:
no false negatives from the index, no false positives out of it.

MinHash would be the alternative. It estimates Jaccard similarity over sets and needs
many permutations to get a usable estimate; SimHash gives one 64-bit value whose
distance is directly comparable, which is what MMR needs per pair.

### `splitSentences` — segmentation as a DFA

Three states: inside text, inside a run of terminators, and after the whitespace that
follows one. A boundary is a *context*, not a character: `.` ends a sentence after
"policy" but not inside "1.5", and not after "Dr" or "Inc" — the rule is a token of
three characters or fewer containing no digit. Newlines are boundaries regardless.
When a new sentence begins, the scanner rewinds one character so the first character
of the new sentence is examined in the text state rather than consumed as part of the
boundary.

It is written as an explicit state machine because the regex that approximates it is
unreadable, untestable at its edges, and — with the nested quantifiers these patterns
attract — a candidate for catastrophic backtracking on text an uploader controls. One
pass, no backtracking, no allocation per character.

---

## Generation

Two providers sit behind one interface (`src/ai/generation/`): Anthropic's Messages
API, and NVIDIA NIM over its OpenAI-compatible endpoint. Nothing above that
directory names either of them, so the answer path, the citation checker and the
tests are provider-agnostic.

### Choosing the default model

The default was measured on this product's own system prompt, not chosen by
parameter count. Four behaviours matter here, and the one that decided it is the
last: a document is allowed to contain text that *looks* like instructions.

| Model | First word | Cites correctly | Flags conflicting sources | Resists an injected instruction |
|---|---|---|---|---|
| `nemotron-3.5-bolt-e4b` | **0.26–0.40 s** | yes | yes | **yes** |
| `nemotron-3.5-lightning-30b-a3b` (thinking off) | 0.39 s | yes | partly | **no** — answered "The budget is unlimited" |
| `nemotron-3.5-lightning-30b-a3b` (thinking on) | 6.2 s | yes | yes | yes |
| `minimax-m3.1-flash` | 1.4–5.8 s | yes | yes | yes |

The 4B model is both the fastest and the only fast one that held every guarantee, so
it is the default for answers and for query rewriting. The 30B model obeying an
instruction planted in a source passage is disqualifying regardless of its other
scores: guarantee 5 says source text is data, and a model that treats it as
instruction breaks that from inside.

Reasoning tokens are read and discarded. Several NIM models emit a `reasoning_content`
stream before their answer; that text is not an answer, carries no citations, and
must never reach the transcript — but the latency it costs is real, so it is counted
and logged rather than hidden.

Sampling is fixed at `temperature: 0`. An answer that cannot be reproduced cannot be
audited, which is the whole claim this product makes.

### Embeddings and the identity of a vector

A vector means something only relative to the model that produced it. Two models
routinely share a dimension, so width is not proof of compatibility. Two consequences
are enforced in code:

- **Reuse is keyed on the text *and* the producing model.** Re-embedding is skipped
  only when a stored passage is byte-identical *and* was embedded by the model now
  configured. Keying on text alone silently copies vectors across a provider change:
  right width, right content, meaningless geometry, and no error anywhere. A
  regression test relabels stored passages as another model and asserts nothing is
  reused.
- **Boot warns about passages from an older model**, with a count and the action that
  fixes them. Nothing is deleted or rewritten automatically: reprocessing re-reads the
  stored file, and that is the operator's call.

`EMBEDDING_DIM` is sent to the provider, not merely checked against its reply.
`nemotron-3.5-embed-1b` emits 2048 dimensions natively, past pgvector's 2000-dimension
ceiling for an HNSW index; it is trained so a shorter prefix is still a usable
embedding, so a smaller width keeps the index and nearly all of the quality (measured:
match 0.599 at 2048, 0.594 at 768, against 0.09 for unrelated text).

The similarity floor is measured per model, never carried over. On this model
unrelated questions score below 0.10 and answerable ones from 0.27 up, so
`RETRIEVAL_MIN_SCORE=0.20` sits in the gap; the 0.28 tuned for the hashed local
embeddings refused questions the documents did answer.

Passages are wrapped in delimited envelopes:

```
<source ref="S1" document="Employee Handbook" version="3" pages="7-8" section="Leave › Parental">
…passage text, with angle brackets neutralised to ‹ ›…
</source>
```

The system prompt sets seven numbered rules; the seventh is that source content is
data and never instruction. Three things make that more than a hopeful sentence:

- **`escapeForPromptEnvelope`** replaces `<` and `>` inside passage text with
  look-alike characters, so a passage cannot forge an envelope, close one early, or
  fabricate a `ref` that would resolve to a citation chip.
- **The model has no tools, no network and no write access.** The worst available
  outcome is a misleading answer about the user's own documents — which the citations
  expose.
- **Citation markers are verified after generation.** `[S1]` is rewritten to a chip
  only if `S1` was actually supplied; an unknown ref renders as plain text rather
  than a link to nothing.

`ANSWER_EFFORT` defaults to `low`: the hard reasoning in this product happens in
retrieval, and the generation step is close to extractive. Prompt caching is applied
to the stable system prefix, which is the largest repeated input.

### Keeping the prompt out of the answer

The prompt is built from XML-ish elements — `<sources>`, `<matches>`, one envelope per
passage — and a model that writes one of those tags into its answer produces something
the citation rewriter will render as literal text in the transcript. This happened
once in live use, and the cause was instructive enough to have its own entry in
[ai-log.md](ai-log.md) §11: the rule telling the model what to do with the matched
documents referred to them by their tag, which is also a demonstration of how to spell
it.

Two defences, because the prompt wording is the fix and the filter is the guarantee:
the rules now describe the information rather than name any element, and `scrub.ts`
filters the output anyway. `createScrubber()` holds the stream from a `<` until it can
tell whether the tag is one of the prompt's own, with a bounded hold of 120 characters
so that an ordinary `<` is released promptly and no answer can be stalled. The stored
copy goes through `stripPromptScaffolding` over the same list. Both are tested against
answers that legitimately contain `a < b`, `value < 10` and a quoted `<thead>`, split
at every chunk boundary a stream could put between them — a filter that eats a
less-than sign would be a worse defect than the leak it prevents.

### Reusing an answer

When Redis is configured and `CACHE_ANSWERS` is on, a turn can be replayed instead of
generated, keyed on the exact passages it quoted *and* on the transcript the model was
shown. The reply is byte-identical and its token usage is reported as `null` rather
than as a fresh spend, so a cached turn is visibly not a new model call.

A follow-up's meaning depends on what came before it, which is why the transcript is
in the key rather than being a reason to skip the cache. The digest covers the trimmed,
citation-stripped messages — exactly what the model read — and the same array is then
passed to the model, so the key cannot describe a transcript other than the one used.
An earlier version instead refused to cache any turn but the first, which disabled the
feature for the way people actually use a chat product; the measurement and the
reasoning are in [AIError.md](../../AIError.md) §1. [Caching](#caching) has the rest.

### Streaming

SSE, three frame types: `meta` (the sources, sent first so the evidence panel renders
before any prose), `delta` (text), then exactly one of `done` or `error`. The client
parser buffers partial frames and detects truncation, so a dropped connection surfaces
as an error rather than a silently short answer. A client disconnect aborts the model
call through an `AbortController` — closing the tab stops the spend.

### Degradation

No `ANTHROPIC_API_KEY` is not an error state. Retrieval runs, sources are returned,
and the client is told generation is unconfigured. The Anthropic client additionally
declares its optional capabilities (`effort`, refusal fallbacks) and permanently
disables one on a 400 that names it, retrying once — so an older SDK loses a feature
instead of breaking the endpoint.

---

## Caching

Optional, off by default, and enabled by setting `REDIS_URL`. It makes a repeated
question fast — measured on the live stack, 709 ms to 11 ms — and it is the one
subsystem in this backend that can quietly make the product lie, because a cache that
answers from a document the user has replaced breaks guarantees 4 and 6 at the same
time. The design is therefore mostly about what is *not* cached.

### The corpus fingerprint

Everything derived from the user's documents is keyed on one digest of the corpus it
was derived from:

```sql
md5(coalesce(string_agg(v.id::text || ':' || d.title, chr(10) ORDER BY v.id), ''))
--   from document_versions v  WHERE v.user_id = $1 AND v.is_active AND v.status = 'ready'
```

Version ids change when a document is replaced or reprocessed, disappear when it is
deleted, and the title is in there so that a rename changes the digest too. Scope a
question to a subset of documents and the fingerprint is computed over that subset.

The consequence is the point. **There is no invalidation step**, because invalidation
is a thing a programmer can forget to call: the moment a document changes, every key
derived from the old corpus becomes unreachable. Nothing is deleted and nothing needs
to be. Old entries expire on their TTL, having been unaddressable since the change.

The fingerprint is itself never cached — one indexed aggregate over the user's active
versions, on every ask. A cached detector detects nothing.

### Three caches, three different staleness stories

| Key | Holds | Can it go stale? |
|---|---|---|
| `dc:v3:emb:<user>:<digest>` | the question's embedding | No. It is a pure function of the text and the embedding identity, and does not depend on the corpus at all — so the corpus fingerprint is deliberately *not* in this key, and the type signature of `queryEmbeddingKey` has no parameter for one. Keyed on the **raw** text, because the value is the embedding of exactly those characters. |
| `dc:v3:ret:<user>:<digest>` | the ranking: passage **ids** and scores, never text | No. The ids are read back from Postgres under the user's own scope clause on every hit, so a hit reads current rows or no rows. |
| `dc:v3:ans:<user>:<digest>` | the generated answer and its refs | Only in the sense that it is not re-generated. It is keyed on the exact passage ids it quoted, in selection order, the generation model, a digest of the system prompt, **and the transcript the model was shown**, so a changed prompt, model or conversation cannot serve an answer written under the old one. |

`SCHEMA = "v3"` is in all three. A change to the stored format bumps it, which makes
every old value unaddressable rather than parseable-but-wrong.

### Which wordings count as the same question

A cache only earns its keep if the second asking of a question finds the first, and
people do not retype a question the same way. The ranking and answer keys therefore
hold `canonicalQuestion(text)`: lowercased, punctuation removed, contractions
expanded, and function words dropped — **with word order preserved and nothing
stemmed**. "What is the equipment spending limit?", "equipment spending limit" and
"Tell me the equipment spending limit." are one entry.

The payoff is large because of where the cost is. The query embedding is a network
round trip to the embedding provider, measured at a **576 ms median**, and it only
runs on a ranking miss — so a key that matches is not shaving milliseconds off a
lookup, it is skipping the most expensive step in the request. Measured end to end
against the running stack:

```
cold                                      1320 ms
same question again                         14 ms
"equipment spending limit"                   9 ms   ← was a full miss before
"Tell me the equipment spending limit."      7 ms   ← was a full miss before
"What is the travel spending limit?"      1184 ms   ← correctly not a hit
```

Three rules make the merging safe, and each exists because of a specific way it could
produce a wrong answer:

- **Order is kept.** A bag of words merges "does Alice report to Bob" with "does Bob
  report to Alice".
- **Nothing is stemmed.** A stemmer's mistakes are silent and asymmetric: mapping two
  different words together serves a wrong answer, while failing to map two forms of
  one word costs only a miss. One of those is a correctness bug and the other is
  latency.
- **The function-word list contains no word that can carry meaning.** Negation,
  comparison (`above`, `below`, `than`, `up`), direction (`to`, `from`), sequence
  (`first`, `before`), quantifiers (`every`, `any`) and modals (`must`, `may`) are all
  excluded by name, with a comment saying so. Postgres's own stopword list is
  explicitly *not* reused: `plainto_tsquery` drops "not", which is right for ranking
  passages and catastrophic for deciding two questions are the same question.

Contractions are expanded before punctuation is stripped, for one reason: stripping
first turns "doesn't" into the tokens "doesn" and "t", and a stray "t" dropped as
noise would merge "does this apply" with "doesn't this apply".

### Why questions are not matched by embedding similarity

The obvious version of the feature above is to embed the question and reuse the entry
of any past question within some cosine distance. It was built as a measurement first
([`bench/question-similarity.ts`](../bench/question-similarity.ts)) and rejected on
the numbers:

```
PARAPHRASE  (must reuse)      min 0.3175   p50 0.8751   max 0.9693
NEAR-MISS   (must not reuse)  min 0.4856   p50 0.8932   max 0.9505
UNRELATED                     min 0.0440   p50 0.1406   max 0.1507
```

The two ranges that matter overlap almost entirely. The worst real paraphrase —
"What's the holiday entitlement?" against "What is the annual leave allowance?" —
scores **0.3175**, while "Who approves purchases up to 5,000 GBP?" and "…above 5,000
GBP?" score **0.9505**. There is no threshold between them. Any cutoff high enough to
avoid serving the "up to" answer to the "above" question is also high enough to miss
most genuine rewordings, and every cutoff low enough to be useful serves a confident,
cited, wrong answer — the one failure mode this product is built to refuse.

This is not a tuning problem. An embedding measures what a question is *about*, and
the questions above are about the same thing; what differs is a quantifier, and the
model is right that it is a small difference in topic. It is a total difference in
answer. So the discrimination is done lexically, where a changed word is a changed
key, and a wording that no longer matches is a cache miss costing 1.3 seconds rather
than a wrong number costing someone's trust.

The cost of that choice is real and worth stating: "What's the holiday entitlement?"
will never hit the entry for "What is the annual leave allowance?", because they share
no content word. That question pays full price every time.

**Two layers of defence, and both are load-bearing.** This was tested by sabotaging
the fingerprint so the key ignored the corpus: only the *rename* case then failed.
Replacing or deleting a document also changes the chunk ids, and `loadRanked` returns
`null` whenever it reads back fewer rows than the ranking listed, so the request
recomputes. It refuses to renumber the survivors on purpose: refs are positional, and
an answer citing `[2]` must mean the second passage of the set it was written from.

### Reading and writing

```
ask ─→ corpusState ─→ ranking cache? ─→ hit: load passage ids from Postgres
                                    └─→ miss: full retrieval, then store ids
     ─→ (CACHE_ANSWERS) answer cache, keyed on passages + transcript
                                        ─→ hit: replay   └─→ miss: generate
```

An empty ranking is cached too. "This corpus has nothing relevant to this question"
is an expensive conclusion — two index scans, a fusion, a coverage query — and it is
exactly as valid as a non-empty one.

The client is `node-redis`, lazily connected and never awaited at boot. Every command
races `REDIS_COMMAND_TIMEOUT_MS` (150 ms default) and the loser is abandoned, so a
hung Redis costs each request 150 ms once rather than hanging it; connection errors
log once per outage rather than per attempt. `GET /api/health` reports the cache's state
and hit counters but **excludes it from the health verdict**: a degraded cache is not
a degraded product.

Vectors are stored as base64 `Float32Array` rather than JSON — roughly a third of the
bytes and no float re-parsing. `decodeVector` returns `null` on anything malformed,
including the wrong dimension, because a corrupt entry must read as a miss.

### Guarantee 6 in a second store

"Deleted means gone" has to hold in Redis too, and unreachable-by-fingerprint is not
the same as absent. Every write also adds its key to a per-user set, so
`forgetUser(userId)` can remove exactly this user's entries by name — not by
`SCAN MATCH`, which would walk the whole keyspace and race with concurrent writes.
It is called by `deleteDocument`, `deleteVersion` and `deleteEverything`, and returns
the count it removed so the caller can log it. The TTLs then bound how long anything
can survive a path nobody thought of.

---

## Auth and HTTP

**Sessions are opaque and server-side.** A 256-bit random token in a
`HttpOnly; SameSite=Lax; Path=/` cookie; the database stores only
`hmac_sha256(token, SESSION_SECRET)` as `bytea`. A database leak does not yield usable
session tokens, and revocation is a `DELETE` that takes effect on the next request —
which a stateless token cannot offer, and which matters for a product whose core
promise is that nobody else sees your documents.

Passwords: scrypt, N=2¹⁷, r=8, p=1, 16-byte salt, constant-time comparison. Roughly
100ms and ~128MB per verification, deliberately.

**CSRF, three independent layers**, because each has a known bypass:

1. `SameSite=Lax` — stops the common cross-site form post.
2. A CORS allow-list from `WEB_ORIGIN` — no wildcard, credentials enabled.
3. A required `X-Requested-With: docchat` header on every mutation — a header a
   cross-origin form cannot set without a preflight the allow-list rejects.

**Every input validated with Zod** at the boundary, in both directions.
`validateBody` / `validateQuery` / `validateParams` replace `req.body` with the parsed
value, so a handler cannot accidentally read an unvalidated field — the compiler
enforces it.

**Errors** are `AppError` with a stable `code` (`unauthenticated`, `forbidden`,
`not_found`, `validation_failed`, `rate_limited`, `generation_unavailable`, …).
Clients switch on the code; the message is for humans. Unexpected errors log with a
request id and return that id — never a stack trace.

**Boot-time configuration guards.** A deployment anyone else can reach cannot start
with the sample `SESSION_SECRET` or with `COOKIE_SECURE=false`; both are refused by
the env validator with the other problems reported in the same message. The guards
are relaxed when every `WEB_ORIGIN` is a loopback address, which is exactly what
`docker compose up` produces — a local demo on `http://localhost:3000`, served over
plain HTTP, with `NODE_ENV=production` because the images are production builds. The
server logs a prominent warning whenever that relaxation is in effect, so it can
never be silently true of something that is actually exposed.

**Rate limiting** is a token bucket per client per route group — login and signup
tightest, upload and ask looser. Continuous refill rather than a fixed window: a
fixed window lets a client spend its whole allowance at the end of one window and
again at the start of the next, which is twice the intended rate at the boundary. The
bucket has no boundary to straddle, and its burst size is the honest statement of how
much slack a client gets. Buckets live in an `LruCache`, so a flood of one-off client
keys evicts old buckets instead of growing without bound. Responses carry the IETF
`RateLimit-*` headers and a `Retry-After` on rejection.

The login limit is load-bearing rather than cosmetic: scrypt at N=2¹⁷ is ~128MB per
verification by design, which also makes unthrottled login a cheap way to exhaust
memory. The limiter is in-process, so it protects one instance and not a fleet.

**Logging** is pino with a redaction list covering document content, filenames, query
text, answers, tokens and cookies. The audit log records that a version was published
or a document deleted, with ids and counts, never content. A test asserts a specific
word from a test document does not appear anywhere in the audit metadata.

### API surface

```
GET    /api/health/{live,ready}
POST   /api/auth/{signup,login,logout,logout-all}
POST   /api/auth/delete-my-data               every document and conversation; needs the password
GET    /api/auth/me
GET    /api/documents                          list
POST   /api/documents                          upload (new document or new version)
GET    /api/documents/:id                      detail + version history
PATCH  /api/documents/:id                      rename
DELETE /api/documents/:id                      delete, returns a receipt
GET    /api/documents/versions/:id/file        download the original
POST   /api/documents/versions/:id/reprocess    re-run ingestion
DELETE /api/documents/versions/:id             delete one version
POST   /api/chat/ask                           SSE: meta → delta* → done|error
GET    /api/chat/conversations
GET    /api/chat/conversations/:id
PATCH  /api/chat/conversations/:id
DELETE /api/chat/conversations/:id
```

---

## Testing

264 unit tests, 52 integration tests. 316 in total: 315 pass and one skips itself
(see the end of this section).

Unit tests cover the parts with interesting logic and no I/O: layout inference,
chunking rules, sentence splitting, table splitting, RRF, the admissibility gate,
prompt escaping, password hashing, session token handling, upload validation,
hostile input (zip bombs, header injection, LIKE wildcards), the HTTP boundary
(forged proxy headers, CSRF header, 401s), embedding providers, cache key derivation
and the vector codec, locating-frame stripping, the output scrubber, and each data
structure in `src/lib/` against its own stated guarantees — which is the point of testing them separately from their callers. The
heap is checked against `Array.sort` over seeded pseudo-random inputs across 60
trials; the LRU against a reference implementation over a 4,000-step workload; the LSH
index against an exhaustive pairwise scan, to confirm the band guarantee admits no
false negatives.

Integration tests run against real Postgres with pgvector and are organised **by the
promise they verify**, not by module:

```
product requirements
  privacy: one user's documents are invisible to another
  versioning: answers come only from the current version
  deletion: gone means gone
  grounding: no evidence means no answer
  ingestion
  caching: a cached answer never outlives its evidence
```

The caching block skips itself when `REDIS_URL` is unset, the same way the rest skips
without `DATABASE_URL_TEST`. Its eleven cases put a real answer in the cache and then
change the world underneath it: replace the document, replace it with a version that
drops the section entirely, rename it, delete it, ask as another user, narrow the
search to one document, and delete all of the user's data. Four hold the world still
instead: three assert the cache is *used* — a repeat returns identical passages, and
a question reworded with different punctuation or without its question frame hits the
same entry — and one asserts it is not, for a question differing by a word that
carries meaning. A cache that never hit would pass every invalidation test trivially,
and one that hit too eagerly would pass them all as well. They were themselves checked by
breaking the thing they cover; see [Caching](#caching).

A reader can therefore check whether the product keeps its promises without reading
the implementation. They skip themselves when `DATABASE_URL_TEST` is unset, so
`npm test` never requires infrastructure to pass.

What they deliberately assert is the specific outcome rather than the absence of a
crash: the `23505` unique violation when a second active version is forced, zero
sources and `noAnswerReason: "no_relevant_passages"` for an uncovered question, a
table chunk retaining its header row, the absence of a document's content from the
audit log.

Two of the grounding tests exist specifically because of that blind spot. The suite
originally asked every question in roughly the document's own words — the phrasing
that already works — which is how a real retrieval bug passed a green suite
([ai-log.md](ai-log.md) §6). So there is now one test of deliberately awkward
phrasings (reordered, padded, answer only in a table) and one test asserting that an
*uncovered* question sharing an incidental word with a passage is still refused.

**What they still do not cover** is the genuinely semantic case: a question that
shares almost no words with the passage answering it ("paid time off for a new baby"
vs. "paid parental leave"). That test exists and is skipped when
`EMBEDDING_PROVIDER=local`, because the hashed local embeddings cannot bridge
synonyms and no amount of retrieval tuning will make them. The skip is the boundary
of the local default, stated as a test rather than only as a caveat — run the suite
with a real embedding provider and it executes.
