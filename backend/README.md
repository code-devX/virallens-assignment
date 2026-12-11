# Backend

The API for *Chat with your documents*: accounts and sessions, document upload and
versioning, the ingestion pipeline, hybrid retrieval, and grounded answer generation
streamed over Server-Sent Events.

Express 5, TypeScript 5.7 (strict, ESM), Postgres 16 with pgvector. A standalone
project: the frontend reaches it over HTTP only.

## Run it

Needs Node 22 and a Postgres 16+ database with the `vector` extension.

```bash
createdb docchat && psql docchat -c 'CREATE EXTENSION vector'

npm install
npm run migrate
npm run dev               # http://localhost:4000
```

Configuration is the single `.env` at the **repository root**, not in this directory;
these scripts load `../.env`. There is no `.env.example` — the file holds real keys
and is never committed, so every variable is documented in the root
[README.md](../README.md#configuration) instead, and validated by the schema in
[src/env.ts](src/env.ts). Only `DATABASE_URL` and a `SESSION_SECRET` of 32+
characters are required. Without `ANTHROPIC_API_KEY` the API
still retrieves and cites passages, and says that answer generation is not
configured instead of inventing an answer.

`REDIS_URL` is optional in the same way. Set it and repeated questions are answered
from cache; leave it empty and every ask is computed from scratch, which is slower and
otherwise identical. Nothing in the product requires it to be reachable: if Redis is
down, every cache read times out at `REDIS_COMMAND_TIMEOUT_MS` (150 ms) and the
request carries on to Postgres. `GET /api/health` reports which backend is in use.

## Test it

```bash
npm run typecheck
npm run test:unit                                        # 264 tests, no database
DATABASE_URL_TEST=postgres://…/docchat_test npm test     # + 52 integration tests
```

The integration suite runs against real Postgres with pgvector and skips itself when
`DATABASE_URL_TEST` is unset. It is organised by the promises the product makes —
privacy, versioning, deletion, grounding, caching — rather than by module, in
[tests/integration/requirements.test.ts](tests/integration/requirements.test.ts).

Of the 52, 51 run and one skips itself: the synonym-only retrieval test, which the
hashed local embeddings cannot pass and which executes against a real provider. Add
`REDIS_URL` to that command to include the cache-invalidation tests — they assert that
replacing, renaming or deleting a document makes its cached answers unreachable, and
they skip rather than pass when no Redis is configured.

`bench/` holds three measurement scripts that are not tests, because they call a live
model and cost money to run:

| Script | Question it answers | What it decided |
|---|---|---|
| `answer-models.ts` | does this model cite, refuse, and resist an instruction planted in a passage? | the default answer model |
| `threshold-ab.ts` | does this prompt rule help? | no — 25/32 against 32/32, so it was not shipped |
| `question-similarity.ts` | can cosine distance tell "same question" from "opposite question"? | no — the ranges overlap, so cache matching is lexical |

Each prints its numbers and records the verdict in its own header. The two that
changed a decision are written up in [docs/ai-log.md](docs/ai-log.md) and
[docs/architecture.md](docs/architecture.md).

## Layout

```
migrations/              forward-only SQL, checksummed, applied under an advisory lock
src/contract/            Zod schemas: the HTTP interface, validated in both directions
src/http/                routes and middleware (auth, CSRF, rate limits, validation)
src/modules/
  auth/                  sessions, scrypt, audit log
  documents/             upload, versions, deletion receipts, storage
  ingestion/             extract → chunk → embed → publish, and the job queue
  retrieval/             hybrid search, rank fusion, the confidence gate, MMR
  chat/                  prompts, SSE streaming, citation handling
src/ai/                  Anthropic client and embedding providers
src/cache/               optional Redis: client, key derivation, vector codec
src/lib/                 data structures: disjoint set, heap, LRU cache, token bucket,
                         SimHash + LSH index, sentence-boundary DFA
tests/unit/              logic with no I/O, and each data structure's guarantees
tests/integration/       the product's promises, against a real database
bench/                   model and prompt measurements; they call a live API
docs/architecture.md     design notes: data model, ingestion, retrieval, algorithms
docs/ai-log.md           how this was built with AI, and every place the AI was wrong
```
