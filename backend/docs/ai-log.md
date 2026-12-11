# Building this with AI

The brief asks for the AI setup and for at least one place the AI was wrong and how
it was caught. This is that, honestly: twelve places it was wrong, what each one
cost, and what actually caught it.

## The setup

- **Claude Opus 5 in Claude Code**, in a terminal with file and shell access.
- **[CLAUDE.md](../../CLAUDE.md)** holds the standing rules. It was written *during* the
  build, not before it: the first version was three lines, and most rules in it exist
  because something went wrong first. "Verify a library's API against the installed
  version before using it" is there because of §2 below; "when a test fails, the test
  may be the thing that is wrong" because of §4; "approximate matching is for ranking,
  exact matching is for substitution" because of §9. The rules read as standards, but
  most of them are scar tissue.
- **The prompting pattern that mattered most** was not a clever prompt. It was
  stating the product's promises as invariants up front, in the user's own words from
  the brief, and then requiring every design decision to name which promise it
  served. That is what produced the partial unique index instead of an
  application-level version check, and the pre-generation gate instead of a
  post-generation filter.
- **Everything was verified by running it.** Typecheck, then unit tests, then
  integration tests against real Postgres with pgvector, then a live upload and a
  live question against a running API. The last step is the one that found the only
  bug that mattered, and it found it after the first three were all green.

## What the AI got wrong

In increasing order of how much they mattered. The last two were found after the
build was otherwise finished, by using the product as a person would and by
measuring a change instead of assuming it helped.

### 1. A path traversal "fix" that fixed nothing

`buildStorageKey` sanitised the uploaded filename's extension by stripping unsafe
characters. Given `../../etc/passwd` it produced `....etcpasswd` — still full of
dots, still not a valid extension, and arrived at by exactly the reasoning that makes
sanitising input a bad habit: it treated a filter as equivalent to a constraint.

Caught by a unit test written with hostile inputs. The fix replaced the filter with
an allow-list — accept `^\.?([a-z0-9]{1,8})$`, discard anything else entirely:

```ts
// Allow-list, not a filter. Stripping "bad characters" from "../../etc/passwd"
// still leaves dots, so instead we accept only a short run of alphanumerics
// and drop the extension entirely if the input is not exactly that.
const match = /^\.?([a-z0-9]{1,8})$/.exec(extension.toLowerCase());
```

The generalisable lesson is in CLAUDE.md now: allow-lists, not filters.

### 2. Three library APIs that did not exist

Written with complete confidence, all three wrong against the versions actually in
`package.json`:

| Written | Reality |
|---|---|
| `mammoth.convertToMarkdown(...)` | Not in mammoth 1.13.1. Only `convertToHtml`. |
| `output_config` on the Anthropic SDK request | Not in the types in `@anthropic-ai/sdk@0.68.0`. |
| `promisify(scrypt)` with 4 arguments | TypeScript selected the 3-argument overload. |

Caught by the compiler, within seconds each. Cheap to catch — but they are the clearest
illustration of the failure mode that matters: a model's recall of an API is a
plausible reconstruction, not a lookup, and it is most confident exactly where a
library has several similar methods.

The mammoth one changed the design: `extract/html-to-markdown.ts` now exists, which
is better anyway because it gives explicit control over the heading style map rather
than trusting a library's defaults.

The SDK one produced the most interesting fix. Rather than pin to a version, the
client declares its capabilities and downgrades at runtime:

```ts
const capabilities = { effort: true, refusalFallbacks: true };
// On a 400 that names an unsupported field, disable that feature permanently
// and retry once. The app keeps working against an older SDK; it just stops
// asking for what the SDK cannot send.
```

### 3. A heading stack with a hole in it

Chunking kept a stack of enclosing headings to build the breadcrumb. On a document
that jumped from an `h1` straight to an `h3` — ordinary in real Word files — the
stack was sparse and the breadcrumb builder crashed on `undefined.trim()`.

Caught by a unit test built from a deliberately malformed heading sequence. The fix
stores levels alongside text and keeps the stack dense, so `Part A › Detail` is
produced rather than a stack with a gap:

```ts
headingStack = headingStack.filter((h) => h.level < level);
headingStack.push({ level, text: block.text });
```

### 4. Two test assertions that were wrong, not the code

Both worth recording because the instinct when a test fails is to change the code.

Bracket neutralisation turns `<` into `‹` inside passage text, so an injected
`<source ref="S99">` becomes `‹source ref="S99"›`. My assertion was that the string
`ref="S99"` should not appear anywhere in the prompt — but of course it does; it is
inside the neutralised text, which is the whole point. The correct assertions are
that no real `<source ... ref="S99"` tag exists, and that the neutralised form is
present.

