# Where the AI was wrong, and what caught it

Built with Claude Opus in Claude Code. The brief asks for one place the AI was wrong.
There were more, and the pattern matters more than the list: **the AI was good at the
work and bad at knowing when it was wrong.** Every failure below coexisted with a
green test suite and a clean typecheck.

| | What it broke | What caught it |
|---|---|---|
| §1 | A cache disabled for most real conversations | Using the product in a thread |
| §2 | Hybrid search that was not hybrid — then a fix that broke the refusal | Typing a real question into the running app |
| §3 | Two of the product's six promises, by ordering | Reviewing finished, green code as an adversary |
| §4 | A silently wrong search index | One log line after a real re-upload |
| §5 | `docker compose up` — the first command a reviewer types | An unrelated network failure, by luck |
| §6 | Nothing: the AI was about to make the product worse | A benchmark it was made to write first |

Fuller log of twelve: [backend/docs/ai-log.md](backend/docs/ai-log.md).

---

## 1. A cache switched off for most of the cases it was built for

I asked a question, then asked it again in the same conversation. The second took as
long as the first — right after the AI had demonstrated, with measurements, that a
repeated question came back in 10 ms. Both were true.

```ts
env.CACHE_ANSWERS && redis.cacheEnabled && history.length === 0
```

**Only the first question in a conversation could ever be cached.** Every follow-up,
and every repeat inside a thread, regenerated.

```
SAME THREAD, identical question x3     NEW THREAD each time
  66 ms · 1123 ms · 607 ms               11 ms · 10 ms · 8 ms
```

A hundred-fold gap between two things a user would describe identically — and the
slow column is how people actually use a chat product.

**Why it is a mistake, not a judgement call.** The comment reasoned correctly that
later turns depend on the transcript, then drew the wrong conclusion. The answer
depends on the transcript, so *the transcript belongs in the key* — exactly the
technique the AI had invented thirty lines earlier for documents (the corpus
fingerprint). It explained why that beats remembering to invalidate, then reached for
an off-switch instead of applying its own idea again.

**Why no test caught it.** The cache suite asserted hits, always on fresh
conversations because that is the simplest fixture. The conversation suite asserted
that follow-ups resolve pronouns. Both green. The defect was in the seam: the cache
was correct, conversations were correct, and conversations turned the cache off. It
would not show in a demo either — a demo asks one question per thread.

**Fixed** by digesting the trimmed, citation-stripped transcript into the key, each
turn as its own NUL-terminated part, and handing that same array to the model so the
key cannot describe a transcript other than the one used.

```
SAME THREAD, identical question x3:  30 ms · 7 ms · 6 ms
```

Context sensitivity is now protected properly rather than by disabling the feature:
the same follow-up text in two threads still gets two different, correct answers.
Five unit tests pin it.

**The lesson.** When an AI hits a dependency it cannot express, it narrows the
feature rather than widening the model — and writes a confident comment explaining
why that was correct. The comment is the tell.

---

## 2. Hybrid search that was not hybrid, and a fix that broke the refusal

**Part one.** The lexical half used `websearch_to_tsquery`, which **ANDs** its terms.
So *"What is the equipment spending limit and who approves it?"* became
`equipment & spending & limit & approves` and matched **nothing** — against a handbook
containing the row `Equipment | 1200 | Department head`. The vector half scored that
chunk 0.08, far below the floor.

Both halves missed, the gate fired, and **the product gave a confident refusal to a
question its own documents answered.** In practice half the retrieval architecture
was decorative.

The grounding tests asked questions phrased close to the document's wording — the
phrasings vector search already handles. Tests and code came from the same model on
the same afternoon, so they inherited the same blind spot. A suite like that does not
merely miss the bug; it certifies it. What caught it was typing a real question:

```
== covered: equipment limit ==
  sources: 0
```

**Part two: the fix broke the thing it protected.** Relaxing to OR needs a guard, and
the guard chosen was relative — top 3, and within 35% of the best lexical hit.
`ts_rank_cd` has no absolute scale: it can say which passage matches better, never
whether either matches at all. **When every candidate is bad, 35% of bad is still
admitted.**

