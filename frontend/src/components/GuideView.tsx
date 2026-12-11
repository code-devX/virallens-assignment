"use client";
import Link from "next/link";
import { useState } from "react";
import { Icon } from "./ui";

/**
 * The guide: the product's own screens, annotated, in the order someone meets
 * them.
 *
 * Deliberate choices:
 *  - The screenshots are captured from the running app by
 *    `scripts/capture-guide.mjs`, and each marker's position is *measured*
 *    from the target element's bounding box at capture time rather than
 *    nudged by hand. Move a button and re-running the script moves its
 *    marker; a hand-placed arrow would quietly start pointing at nothing.
 *  - Markers are drawn in ink, not lapis. Lapis means evidence everywhere
 *    else in the app, and a guide full of lapis rings would dilute the one
 *    thing the accent is for.
 *  - Steps are numbered because this genuinely is a sequence: you cannot ask
 *    a question before a document has been read.
 *  - Two tabs, because there are two different questions. "Getting started"
 *    is a sequence to follow once. "Reading an answer" is a reference people
 *    come back to, and the thing they come back for is what the match
 *    percentage means — a number that looks like a confidence score and is
 *    not one.
 */

/** A point on a screenshot, as a percentage of its width and height. */
type Spot = { x: number; y: number };

type Mark = Spot & { label: string };

type Step = {
  id: string;
  title: string;
  body: string;
  // `maxWidth` caps the rendered size of a tightly-cropped shot. Without it
  // a 417px-wide crop stretches to the full column, which both softens the
  // image and blows the marker captions up until they cover the thing being
  // pointed at.
  shot: { src: string; width: number; height: number; alt: string; maxWidth?: number };
  marks: Mark[];
};

const STEPS: Step[] = [
  {
    id: "upload",
    title: "Add a document",
    body: "Open Library and click Upload, or drop files anywhere on the page. PDF, Word, text and Markdown, up to 25 MB each.",
    shot: {
      src: "/guide/library-empty.png",
      width: 1116,
      height: 430,
      alt: "An empty Library with an Upload button in the top right.",
    },
    marks: [{ x: 85.54, y: 23.95, label: "Click Upload" }],
  },
  {
    id: "ready",
    title: "Wait for Ready",
    body: "Reading a document takes a few seconds, or a minute for a long PDF. The badge follows it: Queued, Reading, then Ready. Only documents marked Ready are searched.",
    shot: {
      src: "/guide/library-ready.png",
      width: 1116,
      height: 300,
      alt: "A document row in the Library showing a Ready badge, its page count, and a Versions button.",
    },
    marks: [
      { x: 25.84, y: 75.38, label: "Reading progress" },
      { x: 83.78, y: 79.06, label: "Version history" },
    ],
  },
  {
    id: "versions",
    title: "Replace it with a newer copy",
    body: "Upload a file with the same name and it becomes the next version. The superseded text leaves the index entirely, so no answer can quote a page you have already replaced.",
    shot: {
      src: "/guide/library-versions.png",
      width: 1116,
      height: 440,
      alt: "Expanded version history: version 2 live, version 1 replaced.",
    },
    marks: [{ x: 17.63, y: 71.62, label: "The version in use" }],
  },
  {
    id: "ask",
    title: "Ask in your own words",
    body: "Type the question the way you would ask a colleague. There is nothing to learn: no keywords, no operators, no quoting. You can also ask where something is — \u201cwhich document covers payment terms?\u201d — and the answer names the files.",
    shot: {
      src: "/guide/ask-empty.png",
      width: 1116,
      height: 840,
      alt: "The Ask screen with an empty question box and a scope selector beneath it.",
    },
    marks: [
      { x: 31.36, y: 90.12, label: "Type your question" },
      { x: 10.48, y: 95.12, label: "Search scope" },
    ],
  },
  {
    id: "scope",
    title: "Narrow the search when it matters",
    body: "Every document that is ready gets searched by default, and the Sources panel says which of them the answer came from. Choose one when the answer should come from that document alone.",
    shot: {
      src: "/guide/ask-scope.png",
      width: 700,
      height: 460,
      alt: "The scope menu open, listing All documents and a single document to search.",
    },
    marks: [{ x: 8, y: 69.57, label: "Pick one document" }],
  },
  {
    id: "citations",
    title: "Check the citation",
    body: "Every claim carries a reference. Click one to jump to the passage behind it. The Sources panel lists them all, each with how closely it matched.",
    shot: {
      src: "/guide/ask-answer.png",
      width: 1116,
      height: 470,
      alt: "An answer with inline citation chips, and a Sources panel on the right.",
    },
    marks: [
      { x: 56.13, y: 30.12, label: "Click a citation" },
      { x: 68.13, y: 5.85, label: "All sources used" },
    ],
  },
  {
    id: "passage",
    title: "Read the passage it came from",
    body: "The panel shows the original text, the section it sits in, and the version it came from. If the passage does not support the claim, trust the passage.",
    shot: {
      src: "/guide/ask-located.png",
      width: 1116,
      height: 470,
      alt: "The Sources panel with one passage highlighted, showing its section heading and match score.",
    },
    marks: [{ x: 81.41, y: 34.63, label: "The exact text" }],
  },
];