Separately, I asserted a citation envelope would read `page="7"` when the code
correctly emits `pages="7-8"` for a passage spanning two pages.

Caught by reading the failure output properly instead of reaching for the
implementation. Both are now in CLAUDE.md as a rule, because the cost of getting this
wrong is not a broken test — it is quietly weakening correct code to satisfy a bad
assertion.

### 5. Chunk overlap that crossed section boundaries

Prose chunks overlap by a sentence or two so an answer spanning a boundary still has
a whole thought. The implementation carried the tail of the previous chunk into the
next one unconditionally — including when the next chunk began under a *different
heading*.

The result: a passage whose breadcrumb read `Employee Handbook › Expenses` and whose
first sentence was about parental leave. Retrieval worked. Citation worked. The chip
was clickable. And it pointed a reader at the wrong section of their own document —
which is a provenance failure, the one category of error this product exists to
prevent.

Not caught by any test. Caught by reading the live smoke-test output — three retrieved
passages with three different breadcrumbs and the same opening sentence — and noticing
that the same sentence could not legitimately belong to three sections.

The fix is three lines and the comment explaining it is longer than the code:

```ts
const sameSection = previous?.headingPath === (headingPath(currentHeadings) ?? null);
```

There are now two tests: one asserting no "parental leave" text appears in an
`Expenses` chunk, and one asserting overlap still happens *within* a section, so the
fix cannot be "corrected" later by removing overlap entirely.

### 6. Retrieval that silently found nothing

This is the bug worth the whole section. It passed the entire test suite, a clean
typecheck, and every integration test for grounding and citation.

The lexical half of hybrid retrieval used `websearch_to_tsquery('english', $1)`. That
function **ANDs** its terms. So the question

> *"What is the equipment spending limit and who approves it?"*

became `equipment & spending & limit & approves`, and matched nothing — even though
the uploaded handbook contains a table with an `Equipment | 1200 | Department head`
row that answers it exactly. Meanwhile the local hash embeddings scored the right
chunk at roughly 0.08, well under the 0.28 admissibility floor.

Both halves of the hybrid search missed. The gate did its job and refused. **The
system gave a correct-looking refusal to a question its documents answered**, which
is the failure the brief names as "a system that refuses questions the documents
answer is still failing".

Nothing in the test suite could have caught it. The grounding tests used questions
whose phrasing happened to match the documents closely, which is exactly the blind
spot of a test suite written by the same process that wrote the code: I generated
plausible questions, and plausible questions are the ones that work.

What caught it was running the thing. Upload a document, ask the question a person
would actually type, read the output:

```
== covered: equipment limit ==
  sources: 0
```

Two fixes. Relax the connectives so a long question degrades to OR rather than
matching nothing:

```sql
WITH q AS (SELECT replace(
  websearch_to_tsquery('english', $1)::text, '&', '|')::tsquery AS query)
```

Then add a guard, because OR alone would admit any passage sharing one common word.
The first version of that guard was relative — a rescued passage had to rank in the
top 3 *and* score within 35% of the best lexical hit. **That guard was wrong, and
§7 is how I found out.**

Verified by re-running the same question: two sources, top hit the correct table
chunk with its header row intact. Re-verified that the uncovered question still
refuses with zero sources and zero tokens, because a recall fix that quietly disables
the gate would be a far worse bug than the one it fixed.

### 7. The fix for §6 broke the refusal it was protecting

The guard I added above was relative: a rescued passage had to score within 35% of
the best lexical hit. That reasoning has a hole in it, and the hole is the whole
point of the gate. `ts_rank_cd` has no absolute scale — it can say which of two
passages matches better, never whether either matches at all. So when every candidate
is bad, 35% of bad is still admitted.

Found by asking a question the document plainly does not answer, against a
deliberately tiny corpus:

```
== What is the policy on remote work in Portugal?
  sources: 1
    S1  'Acme Employee Handbook › Expenses' | score=0.1351
        Employees may claim work-related costs. Approval depends on the category.
```

One word — "work", from "work-related" — was enough. The system that exists to refuse
when it has no evidence had just produced a citation for a question about Portugal
from a paragraph about expense categories.

I would not have found this by reading the code; I had read it, and the relative bar
looked principled. I found it because the §5 fix needed verifying, so I was already
running live questions, and I added two uncovered ones out of habit.

The fix is an absolute bar: a rescued passage must contain at least half of the
distinct terms the question actually asked for, measured against the strict (AND)
query's lexemes rather than the relaxed one's.

