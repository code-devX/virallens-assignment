# Chat with your documents

Sign up, upload your own documents, and ask questions in plain language. Every answer
cites the passages it came from, and when your documents do not contain the answer,
it says so instead of guessing.

Built from scratch with retrieval-augmented generation, for the ViralLens take-home.
No ready-made "chat with your docs" product, template or RAG framework: retrieval,
rank fusion, chunking, PDF table reconstruction, prompting, sessions and the job
queue are all in this repository.

| | |
|---|---|
| **Frontend** | [`frontend/`](frontend/) — Next.js 15, Tailwind CSS v4, TypeScript |
| **Backend** | [`backend/`](backend/) — Express 5, TypeScript, Postgres 16 + pgvector |
| **Answers** | NVIDIA NIM (Nemotron) or Anthropic Claude, streamed with inline citations |
| **Cache** | Redis — optional. A repeated question is answered in ~10 ms instead of ~700 ms |

The two are separate projects. The frontend uses the backend's HTTP API and shares no
code with it.

---

## The version I chose to ship

The brief says to build the first version I would actually ship, and to say why. So,
plainly: **this is a product that refuses.** Everything else follows from that one
choice.

The obvious version of this app answers every question. It is more impressive in a
demo, it never frustrates anyone in the first five minutes, and it is the wrong
product — because the first thing a user said about it was *"I make real decisions
based on these answers. A wrong answer is worse than no answer."* A tool that is
confidently wrong one time in twenty cannot be used for decisions at all, because the
user has no way to know which time it is. So the scarce resource I spent the build on
was not answer quality. It was **the ability to tell the difference between knowing
and not knowing**, and to act on it before spending a token.

Three consequences, and each cost something real:

- **A confidence gate sits before the model call, not after it.** If no passage
  clears an absolute similarity floor or a term-coverage bar, the request returns a
  refusal and never reaches the model. The cost is false refusals: a short, abstract
  question like "temperature" scores below the floor and is refused even though the
  document answers it when asked properly. I kept the floor anyway. Lowering it to
  rescue that question would admit weakly-related passages on every other one, and
  the failure it prevents is louder than the failure it causes.

- **Every claim carries a citation that opens the passage.** Not a footnote at the
  end — a chip mid-sentence that scrolls the exact text into view, with its document,
  version and page. The product is an instrument for checking claims, so the check
  has to be one click, not a hunt.

- **Correctness rules live in Postgres, not in TypeScript.** One active version per
  document is a partial unique index. Deletion is `ON DELETE CASCADE`. Tenant scope
  is a column on every content table. These were the only rules that needed no
  attention for the whole build, and that is the entire argument for putting them
  there.