```
== What is the policy on remote work in Portugal?
  sources: 1   score=0.1351
    "Employees may claim work-related costs. Approval depends on the category."
```

One word — "work", from "work-related" — produced a citation about Portugal from a
paragraph about expenses. The recall fix had quietly disabled the guarantee the
product is sold on. Reading the code would not have found it; a relative bar looks
principled on the page.

**Fixed** with an absolute bar: a rescued passage must contain at least half the
distinct terms the question asked, measured against the strict AND query's lexemes.

```ts
const LEXICAL_RESCUE_COVERAGE = 0.5;
```

Coverage measures the passage against the *question* rather than its rivals, so it
still means something when every rival is bad. The standing rule: **admissibility
bars are absolute, not relative.** The suite was rebuilt around it — deliberately
awkward phrasings, and uncovered questions sharing an incidental word with a real
passage.

---

## 3. Two of the product's six promises, broken by ordering

Found by reviewing finished, fully-green code as an adversary. Seven defects; two
broke a promise the product is sold on.

**An older version could replace a newer one.** Publishing demoted "whatever is
active". Upload v2, then v3 — if v3 finished first (shorter file, a retry, a second
worker), v2 published *over* it and the superseded text answered again. Every test
uploaded one version, waited, uploaded the next. In that order the bug cannot occur.
Fixed by locking the document row and filing a version as superseded when a newer one
is already live.

**Deleted documents lived on in chat history.** Deletion removed passages,
embeddings, versions and the file, with a receipt. But stored answers keep the
passages they quoted, so the text sat in the transcript after the product reported it
gone. The tests asserted the document and its chunks were absent — nobody asked the
transcript. Now redacted in the same transaction, and counted on the receipt.

**The rest, briefly.** A failed reprocess marked `is_active = false` on whatever
version it touched, including the live one. Uploads were queued before their bytes
were stored, so a fast worker could claim a job, find no file and fail it
permanently. Closing the tab did not cancel the model call — the route listened for
the request's `close` event, which since Node 16 fires when the *body* has been read.
And rate limits were escapable: `trust proxy` was on unconditionally, so any client
could forge `X-Forwarded-For` and become a new address every request.

**What it says.** All four ordering bugs exist only when steps overlap. An AI writes
tests that mirror the shape of its own code, so the concurrency it did not consider
while writing the code is the same concurrency it does not consider while writing the
test. Those cases have to be hunted by asking "what if this finishes second?" at
every `await`.

---

## 4. The most dangerous one: an optimisation that stored the wrong vector

Re-uploading usually changes little, so publishing reuses the stored embedding of any
passage that survived. Nobody asked for this; the AI added it because it looked free.

What counts as "the same passage"? A SimHash fingerprint already existed for
de-duplicating evidence, so it was reused: same document, same heading path,
fingerprints within three bits — reuse the vector. **Three bits on a 64-bit
fingerprint is near-identical, not identical.** Editing one table cell — a limit,
`1200` to `1500` — produced:

```
"chunks":7,"embeddingsComputed":0,"reusedEmbeddings":7
```

The edited passage's text said 1500 and its embedding still described 1200. Nothing
failed. The passage was stored, indexed and retrievable; its vector simply did not
describe its own text. A question about the limit would be *matched* by the old
number and *answered* with the new one, and the citation would look perfect — what
the user sees is the text, not the vector.

Every other failure here is loud: a crash, a refusal, an empty result. This one is a
silently wrong index inside a feature whose purpose is to be invisible.

**What caught it** was reading a log line after a real re-upload. Not the tests — the
two written for this feature were themselves wrong, asserting reuse between two
versions of a handbook that rewrites every section, where zero reuse is correct. They
passed for unrelated reasons and would have passed with the bug in place.

**The rule:** *an approximate match may decide ranking; only byte equality may
authorise substitution.* Reuse is now keyed on exact passage text, with a regression
test that edits `1200` to `1500`:

```
"chunks":7,"embeddingsComputed":1,"reusedEmbeddings":6
```

---

## 5. "One command to run it" would have crash-looped