```ts
const LEXICAL_RESCUE_COVERAGE = 0.5;
```

Coverage measures the passage against the question instead of against its rivals, so
it still means something when every rival is bad. "equipment spending limit and who
approves it" covers 3 of 4 terms against the table and is rescued; "remote work in
Portugal" covers 1 of 4 against that paragraph and is not. It costs one extra query
over at most three chunk ids, skipped entirely when nothing is in contention.

The side effect was worth as much as the fix: the noise passages disappeared.
A parental-leave question used to return the right passage plus two irrelevant ones.
Now it returns one.

### 8. `docker compose up` would have crash-looped

The deliverable the brief asks for is "a way to run it — a deployed URL, or one
command". The command in my README was `docker compose up --build`. It would not have
worked.

The env validator refuses, correctly, to boot with `NODE_ENV=production` and
`COOKIE_SECURE=false`, or with a `SESSION_SECRET` matching the sample value. The
compose file sets all three: `NODE_ENV=production` because the images are production
builds, `COOKIE_SECURE=false` because the demo is served over plain HTTP on
localhost, and a sample secret so that no key is required to try it. Two guards, both
tripped, on the one command a reviewer would run first.

Both halves of this were written by the same process, hours apart, and each is
correct on its own. Nothing connected them — not the typecheck, not the 117 tests
that existed at the time, not the integration suite, because none of them boots the
app the way the container does.

Found by accident, and only because Docker Hub was unreachable from this machine, so
I could not build the image and ran the compiled output directly instead:

```
Invalid environment configuration:
  - COOKIE_SECURE: must be true in production
```

The fix makes the guards sharper rather than weaker. They now key off whether any
allowed origin is reachable from outside this machine: a loopback-only `WEB_ORIGIN`
is a local demo, where an insecure cookie is correct and a weak secret protects
nothing anyone else can reach. A real hostname still cannot boot insecurely, one
public origin in a mixed list is enough to re-arm both guards, and the server logs a
prominent warning whenever the relaxation is in effect. Four tests pin all of it,
including the exact compose configuration.

For most of the build the Docker images could not be built at all: this machine's
Docker daemon could not reach the registry, so the Dockerfiles were verified only by
reasoning — artefact layout against every `COPY` path, migrations resolved from
`dist/db`, the Next standalone bundle where the `CMD` expects it. When the registry
became reachable, both images built first time, and `docker compose up --build`
started all three services with no configuration. A full reviewer pass then ran
against the containers: two users signed up, a two-page PDF with a table was ingested
and cited by page, an uncovered question was refused without a model call, the
second user saw nothing of the first's, a new version replaced the old figure, and
deletion returned a receipt with nothing left in the database or on disk.

That pass found one more defect, in the path a reviewer without an API key takes:
the backend deleted the assistant turn when generation was unavailable, and the
browser — which reloads the stored transcript after every answer — then replaced
the passages and the explanation with nothing. Fixed by storing that turn as a
finished one with its passages and an explicit `generation_unavailable` reason, and
pinned by an integration test that reads the transcript back the way the browser
does.

### 9. The one that mattered most: an optimisation that stored the wrong vector

Re-uploading a document usually changes a little and leaves most of it alone, so
publishing a new version reuses the stored embedding of any chunk that survived from
the previous one. Seven chunks, one edited: one embedding call instead of seven.

The question is what counts as "the same chunk". I already had a SimHash fingerprint
in the codebase for diversification, so I used it here too: same document, same
heading path, fingerprints within three bits of each other, reuse the vector. It is a
natural-looking reuse of an existing tool, every test passed, and it is wrong.

Three bits of Hamming distance on a 64-bit fingerprint is *near*-identical, not
identical. I edited one cell of one table in a handbook — an equipment spending limit,
`1200` to `1500` — re-uploaded it, and the pipeline reported this:

```
"chunks":7,"embeddingsComputed":0,"reusedEmbeddings":7
```

Zero of seven recomputed. The edited chunk's text now said 1500 and its embedding
still described 1200. Nothing failed. No error, no warning, no failing test: the
chunk was stored, indexed and retrievable, and its vector simply did not describe its
own text. A question about equipment spending would be matched by the old number and
answered with the new one, and the citation would look perfect, because the excerpt
shown to the user is the text, not the vector.

This is the worst shape a bug can take in this product. Every other failure in this
log is loud — a crash, a refusal, an empty result. This one is a silently wrong
index, inside a feature whose entire purpose is to be invisible, and it was
introduced by an optimisation that nobody asked for.