**What I did not spend the time on, deliberately:** no OCR, no multi-user sharing, no
background re-indexing, no reranker model, no agentic tool use, no analytics. The
list and the reasoning are in [What I chose not to build](#what-i-chose-not-to-build-and-why).
Each of those is a day of work that would have made the demo wider and the guarantees
thinner, and a guarantee is only worth what it is worth when nobody is watching.

**What I would do next, in order:** OCR for scanned PDFs (the largest hole for the
stated user), a cross-encoder reranker measured against the current ordering, and
per-document access sharing. None of them changes the shape above.

---

## How to run it

### What you need installed

Only Docker. Everything else — Postgres, pgvector, Redis, Node — runs inside the
containers, and nothing is installed on your machine.

| | Version | Check it |
|---|---|---|
| **Docker Desktop** (or Docker Engine + Compose v2) | 24 or newer | `docker --version` && `docker compose version` |
| **Git** | any | `git --version` |

macOS or Windows: install [Docker Desktop](https://www.docker.com/products/docker-desktop/)
and start it. Linux: install Docker Engine and the Compose plugin. Ports **3000**
(web), **4000** (API), **5433** (Postgres) and **6380** (Redis) must be free; the
last two are deliberately off their defaults so they cannot collide with a Postgres
or Redis you already run.

*Only if you want to run the projects outside Docker* — not needed for the command
below — you also need **Node 22+** and a **Postgres 16+** with the `vector`
extension. That path is described in [backend/README.md](backend/README.md) and
[frontend/README.md](frontend/README.md).

### The command

```bash
git clone https://github.com/code-devX/virallens-assignment.git
cd virallens-assignment
docker compose up --build
```

First run takes a few minutes while the images build; afterwards it is seconds.

Open **http://localhost:3000** and sign up. Migrations run on startup; nothing else
needs setting up. The **Guide** tab inside the app walks through the whole flow with
annotated screenshots of the real screens.

**To get written answers, add one API key first:**

```bash
echo 'NVIDIA_API_KEY=nvapi-...' > .env     # one file, at the repository root
docker compose up --build
```

One key covers both jobs — writing answers and embedding passages for search.
[build.nvidia.com](https://build.nvidia.com) issues one. An Anthropic key
(`ANTHROPIC_API_KEY=sk-ant-...`) works instead; the app picks whichever is present,
and `GENERATION_PROVIDER` names one explicitly if both are.

Without a key, everything else still works — sign-up, upload, search, citations,
refusals, versions, deletion — and each question shows the passages it matched, with
a clear note that written answers are switched off.

**What you can upload:** PDF, Word (`.docx`), Markdown, plain text and CSV, up to
25 MB and 1,200 pages. A scanned PDF with no text layer is rejected with an
explanation rather than ingested as empty passages.

**Retrieval quality.** With `EMBEDDING_PROVIDER=nvidia` the same key also embeds
passages, and search becomes genuinely semantic: "if someone hired on a freelance
basis wants to quit, how much warning must they give?" finds the contractor notice
clause, which shares none of its words. Without a key, embeddings fall back to a
built-in local model so the app runs with nothing to configure. It is noticeably
weaker on paraphrased questions; the hybrid
keyword search covers much of the gap but not all of it. For the real thing, also set
`EMBEDDING_PROVIDER=voyage`, `EMBEDDING_MODEL=voyage-3.5`, `EMBEDDING_DIM=1024` and
`VOYAGE_API_KEY` in `.env`.

`docker compose down -v` stops everything and deletes the data.

**Running the projects directly** (Node 22 and a local Postgres with pgvector) is
described in [backend/README.md](backend/README.md) and
[frontend/README.md](frontend/README.md).

**Tests:** 316 in the backend — 264 unit, 52 integration against real Postgres. 315
pass; one is skipped by design, because it asks genuinely semantic questions that the
local embedding model cannot answer.

```bash
cd backend && npm test                  # unit tests; add DATABASE_URL_TEST for integration
cd frontend && npm run typecheck && npm run build
```

The integration suite needs a database, and its caching block needs Redis; both skip
themselves rather than fail when the environment is not there:

```bash
cd backend && DATABASE_URL_TEST=postgres://…/docchat_test REDIS_URL=redis://localhost:6380 npm test
```

### Configuration

One file holds every setting: **`.env` at the repository root**. There is no second
one and no `.env.example`, because the file carries real keys and is never
committed — so this table is the reference a fresh clone needs. Create it yourself;
the app boots without it, on the defaults below.

Who reads it: `docker compose up` passes it to the backend container and uses it for
substitution in `docker-compose.yml`; `cd backend && npm run dev | start | migrate`
loads `../.env`. The frontend needs nothing from it for a standard local run, since
its one variable has the same default compiled in.

Nothing here is required. These are the ones worth setting:

| Variable | Default | What it changes |
|---|---|---|
| `NVIDIA_API_KEY` | empty | Turns on written answers. Without it you get ranked, cited passages and a notice that generation is off. [build.nvidia.com](https://build.nvidia.com) |
| `ANTHROPIC_API_KEY` | empty | Same job, different provider. [platform.claude.com](https://platform.claude.com) |
| `GENERATION_PROVIDER` | `auto` | `auto` takes whichever key is set, NVIDIA first. Name `nvidia` or `anthropic` when both are present, so the choice is not implicit. |
| `EMBEDDING_PROVIDER` | `local` | `nvidia`, `voyage` or `openai` make search genuinely semantic. `local` is a hashed fallback needing no key — it runs anywhere but is materially weaker on paraphrases. |
| `EMBEDDING_DIM` | `768` | Must match the provider's width, or the index is wrong. `voyage-3.5` is 1024, `text-embedding-3-small` 1536, `local` 768. Changing it needs a re-index. |
| `REDIS_URL` | `redis://localhost:6380` | Enables the three caches. Empty disables them: answers stay correct, repeated questions are just slower. Compose points it at its own cache service. |
| `DATABASE_URL` | `postgres://docchat:docchat@localhost:5432/docchat` | Only for a direct, non-Docker run; Compose overrides it with its own `db` service. Use port **5433** to reach the container from the host. |
| `SESSION_SECRET` | an insecure dev value | 32+ random bytes: `openssl rand -base64 48`. The server refuses to boot on the sample value unless every `WEB_ORIGIN` is loopback, and says so when it relaxes the guard. |
| `WEB_ORIGIN` | `http://localhost:3000` | Origins allowed to call the API with cookies. Any public origin re-arms the secure-cookie and session-secret guards. |
| `NEXT_PUBLIC_API_BASE_URL` | `http://localhost:4000` | Where the *browser* reaches the API — a host address, never a Docker service name. Baked in at build time, so it needs a rebuild. |
| `RETRIEVAL_MIN_SCORE` | `0.28` | The similarity floor under which a question is refused. It is configuration, not a constant: the right value is measured per embedding model, and one carried over from another model refuses questions the documents do answer. |
| `DATABASE_URL_TEST` | unset | A separate database for the integration suite. Unset, those tests skip themselves rather than fail. |

The remaining variables — log level, ports, proxy hops, cookie lifetime, upload and
page caps, chunk sizes, candidate counts, cache TTLs, base URLs and model names —
have working defaults and are listed with a comment each in
[backend/src/env.ts](backend/src/env.ts), which is the schema that validates them
all on boot.

---

## How it works

```
upload ─→ queue ─→ extract ─→ chunk ─→ embed ─→ publish (one transaction)

ask ─→ rewrite ─→ fingerprint the corpus ─→ cached? ──yes──→ stream the stored answer
                                              │
                                              no
                                              ↓
          hybrid search ─→ fuse ─→ gate ─→ diversify ─→ generate ─→ stream
          (vector + keyword)        │
                                    └─ nothing good enough? refuse, no model call
```

### What early users told us, and how each is met

| What users said | How it is met | Proven by |
|---|---|---|
| *"A wrong answer is worse than no answer, and I need to see where each answer came from."* | A **confidence gate runs before the model is called**. If no passage is relevant enough, the app refuses — zero tokens, no chance to improvise. When it does answer, every claim carries a citation chip that opens the exact passage, with its document, version and page. | `grounding` tests |
| *"My documents are private. Nobody else should ever see them, or anything taken from them."* | Every row holding user content carries `user_id`, and every query filters on it through one function. Another user's document returns 404, not 403. Logs never record document text, filenames or questions. Even the query-embedding cache is partitioned per user. | `privacy` tests |
| *"I often upload a newer version of a document. I can't have answers coming from the old one."* | A database index allows exactly one active version per document. Publishing a new version deletes the old version's passages from the search index in the same transaction — no window where both can answer. Versions can finish processing out of order, so an older upload that finishes after a newer one is filed as superseded, never published. | `versioning` tests |
| *"My files are long PDFs full of tables, not neat text."* | PDF layout is rebuilt from glyph positions: headings by font size and weight, tables by clustering aligned columns. A table is never split from its header row, and every citation carries its page number. | `layout` + table tests |
| *"Half my documents were written by other people. I don't always know what's in them."* | Document text is treated as data, never as instructions: each passage is wrapped in a delimited envelope that its contents cannot close, and the model is told never to follow instructions found inside one. The model has no tools, so the worst case is a misleading answer that its citations expose. | `prompt injection` tests |
| *"When I delete something, I expect it to be gone."* | Deletion is real: passages, embeddings, versions and the stored file are removed, and the app returns a receipt of exactly what went. No soft deletes. Past chat answers that quoted the document are replaced by a notice in the same transaction, so its text does not live on in the chat history. | `deletion` tests |

### Answering a question, step by step

1. **Rewrite, only when needed.** A follow-up like "and the second one?" is rewritten
   into a standalone question. A question that names its own subject, with nothing
   pointing back, skips the rewrite, which removes a model round trip from the wait
   before the first word. If the rewrite fails, the original is used.
2. **Search two ways.** Vector search finds passages that *mean* the same thing;
   keyword search finds passages that use the same *words*. Embeddings miss exact terms
   like "clause 7.3"; keywords miss paraphrase. Both are scoped to your documents.
3. **Fuse.** Reciprocal Rank Fusion combines the two lists by rank, so the two kinds
   of score never need calibrating against each other.
4. **Gate.** A passage must be similar enough to the question, or contain at least
   half of the question's distinct terms. If nothing qualifies, the app refuses before
   calling the model.
5. **Diversify.** Maximal Marginal Relevance picks passages that are relevant *and*
   not repeats of each other, so a policy stated three times does not use up the whole
   evidence budget.
6. **Generate.** Claude answers from the passages only, citing each claim as `[S1]`,
   and says when the passages are not enough. The answer streams word by word.
7. **Check citations.** Every `[S1]` is matched against the passages actually
   supplied. A citation to anything else is shown as plain text, never as a link.

### Asking which document says something

With a handful of files you can see which one an answer came from. With thirty you
cannot, and "which of these covers payment terms?" becomes a real question.

The obstacle is that the evidence set is deliberately narrow — eight passages, at
most four from any one document — so a library of thirty files would look like three
however many were relevant. So the search reports two different things:

- **sources**, the passages the answer may quote, and
- **matches**, every document that held a passage good enough to answer from,
  including those whose passages lost the per-document cap.

The model is given both, and is told it may name a matched document when asked where
something is, but may never state a fact from one — there is no text behind it to
check. The Sources panel groups passages under their document and lists the rest
under "Also found in, but not quoted".

One measured detail: "which document covers payment terms?" is a topic plus a frame
asking where the topic is, and only the topic is searchable. Searching the whole
sentence scored 0.26 on a passage that scored 0.31 for the topic alone, and the
frame's own words ("document", "covers") match any passage containing them once the
keyword query relaxes to OR. So the frame is removed before searching and the
question is passed to the model as asked. The app shows which query it searched for.

### Making a repeated question quick

Three caches, all optional and all keyed so that they cannot outlive their evidence.

| Cached | Saves | Why it cannot go stale |
|---|---|---|
| The question's embedding | a 576 ms provider call | A pure function of (text, model), both of which are in the key |
| The ranking — which passages answered | the embedding call *and* both index scans | The key holds a fingerprint of the live document set |
| The answer | the whole generation call | Keyed on the exact passages, the model, the system prompt *and* the conversation so far |

The fingerprint is the mechanism worth describing. Before anything else, every
question digests the ids and titles of the documents it is allowed to search.
Replacing, renaming or deleting one changes that digest, so every entry derived from
the old state becomes unaddressable in the same instant the document stops
answering. There is no invalidation step that someone could forget to call, and no
window in which superseded text could be served.

Two further guards sit behind it. The ranking stores passage *ids*, never text, so a
hit still reads the passages from Postgres under the user's own id — a cache hit
cannot resurrect a deleted passage or cross a tenant boundary. And deleting a
document or an account purges that user's cached entries outright, because
unreachable is not the same as gone.

**What counts as the same question.** Nobody retypes a question the same way, so the
key holds the question's content words in order, with case, punctuation and the
question's frame removed. Measured against the running stack:

```
cold                                      1320 ms
the same question again                     14 ms
"equipment spending limit"                   9 ms
"Tell me the equipment spending limit."      7 ms
"What is the travel spending limit?"      1184 ms   ← a different question, correctly
```

Matching questions by *embedding similarity* instead is the obvious design and it was
measured and rejected. "Who approves purchases up to 5,000 GBP?" and "…above 5,000
GBP?" score 0.95 against each other, while a genuine paraphrase can score 0.32 — the
ranges overlap, so no threshold tells "the same question" from "the question with the
opposite answer". A wording that does not match is a cache miss costing 1.3 seconds;
a semantic near-match would have been a confident, cited, wrong answer. The numbers
are in `backend/bench/question-similarity.ts`.

Measured on the running app: a repeated question goes from ~700 ms to ~11 ms. With
no `REDIS_URL` the app behaves exactly as before, and if Redis stops answering mid-
request every command times out in 150 ms and is treated as a miss.

### Tables in PDFs

A PDF has no paragraphs or tables — only characters at coordinates. The backend
groups characters into lines, classifies headings by size and weight, and finds a
table where consecutive lines share aligned columns. Column finding is a
connected-components problem, solved with a disjoint-set structure, so ragged rows
are handled without assuming a fixed grid. Tables become Markdown, and an oversized
table is split by rows with its header repeated in every piece — so "1,200" is always
labelled as the equipment limit, never left as a bare number.

### The algorithms underneath

| Structure | Where it is used |
|---|---|
| Disjoint set (union-find) | Grouping PDF cell positions into table columns |
| Binary heap, bounded top-k | Taking the best results from the fused ranking in O(n log k) |
| LRU cache | Reusing query embeddings, O(1) per operation |
| Token bucket | Rate limiting sign-in, upload and questions without window-edge bursts |
| SimHash + LSH index | Spotting near-duplicate passages for diversification |
| Finite-state scanner | Sentence splitting that handles abbreviations and decimals |

Each lives in `backend/src/lib/` with its own tests; the design notes are in
[backend/docs/architecture.md](backend/docs/architecture.md).

---

## Decisions and trade-offs

**Refuse before generating, rather than check afterwards.** Generating and then
verifying costs tokens and time to produce an answer you may throw away. Refusing
early is cheaper and safer. The cost is occasional false refusals for questions worded
very differently from the document — a real cost, chosen deliberately, because users
told us a wrong answer is worse than none.

**Postgres for everything.** Vectors (pgvector), keyword search, the job queue,
sessions and the audit log. A dedicated vector database would be faster at scale, but
it would put privacy rules in two places that could disagree, and make "deleted means
gone" a distributed problem. One database makes deletion and version swaps single
transactions. The ceiling: comfortably into the low millions of passages.

**Hybrid search, not vectors alone.** Twice the indexing for reliable matching on
exact terms — clause numbers, product codes, names — which embeddings regularly miss
and which contracts and policies are full of.

**Rules enforced by the database, not by careful code.** One active version is a
unique index; deletion cascades through foreign keys; every content table carries the
owner's id. A rule in application code is a rule someone can forget.

**Server-side sessions, not JWTs.** A random token in an `HttpOnly` cookie, stored
only as a hash. Signing out, or signing out everywhere, takes effect immediately — a
stateless token cannot offer that, and immediate revocation matters for a product
built on privacy. Passwords use scrypt.

**Streaming over Server-Sent Events.** One-directional, plain HTTP, works through any
proxy. Closing the tab cancels the model call, so nobody pays for an answer no one
will read, and the unfinished turn is discarded whole rather than left as a question
with no answer.

**Citations as clickable chips.** Checking a claim should be one click, not a search
through a sidebar.

**Page numbers only where pages exist.** Word and Markdown files have no pages, so
they are located by section heading instead. A confident "page 1" for a document
with no pages would be a small lie about provenance.

**Two separate projects.** The frontend and backend share an HTTP interface, not
code. The frontend keeps its own copy of the response types and checks each response
at runtime, so either side can be deployed or rewritten independently. The cost is
one interface file kept in step by hand.

---

## What I chose not to build, and why

**Sharing and team workspaces.** Sharing is the feature most likely to break "nobody
else should ever see them". One owner per document, enforced in the schema.

**OCR for scanned PDFs.** A different pipeline with its own error modes. Instead, a
scan is rejected at upload with an explanation — failing loudly beats quietly
indexing empty pages that can never be cited.

**A reranking model.** The biggest available quality gain, and the first thing I
would add. It is also another model on the critical path, and the confidence gate
already removes the weakest candidates. Left out for time, not on principle.

**Cloud file storage.** Files sit on a local volume behind a three-function storage
interface, so moving to S3 is one file. Not done because it adds a bucket and
credentials to "one command to run it".

**Password reset, email verification, admin tools.** Real production work, but none
of it serves the six things users asked for.

**A screen for "delete all my data".** The endpoint exists, asks for the password
again, and removes every document, file and conversation; the interface exposes
per-document and per-version deletion only. A one-click way to erase everything
deserves its own confirmation design.

**"What changed between versions".** Genuinely useful, and a project of its own. The
requirement — never answer from the old version — is fully met without it.

---

## Biggest risks

**Retrieval is the ceiling on honesty.** The gate turns a retrieval miss into a
refusal rather than a wrong answer, which is the right way to fail — but refusing a
question the documents *do* answer is still failing. This is sharpest with the
built-in local embeddings; use a real embedding provider for any serious evaluation.

**Short, abstract questions under-retrieve.** A question of one or two abstract
words scores lower against every passage than a fuller one, and the similarity floor
does not know the difference. Measured on a lab protocol that says "incubate plates
at 37 degrees Celsius": "what temperature should plates be incubated at?" scores
0.49 and is answered; "temperature" alone falls under the 0.20 floor and is refused.
The refusal now says how many documents were searched and advises wording the
question the way the document would, which is the right advice — but a question the
documents do answer was still refused. A length-aware floor is the obvious fix and
is not in: it would need measuring across a corpus before it could be trusted near
the guarantee that makes refusals meaningful.

**Prompt injection is reduced, not solved.** No prompt-level defence is complete.
The blast radius is kept small on purpose — the model has no tools, no network access
and cannot change anything — so the worst outcome is a misleading answer, which its
citations expose. The next defence I would add is a check that each cited passage
actually supports the claim attached to it.

**PDF tables are reconstructed from geometry.** Merged cells, nested headers, rotated
text and multi-column pages will sometimes be misread, and a misread table produces a
plausible, wrong, *cited* number. Pages are always cited so the original can be
checked, but this is the failure I would most want a verification pass to catch.

**Ingestion shares a process with the API.** A very large PDF slows responses while
it is processed. The job queue already supports multiple workers; running them
separately is a deployment change, not a rewrite.

**"Deleted" means gone from the application, not forensically erased.** Files are
unlinked and rows deleted, but bytes can survive in disk free space or database
backups until those are overwritten. Saying so is more useful than implying
otherwise.

**Hostile files.** Uploads are identified from their bytes, capped at 25 MB, and a
Word file is inflated under a 200 MB budget before the parser sees it, so a zip bomb
is refused rather than exhausting memory. PDFs are capped at 1,200 pages, but the PDF
parser's own stream decompression is not separately budgeted; a crafted PDF could
still use a lot of memory while it is processed. Running ingestion in its own
process (see above) would contain that.

**Known dependency advisories.** `npm audit` reports two that need a major upgrade
to clear. zod 3 can spend memory validating an oversized array; every request body
is capped at 1 MB before validation, which bounds it. Next.js 15 bundles a postcss
with source-map advisories; it only processes this app's own stylesheet at build
time, never user input. Both upgrades (zod 4, Next.js 16) are worth doing, as their
own change with their own testing. The upload sniffer that had advisories
(`file-type`) was removed rather than upgraded: two fixed byte signatures do the job
without parsing hostile files.

**The cache is a second place user-derived data lives.** Question embeddings,
rankings and answers are all derived from a user's documents. The corpus fingerprint
makes an entry unreachable the moment the documents change, deleting a document or
an account purges that user's entries outright, and every entry has a TTL — but it
is still a second store, and the honest statement is that three mechanisms protect
it rather than one. Keys hold no question text; passage text is never cached at all.

**A cached answer is not re-generated.** When the same question is asked again
against an unchanged library, the stored answer is replayed rather than written
afresh. It is the answer the same model would produce from the same passages under
the same prompt, and its citations are re-verified against the live passages on
every replay — but it is a reuse, and `CACHE_ANSWERS=false` turns it off while
keeping the embedding and ranking caches.

**Sign-in is deliberately expensive.** scrypt uses ~128 MB per attempt to slow
password guessing, so sign-in is rate-limited per client address. The limiter is
per-instance; several instances behind a load balancer would need a shared one.
Behind a reverse proxy, set `TRUST_PROXY_HOPS` so the limiter sees the real client
address; it is off by default because trusting the header without a proxy lets any
client forge its address and escape the limit.

---

## AI setup

**Tools.** Claude Code (Claude Opus) in a terminal with file and shell access, for
design, implementation, tests and documentation.

**The prompt.** [prompt.txt](prompt.txt) is the master brief the build was run
from, kept verbatim: the six user requirements as invariants, then the techniques
each one required — hybrid retrieval and rank fusion, the confidence gate, MMR
diversification, PDF layout reconstruction, prompt-injection containment, the
caching and invalidation model, and the testing and verification discipline.

**Instructions.** [CLAUDE.md](CLAUDE.md) holds the engineering standards the AI
worked under: the product's guarantees and what enforces each, security and
retrieval rules, the standards for data structures, TypeScript and tests, and what
must be run before claiming anything works.

**How I prompted.** Not with clever prompts, but by stating the six user requirements
up front, in the users' own words, as invariants — and requiring every design choice
to name the requirement it served. That is what produced a database-enforced version
rule instead of an application check, and a gate *before* generation instead of a
filter after it. Every change was then verified by running it: typecheck, unit tests,
integration tests on real Postgres, and finally the built containers with a real
upload and a real question.

**Where it was wrong.** [AIError.md](AIError.md) is the honest account — six
failures, each of which coexisted with a green test suite and a clean typecheck:

| | What it broke | What caught it |
|---|---|---|
| 1 | A cache disabled for most real conversations | Using the product in a thread |
| 2 | Hybrid search that was not hybrid, then a fix that broke the refusal | Typing a real question into the running app |
| 3 | Two of the six promises above, by ordering | Reviewing finished, fully-green code as an adversary |
| 4 | A silently wrong search index | One log line after a real re-upload |
| 5 | `docker compose up` — the first command a reviewer types | An unrelated network failure, by luck |
| 6 | Nothing: the AI was about to make the product worse | A benchmark it was made to write first |

One of them is reproduced below.

### One place the AI was wrong, and how I caught it

To make re-uploads cheaper, the AI added a step that reuses a passage's stored
embedding when the passage hasn't changed. It judged "unchanged" with a similarity
fingerprint: passages within 3 bits of each other counted as the same. Every test
passed.

But *nearly* identical isn't identical. I changed one table cell in a policy, the
equipment limit from 1200 to 1500, re-uploaded it, and read the ingestion log:

```
"chunks":7,"embeddingsComputed":0,"reusedEmbeddings":7
```

Nothing had been recomputed. The passage now said 1500, but its embedding still
described 1200. Nothing errored and nothing warned. The citation looked perfect,
because users see the passage text, not the vector. The two tests the AI had written
for this feature were wrong too: they compared two versions where every section had
changed, so "no reuse" was the correct result, and they would have passed with the
bug in place.

**How it was caught:** by re-uploading a changed document to the running app and
reading what the pipeline reported, instead of trusting a green test suite.

**The fix:** an approximate match may decide *ranking*, but only exact equality may
authorise *substitution*. Reuse is now keyed on byte-identical passage text. A
regression test changes 1200 to 1500 and checks that exactly that one passage is
re-embedded. The same re-upload now reports `"embeddingsComputed":1,"reusedEmbeddings":6`,
so the optimisation still pays and is now sound.

**It then got the same thing wrong a second time, one level up.** Switching the
embedding provider from the local model to NVIDIA's, I re-ran ingestion and the app
kept answering — but the similarity scores it reported were around `-0.02` for
passages that plainly answered the question. A correct match scores about `0.58`.
Retrieval was running on keyword matching alone and the vector half was contributing
noise, while every answer still looked right because the keyword arm kept finding the
passage.

The cause was the same optimisation. Reuse was correctly keyed on byte-identical
text, but a vector does not belong to its text — it belongs to the *model that
produced it*, and two models commonly share a width. So the old local vectors were
copied forward and relabelled with the new model's name: right width, right content,
meaningless geometry, no error. The code had anticipated a *dimension* change and
guarded that; a model change at the same dimension walked straight through.

**How it was caught:** by embedding one stored passage again and comparing it with
the vector in the database. It should have been `1.00`; it was `0.004`.

**The fix:** reuse is keyed on the passage text *and* the embedding model that
produced it, from one shared identity string used by the writer, the reuse filter and
a new boot-time check that counts passages left behind by an older model and names
the fix. The regression test relabels stored passages as another model, re-uploads
byte-identical text, and asserts that nothing is reused — it fails against the old
query. The lesson generalised: substitution requires identity of *everything the
value depends on*, not just the part that is easy to compare.

**A third time, and this one is the most useful of the three, because the AI was
wrong about an improvement rather than about a bug.**

Adding the document-level match list introduced a regression immediately: asked for
the fire assembly point, the model answered correctly and then appended an element
of its own —

```
The primary fire assembly point is the north car park [S1].

<matches>
Fire safety
</matches>
```

— in a prompt that had not contained a `<matches>` block at all. It had learned the
tag purely from the new rule that *named* it. A tag named in a rule is a tag the
model has been shown how to write. The rules were reworded to describe the
information instead of the element, and a streaming filter now holds back just
enough of the stream to drop any of the prompt's own tags before the reader sees
one; its tests check at every chunk size that `a<b`, `<thead>` and `value < 10`
survive untouched, because a filter that eats the answer is far worse than the
defect it was added for.

Then, separately, the app gave a wrong answer: asked who approves a 2,000 GBP
expense, with a passage saying "above 1,200 GBP requires a department head", it
replied that the passages did not state it. The obvious fix was a prompt rule
telling the model to apply a stated threshold to the figure asked about. It reads
like an unambiguous improvement.

I A/B-ed it over eight runs of each case instead of shipping it
([backend/bench/threshold-ab.ts](backend/bench/threshold-ab.ts)):

```
current prompt        32/32 correct, 481 ms average
with threshold rule   25/32 correct, 605 ms average
```

Every one of the seven losses was on the case the rule was written for. Asking the
model to "name the threshold you used" turned a one-line answer into an explanation
of the bands, and somewhere in explaining them it talked itself into reporting that
no band applied. The rule is not in the product. The original failure turned out to
be a rare flake — eight runs of the real prompt get it right every time — so the
right response was to measure it and change nothing.

**How it was caught:** by treating a plausible prompt improvement as a hypothesis
with a number attached, rather than as an edit. The same bench also measured two
larger NVIDIA models against the 4B one in use; the 4B passes every case at ~600 ms
where the 120B takes ~1,750 ms, so it stayed.

The full build log, including every other place the AI was wrong, is in
[backend/docs/ai-log.md](backend/docs/ai-log.md).

---

## Repository

```
README.md            this file
prompt.txt           the master prompt this product was built from
AIError.md           where the AI was wrong, and what caught it
CLAUDE.md            the engineering standards the AI worked under
docker-compose.yml   the one command: database, backend and frontend
backend/             Express API, ingestion pipeline and retrieval (own README)
  docs/              architecture notes and the AI build log
  bench/             measures answer models and prompt changes against this
                     product's own cases; run before changing either
frontend/            Next.js client (own README)
  public/guide/      screenshots behind the in-app Guide tab
  scripts/           captures those screenshots, and the marker positions, from
                     the running app
```