The README said `docker compose up --build`. It would not have started. The env
validator refuses `NODE_ENV=production` with `COOKIE_SECURE=false`, or a sample
`SESSION_SECRET`. The compose file set all three — production images, plain HTTP on
localhost, and no key required to try it.

```
Invalid environment configuration:
  - COOKIE_SECURE: must be true in production
```

**Both halves are correct in isolation.** A guard refusing an insecure production
cookie is right. A compose file serving a local demo over HTTP is right. The defect
lived only in the relationship between two files, and nothing looked at both — every
check ran against source, through `tsx`, with a developer environment. It is the
sharpest case of two correct things contradicting each other across a boundary no
test crosses, and the worst place for it: the first command a reviewer types.

**Luck caught it.** Docker Hub was unreachable, so the compiled output was run
directly and printed the error. With a working network, the first person to see it
would have been the assessor.

**Fixed** by making the guards sharper, not weaker: they key off whether any allowed
origin is reachable from outside the machine. A loopback-only `WEB_ORIGIN` is a local
demo; a real hostname still cannot boot insecurely, and one public origin in a mixed
list re-arms both guards. The rule it produced — *verify the thing you are shipping,
not the thing you are building* — is now a command in the engineering standards.

---

## 6. The one where the AI's own measurement overruled it

Asked who approves a 2,000 GBP expense, with a passage stating "above 1,200 GBP
requires a department head", the model once said the passages did not say. The fix
wrote itself: a prompt rule telling the model a stated threshold answers a question
about a specific figure. It addresses a real failure and reads as plainly helpful.

Because the failure had been seen exactly once, and once is not a measurement, it
went into an A/B harness first — four probes, eight runs per arm, temperature 0:

```
current prompt        32/32 correct, 481 ms average
with threshold rule   25/32 correct, 605 ms average
```

The rule makes the product **worse**, and all seven losses are on the case it was
written for: asking the model to name the threshold turned a one-line answer into an
explanation of the bands, and somewhere in explaining them it talked itself into
reporting that none applied. The original failure was a flake.

**Same shape, from a human request:** *"use Redis so a similar question is quick."*
The obvious build is to match questions by embedding similarity. Measured first,
genuine paraphrases scored as low as **0.32** while "Who approves purchases up to
5,000 GBP?" and "…above 5,000 GBP?" scored **0.95**. The ranges overlap completely —
no threshold separates "the same question" from "the question with the opposite
answer". Built as asked, it would have served confident, cited, wrong numbers. The
matching was built lexically instead.

Both scripts stay in the repository with their numbers in the header, so the next
person sees the answer in one command instead of re-running the reasoning that made
it look obvious.

---

## The pattern

**A clean test suite is weak evidence about AI-written code.** None of the six was
caught by the suite, and in §2 and §4 it was worse than silent — it passed for
reasons unrelated to what it claimed to check, reporting a number a reviewer would
reasonably read as assurance.

The reason is structural: **the tests were written by the same process, with the same
blind spots, as the code.** An independent author would have had different blind
spots. The same author cannot.

Five habits came out of it:

- **Invariants beat intentions.** Every rule enforced by Postgres — one active
  version, cascading deletion, tenant columns — stayed correct all build with no
  attention. Every rule enforced by careful code needed watching.
- **An optimisation is a change in behaviour.** §4 was a speed-up reviewed as if it
  were free. Anything that skips work needs an argument for why skipping is safe and
  a test that fails when it is not.
- **A fix is a new change, not a return to correctness.** §2's repair broke the
  guarantee the component exists to provide.
- **A prompt change is a hypothesis.** Measure both arms, keep the script, let the
  numbers overrule you in writing.
- **Test the seams, and use the product.** §1, §3 and §5 all lived *between* two
  things that were correct alone. No unit test crosses a seam, because a unit test is
  defined by not crossing one.

And a posture rather than a habit: the AI was accurate about everything it could
check mechanically. The failures were all in the space it could not check — a
dependency it disabled rather than expressed, a contradiction between two files, an
ordering it never imagined, a number that was correct and still misled. **Review
effort is best spent where the machine is blind**, which means less time in the diff
and more in the running application.