What caught it was reading the log line. Not the tests — the two tests I had written
for reuse were themselves wrong, asserting reuse between two versions of a handbook
that rewrites every section, where zero reuse is the correct answer. They passed for
the wrong reason and would have passed with the bug in place. I had to rewrite both
around a single targeted edit before either measured anything.

The fix is one line of principle: **an approximate match may decide ranking, but only
byte equality may authorise substitution.** Reuse is now keyed on an exact
`Map<string, number[]>` of chunk text, SimHash stays where approximate is the right
answer, and a regression test edits `1200` to `1500` and asserts both that exactly one
embedding is recomputed and that the stored vector for the edited chunk is not the old
one. Re-run live, the same upload now reports:

```
"chunks":7,"embeddingsComputed":1,"reusedEmbeddings":6
```

One recomputed, six reused — the optimisation is still real, and it is now sound.

### 10. A review of the finished build, with every test green

With the suite passing and the stack running, I reviewed the code as an adversary
would: what happens when two things finish in the wrong order, when a step fails
halfway, when the input is built to hurt. Seven real defects, none of which any test
had looked for.

- **An older version could replace a newer one.** Publishing demoted "whatever is
  active". Upload v2, then v3; if v3 finished first (shorter file, a retry, a second
  worker), v2 then published over it and the old text answered questions again. The
  publish now locks the document row and files a version as superseded if a newer
  one is already live. Only an explicit rollback may go backwards, and that intent
  travels on the job, not the version.
- **A failed reprocess took the live version offline.** Marking the failure set
  `is_active = false` on whatever version it was, including the one answering
  questions, whose passages were still correct. A failure now only records its
  message on a live version.
- **Uploads were queued before their bytes were stored.** The job committed in the
  same transaction as the version row, so a fast worker could claim it, find no file,
  and fail it permanently. The job is now queued after the write succeeds.
- **Deleted documents lived on in chat history.** Every stored answer keeps the
  passages it was shown, so deleting a document left its text in the transcript. The
  deleting transaction now redacts those answers.
- **The §6 fix had a second flaw.** `websearch_to_tsquery` reads ` -rent` as "not
  rent". Relaxed to OR, `period | !rent` matches every passage that does not mention
  rent. Questions are now parsed as plain words with `plainto_tsquery`.
- **Closing the tab did not cancel the model call.** The route listened for the
  request's `close` event, which since Node 16 fires when the request *body* has been
  read, not when the client leaves. It now listens on the response.
- **Rate limits could be escaped.** `trust proxy` was on unconditionally, so any
  client could send `X-Forwarded-For` and become a new address on every request. It is
  now off unless `TRUST_PROXY_HOPS` says a proxy is there, and a test sends 25
  sign-in attempts from 25 forged addresses and expects the five past the limit to
  be refused.

Six now have tests; the disconnect fix does not, because it needs a real socket
closing mid-stream. The tests for version ordering, chat redaction and the proxy
setting were each checked by reintroducing the bug and watching them fail. The
ordering defects are the instructive ones: every test ran steps one at a
time, in the order a person would, and the bugs only exist when steps overlap.

### 11. A prompt rule that taught the model to write the tag it forbade

Found by human testing, not by a test. Asked which document covered fire safety, the
live app gave a correct, correctly-cited answer and then wrote this under it:

```
<matches>
Fire safety
</matches>
```

`<matches>` is an internal prompt element: it lists documents that hold a relevant
passage the model was *not* given room to quote, so the answer can say where else to
look. The block is rendered only when such documents exist — and on that question
there were none, so the prompt the model received contained no `<matches>` block at
all. It had never seen one. It invented the element, correctly spelled, because
**rule 8 named it**: the rule explaining what to do with that information referred to
the information by its tag.

That is the general lesson, and it is not obvious: *a tag named in a rule is a tag the
model has been shown how to write.* An instruction about a structure is also a sample
of that structure.

Fixed at three layers, because the first two are the fix and the third is the
guarantee:

- Rules 8 and 9 now describe the information ("documents that also matched") and
  never name an element.
- The format section now says, in as many words, to write the answer and nothing
  else, and never to reproduce the tags that structure the prompt.
- `scrub.ts` filters the stream anyway. `createScrubber()` holds output from a `<`
  until it can decide whether it opens one of the prompt's own elements, with a
  bounded hold of 120 characters so a `<` that is just a `<` is released promptly and
  no answer can be stalled by withholding more. The stored copy goes through
  `stripPromptScaffolding` on the same list.

  The scrubber is the part that needed real tests rather than a plausible regex: an
  answer legitimately contains `a < b`, `value < 10` and, inside a quoted table,
  `<thead>`. All three survive, asserted at every chunk boundary the stream could
  split them on, because a filter that eats a less-than sign is a worse defect than
  the leak it prevents.