/**
 * The second tab. Same `Step` shape, same measured markers, but these are not
 * a sequence — they are a key to one screen, so they are not numbered.
 */
const READING: Step[] = [
  {
    id: "screen",
    title: "What is on the screen",
    body: "The answer is on the left, the evidence behind it on the right. Everything in the answer that makes a claim carries a numbered reference, and every reference has a card in the Sources panel with the original wording.",
    shot: {
      src: "/guide/read-screen.png",
      width: 1116,
      height: 840,
      alt: "The Ask screen: a question, an answer with a citation chip, the document selector below, and the Sources panel on the right.",
    },
    // No marker on the question itself: it is the heading, it is obvious, and
    // its caption would land on the answer directly beneath it.
    marks: [
      { x: 56.13, y: 16.85, label: "A reference — click it" },
      { x: 10.48, y: 95.12, label: "Which documents are searched" },
      { x: 68.85, y: 2.26, label: "The passages behind the answer" },
    ],
  },
  {
    id: "choose",
    title: "Choose what gets searched",
    body: "The button under the question box controls the search. All documents is the default and is usually right — the Sources panel tells you which ones the answer actually used. Pick a single document when you want the answer to come from that one alone, which is the way to settle a question two files disagree about.",
    shot: {
      src: "/guide/ask-scope.png",
      width: 700,
      height: 460,
      alt: "The document selector open, listing All documents and each document by name.",
    },
    marks: [{ x: 8, y: 69.57, label: "One document, or all of them" }],
  },
  {
    id: "card",
    title: "A source card, part by part",
    body: "Cards are grouped under the document they came from, with its version and how many passages it contributed. Hover a card to copy its text, and open the full passage when the excerpt is clipped.",
    shot: {
      src: "/guide/read-card.png",
      width: 417,
      height: 236,
      maxWidth: 560,
      alt: "A single source card: its reference number, the section it came from, a match percentage, and the passage text.",
    },
    // Short labels here on purpose: the crop is small, so a long caption
    // would be wider than the thing it points at.
    marks: [
      { x: 3.96, y: 53.84, label: "Reference" },
      { x: 50.24, y: 11.46, label: "Document · version · passages" },
      { x: 87.15, y: 27.17, label: "Match score" },
      { x: 50.72, y: 53.63, label: "Original wording" },
    ],
  },
  {
    id: "refusal",
    title: "When nothing matches, it says so",
    body: "If no passage clears the bar, you get told that instead of a plausible paragraph with nothing behind it. The Sources panel stays empty, and no answer model is called at all.",
    shot: {
      src: "/guide/read-refusal.png",
      width: 1116,
      height: 320,
      alt: "A refusal: the app explains that nothing in the documents matched closely enough, with an empty Sources panel.",
    },
    marks: [{ x: 31.36, y: 56.6, label: "A refusal, not a guess" }],
  },
];

/**
 * The match percentage, explained on a scale.
 *
 * This exists because the number is the single most misread thing in the
 * product. It is a cosine similarity between the question and the passage,
 * and on this embedding model a strong match is around 0.5 — so a reader who
 * reads "51%" as "51% confident" concludes the opposite of the truth.
 */
const BANDS: Array<{ from: number; to: number; label: string; note: string; tone: string }> = [
  {
    from: 0,
    to: 28,
    label: "Below 28%",
    note: "Never shown. The app refuses the question instead of answering it.",
    tone: "bg-line",
  },
  {
    from: 28,
    to: 40,
    label: "28–40%",
    note: "A real match, and where most answers come from.",
    tone: "bg-lapis/40",
  },
  {
    from: 40,
    to: 100,
    label: "Above 40%",
    note: "A strong match — the passage is close to the words you used.",
    tone: "bg-lapis",
  },
];

const NOTES: Array<{ icon: "shield" | "quote" | "ask"; title: string; body: string }> = [
  {
    icon: "quote",
    title: "It refuses rather than guesses",
    body: "When nothing in your documents covers the question, you are told so. A plausible paragraph with no source behind it is the one thing this tool will not give you.",
  },
  {
    icon: "shield",
    title: "Your documents stay yours",
    body: "Only your own library is ever searched. Deleting a document removes its text, its versions and anything that quoted it, in the same step.",
  },
  {
    icon: "ask",
    title: "Two shortcuts",
    body: "Press / anywhere to jump to the question box. Enter sends it; Shift and Enter together start a new line.",
  },
];

