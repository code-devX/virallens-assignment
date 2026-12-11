/**
 * A/B one prompt rule against the failure mode that produced it.
 *
 * Observed once in the live app: asked who approves 2,000 GBP, with a passage
 * saying "above 1,200 GBP requires a department head", the model answered
 * that the passages did not state it. It is right most of the time, so a
 * single run proves nothing — hence N repeats of each arm.
 *
 * ── Result, and why the rule is not in the prompt ─────────────────────────
 *
 * The rule below makes the product worse, and this file is kept so that the
 * next person to have the same idea can see that in one command:
 *
 *   current prompt        32/32 correct, 481 ms average
 *   with threshold rule   25/32 correct, 605 ms average
 *
 * All seven losses are on the case the rule was written for. Telling the
 * model to "name the threshold you used" turned a one-line answer into an
 * explanation of the bands, and somewhere in explaining them it talked
 * itself into reporting that no band applied.
 *
 * Two things worth keeping from it. The single live failure was a rare flake,
 * not a reproducible defect — eight runs of the real prompt get it right
 * every time. And a prompt rule that reads as obviously helpful can be
 * straightforwardly harmful, which is only visible if you measure it.
 */
import { ANSWER_SYSTEM_PROMPT, buildAnswerPrompt } from "../src/modules/chat/prompts.js";
import type { RetrievedPassage } from "../src/modules/retrieval/retrieve.js";

const BASE = process.env.NVIDIA_BASE_URL ?? "https://integrate.api.nvidia.com/v1";
const KEY = process.env.NVIDIA_API_KEY ?? "";
const MODEL = process.env.NVIDIA_ANSWER_MODEL ?? "nvidia/nemotron-3.5-bolt-e4b";
const RUNS = Number(process.env.RUNS ?? 8);

const RULE =
  "\n10. A passage that states a threshold, band or tier answers a question about a specific " +
  "figure. If it says a limit applies above an amount, apply it to the amount asked about and " +
  "say so, naming the threshold you used. Only report that the passages do not cover it when no " +
  "band in them contains the figure.";

function passage(ref: string, title: string, heading: string, text: string): RetrievedPassage {
  return {
    ref, chunkId: ref, documentId: title, documentTitle: title, versionId: "v", versionNo: 1,
    ordinal: 0, kind: "prose", pageFrom: null, pageTo: null, headingPath: heading,
    excerpt: text, score: 0.5, context: { before: null, after: null }, ranks: {},
  };
}

const SIX: RetrievedPassage[] = [
  passage("S1", "Travel expenses", "Travel and Expenses > Approval thresholds",
    "Any single expense above 1,200 GBP requires sign-off from a department head. Expenses between 250 GBP and 1,200 GBP require line manager approval."),
  passage("S2", "Procurement policy", "Procurement Policy > Approval thresholds",
    "Purchases up to 5,000 GBP are approved by the department head. Above 5,000 GBP the finance director must approve, and above 50,000 GBP the board must approve."),
  passage("S3", "Travel expenses", "Travel and Expenses > Accommodation",
    "Hotel spend is capped at 180 GBP per night in London and 120 GBP elsewhere. Anything above the cap needs written approval before booking."),
  passage("S4", "Employee handbook", "Employee Handbook > Expenses",
    "Expense claims must be submitted within 30 days. Claims are approved by the claimant's line manager."),
  passage("S5", "Travel expenses", "Travel and Expenses > Mileage",
    "Mileage is reimbursed at 45 pence per mile for the first 10,000 miles, and 25 pence thereafter."),
  passage("S6", "Procurement policy", "Procurement Policy > Purchase orders",
    "Every purchase above 500 GBP requires a purchase order raised before the commitment is made."),
];

interface Probe {
  name: string;
  question: string;
  passages: RetrievedPassage[];
  ok: (a: string) => boolean;
}

const lower = (a: string) => a.toLowerCase();
const PROBES: Probe[] = [
  {
    name: "2,000 GBP → department head",
    question: "Who approves an expense of 2,000 GBP?",
    passages: SIX,
    ok: (a) => lower(a).includes("department head") && !/do(es)? not state|not stated|could not find/i.test(a),
  },
  {
    name: "600 GBP → line manager",
    question: "Who signs off an expense of 600 GBP?",
    passages: SIX,
    ok: (a) => lower(a).includes("line manager"),
  },
  {
    name: "60,000 GBP purchase → board",
    question: "Who has to approve a purchase of 60,000 GBP?",
    passages: SIX,
    ok: (a) => lower(a).includes("board"),
  },
  {
    // The guard: a figure no band covers must still be refused, or the new
    // rule has bought threshold reasoning at the price of guessing.
    name: "refuses a figure no band covers",
    question: "Who approves taking on a new employee?",
    passages: SIX,
    ok: (a) => /do(es)? not|cannot|could not|no passage|not covered|not state/i.test(a),
  },
];

async function one(system: string, probe: Probe): Promise<{ ok: boolean; ms: number }> {
  const started = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: buildAnswerPrompt({ question: probe.question, passages: probe.passages, matches: [], history: [] }) },
      ],
      temperature: 0,
      max_tokens: 700,
    }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
  const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  return { ok: probe.ok(body.choices[0]?.message.content ?? ""), ms: Date.now() - started };
}

for (const [label, system] of [
  ["current prompt", ANSWER_SYSTEM_PROMPT],
  ["with threshold rule", ANSWER_SYSTEM_PROMPT + RULE],
] as const) {
  console.log(`\n${label}`);
  let totalOk = 0;
  let totalRuns = 0;
  let totalMs = 0;
  for (const probe of PROBES) {
    let ok = 0;
    let ms = 0;
    for (let i = 0; i < RUNS; i++) {
      const r = await one(system, probe);
      if (r.ok) ok += 1;
      ms += r.ms;
    }
    totalOk += ok;
    totalRuns += RUNS;
    totalMs += ms;
    console.log(`  ${String(ok).padStart(2)}/${RUNS}  ${Math.round(ms / RUNS)}ms  ${probe.name}`);
  }
  console.log(`  → ${totalOk}/${totalRuns} correct, ${Math.round(totalMs / totalRuns)}ms average`);
}