Nothing automated would have found this. The suite asserts that answers are grounded
and cited; this answer was both. It took reading one on screen.

### 12. A prompt rule I was confident about, which measurement rejected

Once in live use, asked who approves a 2,000 GBP expense with a passage stating
"above 1,200 GBP requires a department head", the model replied that the passages did
not say. The obvious fix wrote itself: a rule telling the model that a stated
threshold answers a question about a specific figure, and to name the threshold it
applied.

It is a rule about a real failure, it reads as plainly helpful, and I was about to
ship it. Instead — because the failure had been seen exactly once, and once is not a
measurement — it went into [`bench/threshold-ab.ts`](../bench/threshold-ab.ts): four
probes, eight runs of each arm, same passages, same model, temperature 0.

```
current prompt        32/32 correct, 481 ms average
with threshold rule   25/32 correct, 605 ms average
```

The rule makes the product worse, and all seven losses are on the case it was written
for. Asking the model to name the threshold turned a one-line answer into an
explanation of the bands, and somewhere in explaining them it talked itself into
reporting that no band applied. The original failure, meanwhile, was a flake: the
unmodified prompt gets that question right eight times out of eight, and three
repeats in the live app could not reproduce it.

So the right response to a single observed failure was to measure it and change
nothing. The file stays in the repository with the numbers in its header, because the
next person to have this idea should be able to see the answer in one command rather
than re-run the reasoning that made it look obvious.

## What this says about building with AI

The pattern across all twelve is one thing. **The AI was good at the work and bad at
knowing when it was wrong**, and the failures that mattered — §5 through §12 —
were all invisible to every automated check. The tests were written by the same
process, with the same blind spots, as the code. §8 is the sharpest version: two
pieces of configuration, each correct alone, contradicting each other across files
written hours apart, with nothing in the repository that looked at both.

Four things followed from that, and they are why this repository looks the way it
does:

**Invariants beat intentions.** Every requirement that is enforced by Postgres —
one active version, cascading deletion, tenant columns — has stayed correct for the
whole build with no attention. Every requirement enforced by careful code needed
checking. Pushing rules down a layer is the highest-leverage thing an AI-assisted
build can do, because the layer below does not get tired or confident.

**A clean test suite is weak evidence.** Nothing above was caught by the test suite
except the three cheap ones. The expensive bugs needed a compiler, a careful read of
failure output, and a running system with a real question typed into it. Twice the
suite was worse than silent: in §4 and again in §9, the tests were the thing that was
wrong, passing for reasons that had nothing to do with what they claimed to check.

**An optimisation is a change in behaviour.** §9 was not a feature with a bug in it;
it was a speed-up that quietly altered what got stored. Nothing asked for it, nothing
measured it, and it was reviewed as if it were free. Anything that skips work needs an
explicit argument for why skipping is safe, and a test that fails when it is not.

**The test suite needs an adversary.** Mine passed because it asked questions in the
document's own words. That set now exists — deliberately awkward phrasings, and
uncovered questions that share an incidental word with a real passage — and writing
it immediately paid: two of the awkward questions I wrote still fail, because they
need genuine semantic embeddings that the local default cannot provide. Rather than
soften them until they passed, one is skipped with `skipIf(embeddings.name ===
"local")`, so the skip itself records exactly where the default provider stops
working. A test you cannot pass yet is more honest than a caveat in a README.

**Verify the thing you are shipping, not the thing you are building.** §8 existed
because every check ran against source, through `tsx`, with a developer environment.
Nothing ran the compiled output with the deployment's own configuration until I did
it by hand. The check that would have caught it is one command, and it is now the
last thing I did before reporting anything as working.

**A prompt change is a hypothesis, not an improvement.** §12 is the cheapest lesson
here and the easiest to skip. Prompt edits feel free: there is nothing to compile, no
test turns red, and the reasoning for the edit is usually sound. That is exactly why
they need an arm-against-arm count before they ship, and why the measurement script
is kept rather than deleted once it has answered — a number in a file argues with the
next confident idea, and a paragraph of reasoning does not.

**Write the mistake down where it will be read again.** CLAUDE.md is useful in
proportion to how specific it is. "Be careful with user input" prevents nothing.
"Stripping dots from `../../etc/passwd` leaves dots; use an allow-list" prevents the
exact thing that happened.
