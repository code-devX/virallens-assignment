# Frontend

The web client for *Chat with your documents*: sign up, manage a document library,
ask questions with every claim tied to a passage you can check, and learn the whole
flow from the Guide tab.

Next.js 15 (App Router), React 19, Tailwind CSS v4, TypeScript. No component library.
A standalone project: it talks to the backend over HTTP only and shares no code with
it.

## Run it

Needs Node 22 and the backend running (see [../backend/README.md](../backend/README.md)).

```bash
npm install
npm run dev          # http://localhost:3000
```

The backend's address defaults to `http://localhost:4000`, compiled in, so a
standard local run needs no configuration at all. To point it elsewhere, set
`NEXT_PUBLIC_API_BASE_URL` in the single `.env` at the **repository root** (there is
no `.env.example`, and no env file in this directory; the variables are documented in
the root [README.md](../README.md#configuration)). It is read by the browser and
baked in at build time, so it must be an address the browser can reach, and changing
it needs a rebuild.

```bash
npm run typecheck
npm run build        # production build, standalone output for the Dockerfile
```

## How it talks to the backend

- **`src/lib/api.ts`** is the only module that calls the backend. Every request sends
  the session cookie (`credentials: "include"`) and the `X-Requested-With: docchat`
  header the backend requires on state changes. Every error becomes a typed
  `ApiError` carrying the server's machine-readable `code`, so components branch on
  the code rather than parsing messages.
- **`src/lib/contract.ts`** is this project's own statement of the HTTP interface:
  limits, supported file types, statuses and every response shape — including
  `DocumentMatchDto`, the per-document match list that arrives on the `meta` frame
  beside the sources. A wire-format change touches this file and the backend's
  `src/contract/` in the same commit; the two are ordered identically so the diff
  between them stays short. Responses enter
  typed code through narrowing guards (`isApiErrorBody`, `isAskMetaEvent`,
  `isAskDeltaEvent`, …) rather than casts, so a shape mismatch fails at the boundary
  with a message naming the response instead of surfacing as `undefined` three
  components later.
- **`src/lib/ask.ts`** consumes the answer stream: Server-Sent Events in the order
  `meta` → `delta`… → `done` or `error`. Stop, or closing the tab, aborts the
  request, and the backend aborts the model call with it, so nothing keeps spending.

## Design

The product is an instrument for checking claims, not a chat app that happens to
cite things. Three views: sign-in, Library, Ask. The system is quiet on purpose
(cool porcelain, deep ink, hairlines, one typeface: Instrument Sans, self-hosted) so
that the one coloured thing on screen is the evidence.

**One accent, one meaning.** Lapis (`--color-lapis`) marks evidence and nothing
else: a citation chip, a source card, the rule that joins them. If something is
lapis, clicking it shows where a claim came from. Emerald, amber and red appear only
on status.

**Depth means floating.** Only surfaces that float over content (the composer,
popovers, drawers, toasts) cast a shadow. Everything that sits in the page is flat
and separated by hairlines, so elevation itself carries meaning.

**Sources are a column, not a popover.** On wide screens the sources panel sits
beside the answer and fills as soon as the `meta` frame arrives, so the reader sees
what the answer is built from while it is still being written. Below `lg` it becomes
a drawer that opens when a citation is clicked.

**The panel is grouped by document, because that is the question people are asking.**
A flat list of eight passages makes the reader work out for themselves that four of
them came from one file. Passages are grouped in first-seen order — which is rank
order, so the strongest document stays at the top — under a header carrying the
document's title, its version and its passage count. A passage longer than 420
characters is clamped with "Show the full passage", and each card has a copy button
that appears on hover or keyboard focus, because the common next action after reading
a passage is quoting it somewhere else.

**The score is a number, not a meter.** Each passage shows its cosine similarity to
the question. It used to also draw a bar filled to that percentage, which was wrong
in a way that mattered: on an asymmetric embedding model a *strong* match scores
around 0.35–0.55, not 0.95, so a good passage rendered as a nearly empty bar and read
as a failing grade. A bar that runs to 100 asserts a scale the number does not use.
The number stayed, the bar went, and the tooltip now says what the number is and that
every passage listed has already passed the relevance check.

**The panel says how far the search reached, not just what was quoted.** The `meta`
frame carries two lists: *sources*, the passages the answer may quote, and *matches*,
every document that held a relevant passage. They differ because the evidence budget
is deliberately narrow — at most eight passages, at most four per document — so with
thirty documents matching, the sources show three. The header reads "From 7 documents,
also found in 1 more", and the documents that matched but were not quoted are listed
at the foot under "Also found in, but not quoted". Without that, a reader asking which
of their files covers a topic would see a confident answer about three documents and
no sign that the search had found more.

The header counts distinct *source* documents, not matches. An earlier version counted
matches and read "Reading 8 passages from 3 documents" when the eight passages came
from one — true of the search, misleading about the evidence, and the sort of sentence
that is worth catching because nothing would ever flag it.

**Citations are chips.** `[S1]` in the model's output becomes a numbered chip only if
that ref was supplied; unknown refs stay plain text. Clicking one scrolls its passage
into view, draws a lapis rule down the card's edge and warms the card briefly: the
one signature animation. All motion is under 250 ms, eases out, and is switched off
by `prefers-reduced-motion`.

**The guide shows the product, not a drawing of it.** `/guide` is seven numbered
steps over screenshots of the running app. Each "click here" marker is the *measured*
centre of the element it points at: `scripts/capture-guide.mjs` drives the app with
Playwright, crops each shot, and records every target's bounding box as a percentage
of that crop, which `GuideView` then positions against. Re-run it after a layout
change and the markers move with the UI; a hand-placed arrow would quietly start
pointing at nothing. Markers are drawn in ink rather than lapis, because lapis means
evidence everywhere else.

```bash
npm i --no-save playwright          # not a project dependency
node scripts/capture-guide.mjs      # app must be running
```

**Copy is short and specific.** Buttons say what they do ("Upload", "Delete", "Make
live"); errors say what happened and what to do next; empty states invite the next
step.

## Performance

- **One poller.** Document status is polled by the shared workspace context, once
  per 2.5 s and only while some document is still being read, rather than by a timer
  per row that each refetched the whole list. Overlapping reloads share one request.
  "Still being read" includes a replacement version: the previous one keeps answering
  while it is ingested, so the active version alone would look finished and the list
  would stop refreshing mid-upload (`incomingVersion` on the wire).
- **Tokens are committed once per frame.** Streamed text is buffered and flushed on
  `requestAnimationFrame`, so a long answer costs about one render per frame, not
  one per token.
- **Finished turns don't re-render.** Answers and turns are memoised with stable
  callbacks; the citation lookup is a `Map` built once per source list, and the
  marker rewrite is one linear pass, both memoised.
- **State survives navigation.** Ask and Library share a route-group layout, so
  moving between them keeps the document list, conversations, search scope and any
  answer still streaming.

## Layout

```
src/app/          routes: /, /login, /signup, and (app)/ for /chat, /documents
                  and /guide
src/components/   AppShell, AuthForm, DocumentsView, ChatView, Answer,
                  EvidencePanel, GuideView, ui
src/lib/          api (HTTP), ask (SSE), session (auth state), workspace (shared
                  signed-in state), contract (the interface)
public/guide/     the guide's screenshots
scripts/          captures them, and the marker positions, from the running app
```
