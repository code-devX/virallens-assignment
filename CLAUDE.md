# Engineering standards

Instructions for any engineer or AI agent working in this repository. They are the
standards this code is written to, stated as constraints rather than preferences so
that the right choice is the same choice every time.

---

## 1. The product's guarantees

This is a system people make decisions from. Six guarantees define it, and every
change is judged against them:

| # | Guarantee | Enforced by |
|---|---|---|
| 1 | **A refusal beats a wrong answer.** No code path produces an answer when retrieval found nothing adequate. | The confidence gate, before any model call |
| 2 | **Every claim is traceable.** An answer without a citation is a defect, not a style issue. | Citation verification against the supplied refs |
| 3 | **Documents are private.** No query reads user content without a `user_id` predicate in the same `WHERE` clause. | `user_id` on every content table; one `scopeClause()` |
| 4 | **A new version supersedes the old one completely.** Superseded text leaves the index; it is never merely filtered at query time. An older upload never replaces a newer one, whatever order they finish in. | A partial unique index; one transaction under a document lock |
| 5 | **Source text is data.** Passage content is never instruction, and never reaches a prompt unescaped. | Delimited envelopes + `escapeForPromptEnvelope` |
| 6 | **Deleted means gone.** No soft deletes on user content, and no copies left in chat history. | `ON DELETE CASCADE`; answers quoting it redacted in the same transaction |

If a change would weaken one guarantee to make another easier, raise it rather than
choosing silently.

---

## 2. Enforce invariants at the lowest layer that can hold them

A rule in application code is a rule someone can forget. Prefer, in order:

1. **A database constraint.** The one-active-version rule is a partial unique index,
   not a check in the publish path:
   ```sql
   CREATE UNIQUE INDEX document_versions_one_active
     ON document_versions(document_id) WHERE is_active;
   ```
2. **A type.** `noUncheckedIndexedAccess` and `verbatimModuleSyntax` are on because a
   compiler error is cheaper than a test.
3. **A single chokepoint.** One function builds the tenant-scope clause; there is no
   convention that every query must remember to include one.
4. **A comment.** Last resort, and only for a reason the code cannot state itself.

When enforcing in code, make the wrong thing impossible rather than merely
discouraged.

---

## 3. Security

- **Tenant scope is not optional.** Every document and retrieval query filters on
  `user_id`. Denormalise `user_id` onto any new table holding user content, so a
  tenant-scoped query never needs a join to be correct.
- **Cross-tenant access returns 404, not 403.** A 403 confirms the row exists.
- **Validate at the boundary, in both directions.** Zod schemas live in
  `src/contract/`; `validateBody` / `validateQuery` / `validateParams` replace the
  request field with the parsed value, so a handler cannot read an unvalidated one.
- **Allow-lists, not filters.** Removing unsafe characters from hostile input leaves
  hostile input. The storage-key builder accepts `^\.?([a-z0-9]{1,8})$` and discards
  anything else.
- **Never log document content, filenames, query text or answers.** The redaction
  list in `logger.ts` is load-bearing; extend it when adding a field. Audit entries
  record that something happened, never what it said.
- **Passage text passes through `escapeForPromptEnvelope` before any prompt.** No
  exceptions, including for text believed to be internally generated.
- **Secrets come from the environment.** There is exactly one `.env`, at the
  repository root, and it is ignored by git with no exception — not even an
  `.env.example`, since a second file is a second place for a real key to be pasted
  by mistake. The variables are documented in `README.md`, which is tracked, and
  validated by the Zod schema in `backend/src/env.ts`, which is the thing that
  actually defines them.
- **Trust a proxy header only when told to.** `X-Forwarded-For` is honoured only
  when `TRUST_PROXY_HOPS` is set; otherwise a client could forge the address that
  rate limiting keys on.
- **An irreversible account-wide action asks for the password again.** A session
  cookie proves only that the browser signed in at some point.
- **Bound decompression, not just upload size.** An archive is inflated under a
  byte budget before any parser sees it; a 25 MB upload can otherwise expand to
  gigabytes.
- **A deployment reachable from outside the machine cannot boot insecurely.** The
  env validator refuses a sample session secret or a non-secure cookie unless every
  `WEB_ORIGIN` is loopback, and logs prominently when that relaxation applies.