type Tab = "start" | "read";

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "start", label: "Getting started" },
  { id: "read", label: "Reading an answer" },
];

export function GuideView() {
  const [tab, setTab] = useState<Tab>("start");

  return (
    <div className="h-full overflow-y-auto scroll-quiet">
      <div className="mx-auto flex max-w-[64rem] flex-col px-5 py-10 sm:px-8">
        <header className="max-w-[58ch]">
          <h1 className="text-2xl font-semibold tracking-[-0.025em] text-ink">Guide</h1>
          <p className="mt-2 text-sm text-ink-2">
            {tab === "start"
              ? "Five minutes, end to end. Add a document, ask a question in plain words, and check the answer against the page it came from. The screens below are the real thing."
              : "A key to the answer screen: what each part is for, how to choose which documents get searched, and what the match percentage actually measures."}
          </p>
        </header>

        <div role="tablist" aria-label="Guide sections" className="mt-6 flex gap-1 border-b border-line">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`-mb-px border-b-2 px-3 pb-2.5 text-sm font-medium transition-colors duration-150 ${
                tab === item.id
                  ? "border-ink text-ink"
                  : "border-transparent text-ink-3 hover:text-ink-2"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === "start" ? (
          <ol className="mt-10 flex flex-col gap-12">
            {STEPS.map((step, index) => (
              <li key={step.id} id={step.id} className="scroll-mt-8">
                <div className="flex items-baseline gap-3">
                  <span className="tabular mt-0.5 grid size-6 shrink-0 place-items-center self-start rounded-full border border-line-strong text-2xs font-medium text-ink-2">
                    {index + 1}
                  </span>
                  <div className="min-w-0">
                    <h2 className="text-lg font-semibold tracking-[-0.02em] text-ink">
                      {step.title}
                    </h2>
                    <p className="mt-1.5 max-w-[62ch] text-sm text-ink-2">{step.body}</p>
                  </div>
                </div>
                <Shot step={step} />
              </li>
            ))}
          </ol>
        ) : (
          <div className="mt-10 flex flex-col gap-12">
            {READING.map((step) => (
              <section key={step.id} id={step.id} className="scroll-mt-8">
                <h2 className="text-lg font-semibold tracking-[-0.02em] text-ink">{step.title}</h2>
                <p className="mt-1.5 max-w-[62ch] text-sm text-ink-2">{step.body}</p>
                <Shot step={step} bare />
                {step.id === "card" ? <MatchScale /> : null}
              </section>
            ))}
          </div>
        )}

        <section aria-labelledby="good-to-know" className="mt-16 border-t border-line pt-10">
          <h2
            id="good-to-know"
            className="text-lg font-semibold tracking-[-0.02em] text-ink"
          >
            Good to know
          </h2>
          <dl className="mt-5 grid gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-3">
            {NOTES.map((note) => (
              <div key={note.title} className="flex flex-col bg-surface p-5">
                <Icon name={note.icon} className="size-[18px] text-ink-3" />
                <dt className="mt-3 text-sm font-medium text-ink">{note.title}</dt>
                <dd className="mt-1.5 text-xs text-ink-2">{note.body}</dd>
              </div>
            ))}
          </dl>
        </section>

        <div className="mt-10 flex flex-wrap items-center gap-3 pb-14">
          <Link
            href="/documents"
            className="inline-flex h-10 items-center gap-2 rounded-md bg-ink px-4 text-sm font-medium text-surface shadow-[inset_0_1px_0_rgb(255_255_255/0.12)] transition-[background-color,transform] duration-150 ease-out hover:bg-[#1c2539] active:scale-[0.98]"
          >
            <Icon name="upload" className="size-4" />
            Add a document
          </Link>
          <Link
            href="/chat"
            className="inline-flex h-10 items-center gap-2 rounded-md border border-line-strong bg-surface px-4 text-sm font-medium text-ink transition-[border-color,background-color,transform] duration-150 ease-out hover:border-ink-3 hover:bg-canvas active:scale-[0.98]"
          >
            <Icon name="ask" className="size-4" />
            Ask a question
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * What the percentage on a source card means.
 *
 * Written as a scale rather than a sentence because the misreading it exists
 * to prevent is itself visual: people read a small percentage as a weak
 * answer. Showing where the floor sits, and that the useful range stops well
 * short of 100, corrects that faster than a paragraph can.
 */
function MatchScale() {
  return (
    <aside className="mt-6 rounded-lg border border-line bg-surface p-5">
      <h3 className="text-sm font-semibold text-ink">What “51% match” means</h3>
      <p className="mt-1.5 max-w-[62ch] text-xs text-ink-2">
        It is how close the passage is to your question in meaning — not a confidence score, and
        not a percentage of anything. It is useful for ranking the passages against each other.
        <strong className="font-medium text-ink"> Low numbers are normal:</strong> a question and
        a passage are different kinds of writing, so a strong match sits around half, and nothing
        ever reaches 100%.
      </p>

      <div aria-hidden="true" className="mt-4 flex h-2 overflow-hidden rounded-full">
        {BANDS.map((band) => (
          <span key={band.label} className={band.tone} style={{ width: `${band.to - band.from}%` }} />
        ))}
      </div>
      <div aria-hidden="true" className="tabular mt-1.5 flex justify-between text-[10.5px] text-ink-3">
        <span>0%</span>
        <span>28%</span>
        <span>100%</span>
      </div>

      <dl className="mt-4 flex flex-col gap-2.5">
        {BANDS.map((band) => (
          <div key={band.label} className="flex gap-2.5">
            <span aria-hidden="true" className={`mt-1 size-2.5 shrink-0 rounded-full ${band.tone}`} />
            <div className="min-w-0">
              <dt className="tabular inline text-xs font-medium text-ink">{band.label}</dt>
              <dd className="inline text-xs text-ink-2"> — {band.note}</dd>
            </div>
          </div>
        ))}
      </dl>

      <p className="mt-4 max-w-[62ch] border-t border-line pt-3 text-xs text-ink-3">
        The 28% floor is the line between answering and refusing. It is deliberately strict: a
        question the documents genuinely answer is occasionally refused, which is the trade made
        on purpose so that a question they do not answer never gets one.
      </p>
    </aside>
  );
}

/** A screenshot with its measured click markers on top. */
function Shot({ step, bare = false }: { step: Step; bare?: boolean }) {
  return (
    <figure
      className={bare ? "mt-5" : "mt-5 ml-0 sm:ml-9"}
      style={step.shot.maxWidth ? { maxWidth: step.shot.maxWidth } : undefined}
    >
      {/* Not clipped: on a narrow screen the picture shrinks until a caption
          placed below its marker would fall outside the frame, and a clipped
          caption is worse than one that overhangs. */}
      <div className="relative rounded-lg border border-line bg-surface shadow-float">
        {/* eslint-disable-next-line @next/next/no-img-element -- A static,
            already-sized capture; the optimiser would add a runtime
            dependency for nothing. */}
        <img
          src={step.shot.src}
          alt={step.shot.alt}
          width={step.shot.width}
          height={step.shot.height}
          className="block w-full rounded-[8px]"
        />
        {step.marks.map((mark) => (
          <Marker key={mark.label} mark={mark} />
        ))}
      </div>
    </figure>
  );
}

function Marker({ mark }: { mark: Mark }) {
  // The label sits above or below the ring, never beside it: a control and
  // its own caption would otherwise overlap, hiding the thing being pointed
  // at. Near the foot of a shot it goes above instead of below — and near the
  // top too, where a caption hung below would land on the first row of
  // content rather than on empty space. The figure is deliberately unclipped,
  // so a caption may overhang the image rather than being cut off.
  const above = mark.y > 85 || mark.y < 8;
  // And near an edge it hangs inward, so the caption stays on the image.
  const align =
    mark.x < 14
      ? "left-0 translate-x-0"
      : mark.x > 86
        ? "right-0 translate-x-0"
        : "left-1/2 -translate-x-1/2";

  return (
    <span
      className="absolute z-10 grid size-9 -translate-x-1/2 -translate-y-1/2 place-items-center"
      style={{ left: `${mark.x}%`, top: `${mark.y}%` }}
    >
      <span aria-hidden="true" className="absolute size-9 animate-halo rounded-full bg-ink/25" />
      <span
        aria-hidden="true"
        // Concentric white-ink-white, so the ring is legible whether it lands
        // on paper-white or on a dark button.
        className="size-9 rounded-full border-2 border-ink shadow-[0_0_0_2px_rgb(255_255_255/0.92),inset_0_0_0_2px_rgb(255_255_255/0.92)]"
      />
      <span
        className={`absolute rounded-sm bg-ink px-2 py-1 text-2xs font-medium whitespace-nowrap text-surface shadow-float ${align} ${
          above ? "bottom-full mb-1.5" : "top-full mt-1.5"
        }`}
      >
        {mark.label}
      </span>
    </span>
  );
}
