import { describe, expect, it } from "vitest";
import { fuseTopK, reciprocalRankFusion, RRF_K } from "../../src/modules/retrieval/fusion.js";
import { resolveCitations, stripCitationMarkers } from "../../src/modules/chat/citations.js";
import type { RetrievedPassage } from "../../src/modules/retrieval/retrieve.js";

const id = (value: string) => ({ id: value });

describe("reciprocalRankFusion", () => {
  it("ranks a chunk both retrievers found above one that only tops a single list", () => {
    const fused = reciprocalRankFusion({
      vector: { items: [id("a"), id("b")] },
      lexical: { items: [id("c"), id("a")] },
    });

    // "a" is 1st and 2nd; "c" is 1st in one list only.
    expect(fused[0]?.id).toBe("a");
    expect(fused[0]?.ranks).toEqual({ vector: 1, lexical: 2 });
  });

  it("scores by rank, not by the retriever's own numbers", () => {
    const fused = reciprocalRankFusion({ vector: { items: [id("x")] } });
    expect(fused[0]?.score).toBeCloseTo(1 / (RRF_K + 1), 10);
  });

  it("applies per-retriever weights", () => {
    const fused = reciprocalRankFusion({
      vector: { items: [id("a")], weight: 1 },
      lexical: { items: [id("b")], weight: 0.5 },
    });
    expect(fused[0]?.id).toBe("a");
    expect(fused[1]?.id).toBe("b");
    expect(fused[0]?.score).toBeCloseTo(2 * (fused[1]?.score ?? 0), 10);
  });

  it("is deterministic when scores tie", () => {
    // Reproducing an answer requires a stable passage order.
    const first = reciprocalRankFusion({ vector: { items: [id("b"), id("a")] } });
    const second = reciprocalRankFusion({ vector: { items: [id("b"), id("a")] } });
    expect(first.map((r) => r.id)).toEqual(second.map((r) => r.id));

    const tied = reciprocalRankFusion({
      vector: { items: [id("z")] },
      lexical: { items: [id("a")] },
    });
    expect(tied.map((r) => r.id)).toEqual(["a", "z"]);
  });

  it("returns nothing for empty lists", () => {
    expect(reciprocalRankFusion({ vector: { items: [] }, lexical: { items: [] } })).toEqual([]);
  });
});

/* ── citations ─────────────────────────────────────────────────────────────── */

const passage = (ref: string, overrides: Partial<RetrievedPassage> = {}): RetrievedPassage => ({
  ref,
  chunkId: `chunk-${ref}`,
  documentId: `doc-${ref}`,
  documentTitle: `Document ${ref}`,
  versionId: `version-${ref}`,
  versionNo: 1,
  ordinal: 0,
  kind: "prose",
  pageFrom: 12,
  pageTo: 12,
  headingPath: null,
  excerpt: "…",
  score: 0.7,
  context: { before: null, after: null },
  ranks: {},
  ...overrides,
});

describe("fuseTopK", () => {
  const lists = {
    vector: {
      items: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }],
      weight: 1,
    },
    lexical: {
      items: [{ id: "c" }, { id: "e" }, { id: "f" }, { id: "a" }],
      weight: 0.85,
    },
  };

  it("matches a full fuse-then-slice for every limit", () => {
    // The equivalence that justifies replacing the sort with a bounded heap.
    // Asserted for every limit rather than spot-checked, because an off-by-one
    // in heap selection shows up at exactly one k.
    const full = reciprocalRankFusion(lists);
    for (let limit = 0; limit <= full.length + 3; limit++) {
      expect(fuseTopK(lists, limit), `limit ${limit}`).toEqual(full.slice(0, limit));
    }
  });

  it("is deterministic when scores tie", () => {
    // Two documents at identical rank in a single list score identically. The
    // comparator breaks the tie on id, so the answer is reproducible — which
    // an answer that will be audited has to be.
    const tied = { only: { items: [{ id: "z" }, { id: "y" }], weight: 1 } };
    expect(fuseTopK(tied, 2).map((r) => r.id)).toEqual(
      reciprocalRankFusion(tied).map((r) => r.id),
    );
    expect(fuseTopK(tied, 1)).toEqual(fuseTopK(tied, 1));
  });

  it("carries per-retriever ranks through selection", () => {
    // The gate reads `ranks.lexical` to decide a rescue, so losing it in the
    // heap would silently disable the lexical rescue path.
    const top = fuseTopK(lists, 3);
    const c = top.find((r) => r.id === "c");
    expect(c?.ranks).toEqual({ vector: 3, lexical: 1 });
  });

  it("honours k = 0 and an empty input", () => {
    expect(fuseTopK(lists, 0)).toEqual([]);
    expect(fuseTopK({ vector: { items: [] } }, 5)).toEqual([]);
  });
});

describe("resolveCitations", () => {
  const passages = [passage("S1"), passage("S2"), passage("S3")];

  it("resolves markers in order of first appearance", () => {
    const { citations } = resolveCitations("Leave is 18 weeks [S2]. Notice is 4 weeks [S1].", passages);
    expect(citations.map((c) => c.ref)).toEqual(["S2", "S1"]);
    expect(citations[0]?.chunkId).toBe("chunk-S2");
    expect(citations[0]?.pageFrom).toBe(12);
  });

  it("parses comma-separated and adjacent markers", () => {
    expect(resolveCitations("Both say so [S1, S2].", passages).citations.map((c) => c.ref)).toEqual([
      "S1",
      "S2",
    ]);
    expect(resolveCitations("Both say so [S1][S3].", passages).citations.map((c) => c.ref)).toEqual([
      "S1",
      "S3",
    ]);
  });

  it("deduplicates a ref cited more than once", () => {
    const { citations } = resolveCitations("First [S1]. Second [S1].", passages);
    expect(citations).toHaveLength(1);
  });

  it("drops a ref that was never supplied and reports it", () => {
    // The important half: a citation the user cannot check must not be shown
    // as if they could.
    const { citations, unknownRefs } = resolveCitations("Confident claim [S9].", passages);
    expect(citations).toEqual([]);
    expect(unknownRefs).toEqual(["S9"]);
  });

  it("flags a long answer that cites nothing", () => {
    const answer =
      "The retention period is seven years and applies to all customer records, " +
      "including those held by subprocessors, with no exceptions for archived data.";
    expect(resolveCitations(answer, passages).uncited).toBe(true);
  });

  it("does not flag a refusal as uncited", () => {
    const refusal =
      "I could not find anything about that in your documents. Nothing in them matched " +
      "closely enough for me to answer without guessing, so I would rather not try.";
    expect(resolveCitations(refusal, passages).uncited).toBe(false);
  });

  it("is case-insensitive about the ref", () => {
    expect(resolveCitations("Claim [s1].", passages).citations).toHaveLength(1);
  });
});

describe("stripCitationMarkers", () => {
  it("removes markers and tidies the punctuation", () => {
    expect(stripCitationMarkers("Leave is 18 weeks [S2]. Notice is 4 weeks [S1].")).toBe(
      "Leave is 18 weeks. Notice is 4 weeks.",
    );
  });

  it("leaves text without markers alone", () => {
    expect(stripCitationMarkers("No markers here.")).toBe("No markers here.");
  });
});