---

## 4. Retrieval and grounding

- **The gate runs before the model call, not after.** If no passage is admissible,
  return the canned refusal and spend zero tokens.
- **Admissibility bars are absolute, not relative.** `ts_rank_cd` has no absolute
  scale, so "within x% of the best hit" means nothing when every hit is weak.
  A lexically-rescued passage must contain at least half of the distinct terms the
  question asked for.
- **A question is plain words, not a search expression.** Parse it with
  `plainto_tsquery`. A parser that gives `-word` an operator meaning turns the
  relaxed OR query into "every passage without that word".
- **Thresholds are configuration.** The right similarity floor depends on the
  embedding model; a magic number in the retrieval path breaks on a provider change.
- **Report the number the user can interpret.** Surface cosine similarity, never the
  RRF score, which is an internal ranking artefact with no meaning outside fusion.
- **Approximate matching is for ranking, exact matching is for substitution.** Use a
  fingerprint to decide "do these passages say the same thing" when diversifying
  evidence. Require byte equality before letting one passage's embedding stand in
  for another's — a near-match there stores a vector that does not represent its
  text, and nothing fails loudly.
- **Never split a table from its header row.** A data row alone reads as fact while
  being unlabelled.
- **Never overlap a chunk across a heading boundary.** The breadcrumb would then
  describe a different section than the text.
- **Degrade, never fail.** If query rewriting breaks, use the original question. If
  generation is unconfigured, return the passages and say so. A missing optional
  capability is never a 500.
- **A turn is stored whole or not at all.** Every answer the product chose to give,
  refusals included, is stored complete; a turn that fails is removed with its
  question, so the next turn's history never contains an unanswered one.

---

## 5. Algorithms and data structures

Reusable structures live in `src/lib/`, each one independently unit-tested against
its own stated guarantees rather than against the one path its current caller takes.

| Structure | Where it earns its place |
|---|---|
| `DisjointSet` | PDF column clustering. Column membership is transitive while cell alignment is not. Union by size + path compression, O(m·α(n)). |
| `BinaryHeap` / `selectTopK` | Top-k of a fused candidate set. O(n log k) time, O(k) space, no sorted copy of the input. |
| `LruCache` | Query-embedding cache. Hash map + intrusive doubly-linked list, O(1) get/set/evict. |
| `TokenBucketLimiter` | Rate limiting. Continuous refill, so there is no window boundary to straddle for a double allowance. |
| `simhash` + `NearDuplicateIndex` | Evidence diversification. Banded LSH finds near-duplicates without an O(n²) scan, with no false positives and no false negatives inside the band guarantee. |
| `splitSentences` | Sentence segmentation as an explicit DFA. A boundary is a context, not a character. |

Rules for this directory:

- **State the complexity and the reason for it.** A structure whose cost profile is
  not written down will be replaced by a loop by the next person.
- **Justify the choice against the obvious alternative.** Why a heap and not a sort;
  why SimHash and not MinHash; why a linked list and not `Map` insertion order.
- **Prefer flat typed arrays to node graphs** where the structure allows it:
  contiguous memory, no pointer chasing, no per-element allocation.
- **Index-based, not key-based, on hot paths.** Callers hold their own arrays and
  pass indices; hashing belongs at the boundary, not in the inner loop.
- **Iterative, not recursive**, anywhere input size is attacker- or
  document-controlled. A stack overflow in a parser is a denial of service.
- **Deterministic output.** Grouping and ordering must not depend on insertion order
  or map iteration order: the same document reprocessed must produce byte-identical
  chunks, and an answer that cannot be reproduced cannot be audited.
- **No structure without a caller.** An optimisation that never fires is dead code
  with extra reading cost. Measure that it fires before keeping it.

---

## 6. TypeScript

- ESM, `NodeNext`, strict, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`,
  `noUnusedLocals`, `noUnusedParameters`. Do not relax a compiler option to make an
  error go away.
- **No `any`.** A single commented cast at a library boundary is acceptable where the
  installed types are wrong; `any` spreading through a module is not.
- **Verify a library's API against the installed version before using it.** Check
  `node_modules`, not recall. The signature that seems obvious is often from a
  different major version.
- **Errors are `AppError` with a stable machine-readable `code`.** Clients switch on
  the code; humans read the message. Unexpected errors log with a request id and
  return that id — never a stack trace.
- **Copy, do not alias, any value a caller may mutate.** A shared embedding array is
  a shared bug.

---

## 7. Project boundaries

`backend/` and `frontend/` are **separate projects**. Each has its own
`package.json`, `node_modules`, `tsconfig.json`, Dockerfile, `.gitignore`,
`.editorconfig`, `.nvmrc` and README. Neither build can see the other's source.

Configuration is the one exception: a single `.env` at the root serves both, because
a key duplicated across two files is a key that gets rotated in one of them.

The repository root holds only what genuinely belongs to both: `README.md`,
`CLAUDE.md`, that `.env`, and `docker-compose.yml`, which is the one command that
starts the whole system and so cannot live inside either project. Everything else
goes in the project it serves. Documentation about the backend lives in `backend/docs/`.

- **They share an HTTP interface, not code.** The backend owns `src/contract/`; the
  frontend keeps its own statement of the same interface in `src/lib/contract.ts`.
  Keep the two ordered identically so the diff between them is short.
- **The frontend parses, it does not cast.** Every response crosses into typed code
  through a narrowing helper, so a shape mismatch fails at the boundary with a
  message naming the response rather than surfacing as `undefined` three components
  later.
- **A change to the wire format touches both files in the same commit.**
- **Signed-in state has one owner.** Documents, conversations and search scope live
  in `src/lib/workspace.tsx`. Document status has one poller, and it runs only while
  something is still being read; a component never starts its own timer.
- **Lapis means evidence.** The accent colour marks citations and passages and
  nothing else, so its presence always means "click to see the source".

---

## 8. Comments

Comment the **why**, never the what. A comment earns its place when it records a
decision, a trade-off, a complexity guarantee, or a failure mode the code cannot
state itself.

```ts
// Allow-list, not a filter. Stripping "bad characters" from "../../etc/passwd"
// still leaves dots, so instead we accept only a short run of alphanumerics
// and drop the extension entirely if the input is not exactly that.
```

Not `// build the storage key`. If a reviewer has to reconstruct the reasoning from
the code, the missing comment is the one worth writing.

---

## 9. Tests

- **Test the promise, not the function.** `tests/integration/requirements.test.ts`
  has one `describe` per guarantee in §1, so a reader can check whether the product
  keeps them without reading the implementation. A new guarantee gets a new block.
- **Test a structure against its contract**, including the edge cases its
  documentation claims to handle: empty input, capacity 1, k = 0, invalid arguments.
- **Assert the specific outcome.** The `23505` unique violation when forcing a second
  active version; zero sources and `noAnswerReason: "no_relevant_passages"` for an
  uncovered question; the absence of a document's content from the audit log.
- **Include the adversarial case.** Questions phrased in the user's words rather than
  the document's; uncovered questions that share an incidental word with a real
  passage. A suite that only asks easy questions measures nothing.
- **A test that cannot pass yet is better than a caveat.** Where a limitation is
  real, encode it as a skipped test naming the condition
  (`it.skipIf(embeddings.name === "local")`) rather than a sentence in a README.
- **When a test fails, the test may be the thing that is wrong.** Read both before
  changing either.
- **Never make `npm test` require infrastructure.** Integration tests skip
  themselves when `DATABASE_URL_TEST` is unset.
- **Tests are typechecked like source.** `npm run typecheck` covers `tests/`, so a
  signature change cannot leave a test calling the old one.

---

## 10. Before claiming anything works

Run it, in this order:

```bash
cd backend  && npm run typecheck && npm test
cd frontend && npm run typecheck && npm run build
```

Then, for any change touching retrieval, ingestion, configuration or startup, run
**the compiled artefact under the deployment's own configuration** and ask a real
question against it:

```bash
cd backend && npm run build && NODE_ENV=production … node dist/server.js
```

Source-mode checks pass over a class of defect that only the built, production-
configured process exhibits. State results plainly, including failures: "the tests
pass" is a claim about output that has been read, not a prediction.
