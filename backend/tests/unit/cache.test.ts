import { describe, expect, it } from "vitest";
import { decodeVector, encodeVector } from "../../src/cache/codec.js";
import {
  answerKey,
  canonicalQuestion,
  normalizeQuestion,
  queryEmbeddingKey,
  retrievalKey,
} from "../../src/cache/keys.js";

/**
 * The cache's contract, tested against what it promises rather than how it
 * works. Two promises matter most and have a test each below:
 *
 *   · a cache entry can never be *served* once the documents behind it
 *     change — which here means the key must change;
 *   · no question text is ever written into a key.
 */

describe("vector codec", () => {
  const vector = Array.from({ length: 768 }, (_, i) => Math.sin(i) / 2);

  it("round-trips a vector within float32 precision", () => {
    const revived = decodeVector(encodeVector(vector), 768);
    expect(revived).not.toBeNull();
    for (let i = 0; i < vector.length; i++) {
      expect(revived?.[i]).toBeCloseTo(vector[i] as number, 6);
    }
  });

  it("is compact enough to be worth a round trip", () => {
    // float32 + base64: 4 bytes a dimension, then 4/3 for the encoding.
    expect(encodeVector(vector).length).toBeLessThan(768 * 4 * 1.4);
  });

  it("refuses to encode a non-finite value rather than storing a corrupt vector", () => {
    expect(() => encodeVector([1, Number.NaN, 3])).toThrow(/non-finite/);
    expect(() => encodeVector([1, Number.POSITIVE_INFINITY])).toThrow(/non-finite/);
  });

  it("reads a vector of the wrong width as a miss, not as data", () => {
    // The failure this prevents is silent: a 512-wide vector used against a
    // 768-dimension index produces meaningless similarity scores and throws
    // nothing.
    expect(decodeVector(encodeVector(vector), 512)).toBeNull();
    expect(decodeVector(encodeVector(vector.slice(0, 100)), 768)).toBeNull();
  });

  it("reads malformed base64 as a miss", () => {
    expect(decodeVector("not base64 at all!!", 768)).toBeNull();
    expect(decodeVector("", 768)).toBeNull();
  });

  it("decodes from an unaligned buffer", () => {
    // Buffer.from(base64) carries no alignment guarantee, and a Float32Array
    // view onto an odd byte offset throws. Three widths, so at least one lands
    // on an offset that is not a multiple of four.
    for (const dim of [63, 64, 65]) {
      const some = Array.from({ length: dim }, (_, i) => i / dim);
      expect(decodeVector(encodeVector(some), dim)).toHaveLength(dim);
    }
  });
});

describe("question normalisation", () => {
  it("treats wording that differs only in case, spacing or punctuation as one question", () => {
    const forms = [
      "What are the notice periods?",
      "what are the notice periods",
      "  What  are the NOTICE periods? ",
      "What are the notice periods!!",
    ];
    const normalized = new Set(forms.map(normalizeQuestion));
    expect(normalized.size).toBe(1);
  });

  it("keeps questions that mean different things apart", () => {
    // The adversarial case: one word apart, opposite meaning. Serving one
    // question's answer for another is the failure the product refuses.
    const pairs: Array<[string, string]> = [
      ["notice period for employees", "notice period for employers"],
      ["what is the limit", "what is not the limit"],
      ["can I expense travel", "can I expense travel abroad"],
      ["clause 7.3", "clause 7.4"],
    ];
    for (const [a, b] of pairs) {
      expect(normalizeQuestion(a)).not.toBe(normalizeQuestion(b));
    }
  });

  it("normalises unicode so two spellings of one character agree", () => {
    expect(normalizeQuestion("ﬁle limit")).toBe(normalizeQuestion("file limit"));
  });
});

/**
 * `canonicalQuestion` is what decides that two differently-typed questions
 * share a cached ranking and answer, so it is the one function in the cache
 * that can produce a wrong answer rather than a slow one. These tests are
 * written as two lists: wordings that must merge, and wordings that must not.
 *
 * The second list is taken from `bench/question-similarity.ts`, where the
 * same pairs were measured against the embedding model. Every one of them
 * scores high enough that a semantic cache would have merged it — the worst
 * offender, "up to 5,000" against "above 5,000", scores 0.95 — which is why
 * the decision here is lexical.
 */
describe("question canonicalisation", () => {
  it("merges wordings that differ only by the question's frame", () => {
    const groups: string[][] = [
      [
        "What is the annual leave allowance?",
        "what is the annual leave allowance",
        "Annual leave allowance?",
        "annual leave allowance",
        "Tell me the annual leave allowance.",
        "What's the annual leave allowance??",
      ],
      ["Which document covers fire safety?", "document covers fire safety"],
      ["What is the mileage rate?", "mileage rate", "Please show me the mileage rate"],
    ];
    for (const forms of groups) {
      expect(new Set(forms.map(canonicalQuestion)).size).toBe(1);
    }
  });

  it("never merges two questions whose answers differ", () => {
    // Each pair is [why it is dangerous, question, the other question].
    const pairs: Array<[string, string, string]> = [
      ["figure", "Who approves a 2,000 GBP expense?", "Who approves a 20,000 GBP expense?"],
      ["figure", "What happens to a claim over 30 days old?", "What happens to a claim over 90 days old?"],
      ["entity", "What is the leave policy for managers?", "What is the leave policy for interns?"],
      ["entity", "What is the notice period for resignation?", "What is the notice period for termination?"],
      ["entity", "How many days of annual leave?", "How many days of sick leave?"],
      ["entity", "What is the mileage rate for the first 10,000 miles?", "What is the mileage rate after 10,000 miles?"],
      ["polarity", "Which documents mention fire safety?", "Which documents do not mention fire safety?"],
      ["polarity", "Is remote work allowed?", "Is remote work prohibited?"],
      ["scope", "What is the hotel cap in London?", "What is the hotel cap outside London?"],
      ["scope", "Who approves purchases up to 5,000 GBP?", "Who approves purchases above 5,000 GBP?"],
      ["direction", "What is the travel time from London to Paris?", "What is the travel time from Paris to London?"],
      ["modality", "Who must approve this?", "Who may approve this?"],
      ["quantifier", "Does every employee get this?", "Does any employee get this?"],
    ];
    for (const [reason, a, b] of pairs) {
      expect(canonicalQuestion(a), `${reason}: ${a} / ${b}`).not.toBe(canonicalQuestion(b));
    }
  });

  it("expands contractions so a lost apostrophe cannot drop a negation", () => {
    expect(canonicalQuestion("What's the limit?")).toBe(canonicalQuestion("what is the limit"));
    expect(canonicalQuestion("Abhinav's role")).toBe(canonicalQuestion("abhinav role"));
    // The one that matters: "doesn't" must not canonicalise onto "does".
    for (const [a, b] of [
      ["does this apply to contractors", "doesn't this apply to contractors"],
      ["can I expense this", "can't I expense this"],
      ["is it covered", "isn't it covered"],
      ["will the policy change", "won't the policy change"],
    ] as Array<[string, string]>) {
      expect(canonicalQuestion(a), `${a} / ${b}`).not.toBe(canonicalQuestion(b));
      expect(canonicalQuestion(b)).toContain("not");
    }
    // A plural with no apostrophe is left alone.
    expect(canonicalQuestion("rates in the 1990s")).toContain("1990s");
  });

  it("keeps word order, so a reordered question is a different question", () => {
    expect(canonicalQuestion("does Alice report to Bob")).not.toBe(
      canonicalQuestion("does Bob report to Alice"),
    );
  });

  it("falls back to the normalised text when a question is all function words", () => {
    // "what is it" would otherwise canonicalise to the empty string and
    // collide with every other contentless question.
    expect(canonicalQuestion("what is it?")).toBe("what is it");
    expect(canonicalQuestion("what is it?")).not.toBe(canonicalQuestion("who are you?"));
  });

  it("is idempotent", () => {
    for (const q of ["What is the annual leave allowance?", "what is it", "", "   "]) {
      expect(canonicalQuestion(canonicalQuestion(q))).toBe(canonicalQuestion(q));
    }
  });
});

describe("cache keys", () => {
  const base = {
    userId: "11111111-1111-1111-1111-111111111111",
    embeddingIdentity: "nvidia:nemotron-3.5-embed-1b",
    corpusFingerprint: "abc123",
    question: "what is the equipment spending limit",
    scope: null,
    topK: 8,
    minScore: 0.2,
  };

  it("never writes question text into a key", () => {
    // A key is listable: `KEYS *` on a shared Redis would otherwise read out
    // everything anyone had asked.
    const secret = "what is Dana's severance package";
    const keys = [
      queryEmbeddingKey({ ...base, question: secret }),
      retrievalKey({ ...base, question: secret }),
      answerKey({
        userId: base.userId,
        corpusFingerprint: base.corpusFingerprint,
        question: secret,
        passageIds: ["p1"],
        generationModel: "m",
        systemPrompt: "s",
        // The transcript is user content too, and it is now in this key.
        priorTurns: [{ role: "assistant", content: `The answer is: ${secret}` }],
      }),
    ];
    for (const key of keys) {
      expect(key.toLowerCase()).not.toContain("severance");
      expect(key.toLowerCase()).not.toContain("dana");
    }
  });

  it("gives a changed corpus a different ranking key", () => {
    // This is the whole invalidation mechanism: replacing, renaming or
    // deleting a document changes the fingerprint, so the previous ranking
    // becomes unaddressable rather than merely out of date.
    expect(retrievalKey({ ...base, corpusFingerprint: "after" })).not.toBe(
      retrievalKey({ ...base, corpusFingerprint: "before" }),
    );
  });

  it("treats a reordered scope as the same search", () => {
    const a = retrievalKey({ ...base, scope: ["doc-a", "doc-b"] });
    const b = retrievalKey({ ...base, scope: ["doc-b", "doc-a"] });
    expect(a).toBe(b);
  });

  it("separates a narrowed search from a search over everything", () => {
    expect(retrievalKey({ ...base, scope: ["doc-a"] })).not.toBe(
      retrievalKey({ ...base, scope: null }),
    );
    expect(retrievalKey({ ...base, scope: ["doc-a"] })).not.toBe(
      retrievalKey({ ...base, scope: ["doc-a", "doc-b"] }),
    );
  });

  it("separates one user's entries from another's", () => {
    expect(retrievalKey({ ...base, userId: "other" })).not.toBe(retrievalKey(base));
    expect(queryEmbeddingKey({ ...base, userId: "other" })).not.toBe(queryEmbeddingKey(base));
  });

  it("retires rankings when the gate is retuned", () => {
    // Both numbers decide what survives the confidence gate, so a ranking
    // produced under the old ones is not the ranking this deployment would
    // produce now.
    expect(retrievalKey({ ...base, minScore: 0.3 })).not.toBe(retrievalKey(base));
    expect(retrievalKey({ ...base, topK: 4 })).not.toBe(retrievalKey(base));
  });

  it("keys an embedding on the model, and not on the corpus", () => {
    // An embedding is a pure function of (text, model): a document change
    // cannot invalidate it, and two models' vectors are not comparable.
    expect(queryEmbeddingKey({ ...base, embeddingIdentity: "other:model" })).not.toBe(
      queryEmbeddingKey(base),
    );
    // That a document change cannot invalidate it is enforced by the
    // signature rather than by a test: `queryEmbeddingKey` has no corpus
    // parameter to pass one to.
  });

  it("distinguishes wordings that the ranking cache would merge", () => {
    // The embedding is of exactly these characters, so it is keyed on the raw
    // text even though the ranking above it is keyed on the normalised form.
    expect(queryEmbeddingKey({ ...base, question: "Notice period?" })).not.toBe(
      queryEmbeddingKey({ ...base, question: "notice period" }),
    );
  });

  describe("answer key", () => {
    const answer = {
      userId: base.userId,
      corpusFingerprint: base.corpusFingerprint,
      question: base.question,
      passageIds: ["p1", "p2", "p3"],
      generationModel: "nvidia:nemotron-3.5-bolt-e4b",
      systemPrompt: "rules v1",
      priorTurns: [] as { role: "user" | "assistant"; content: string }[],
    };

    it("retires every stored answer when the system prompt changes", () => {
      // The prompt is the specification — the rules about citing and refusing
      // live in it — so editing it must retire answers written under the old
      // rules without anyone having to remember.
      expect(answerKey({ ...answer, systemPrompt: "rules v2" })).not.toBe(answerKey(answer));
    });

    it("retires stored answers when the model changes", () => {
      expect(answerKey({ ...answer, generationModel: "other" })).not.toBe(answerKey(answer));
    });

    it("treats a different evidence set as a different answer", () => {
      expect(answerKey({ ...answer, passageIds: ["p1", "p2"] })).not.toBe(answerKey(answer));
      // Reordered, not merely different: the refs ([S1], [S2]) are positional,
      // so the same passages in another order are a different prompt.
      expect(answerKey({ ...answer, passageIds: ["p2", "p1", "p3"] })).not.toBe(
        answerKey(answer),
      );
    });

    it("reuses an answer across trivial rewordings of the question", () => {
      expect(answerKey({ ...answer, question: "What is the equipment spending limit?" })).toBe(
        answerKey(answer),
      );
    });

    /**
     * The transcript is part of what the answer is an answer to. These tests
     * exist because the first version of this key left it out and instead
     * refused to cache any turn but the first — which disabled reuse for most
     * real conversations rather than making it correct.
     */
    describe("the conversation it was asked in", () => {
      const turns = (...pairs: string[]): { role: "user" | "assistant"; content: string }[] =>
        pairs.map((content, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content }));

      it("reuses an answer when the same thread is replayed", () => {
        const a = turns("what is the hotel cap?", "180 GBP in London.");
        const b = turns("what is the hotel cap?", "180 GBP in London.");
        expect(answerKey({ ...answer, priorTurns: a })).toBe(
          answerKey({ ...answer, priorTurns: b }),
        );
      });

      it("never reuses an answer across different conversations", () => {
        // The same question after a different exchange is a different
        // question: "and outside London?" depends on what came before it.
        expect(
          answerKey({ ...answer, priorTurns: turns("hotel cap?", "180 GBP.") }),
        ).not.toBe(answerKey({ ...answer, priorTurns: turns("equipment cap?", "1500 GBP.") }));
      });

      it("distinguishes the first turn from the same question later in a thread", () => {
        expect(answerKey({ ...answer, priorTurns: [] })).not.toBe(
          answerKey({ ...answer, priorTurns: turns("hotel cap?", "180 GBP.") }),
        );
      });

      it("distinguishes who said what", () => {
        expect(
          answerKey({ ...answer, priorTurns: [{ role: "user", content: "x" }] }),
        ).not.toBe(answerKey({ ...answer, priorTurns: [{ role: "assistant", content: "x" }] }));
      });

      it("cannot collide by running two turns together", () => {
        expect(
          answerKey({ ...answer, priorTurns: turns("ab", "c") }),
        ).not.toBe(answerKey({ ...answer, priorTurns: turns("a", "bc") }));
      });
    });
  });

  it("cannot collide by running two key parts together", () => {
    // Every part is NUL-terminated before hashing, so "ab" + "c" and
    // "a" + "bc" cannot produce one key.
    expect(retrievalKey({ ...base, corpusFingerprint: "ab", question: "c" })).not.toBe(
      retrievalKey({ ...base, corpusFingerprint: "a", question: "bc" }),
    );
  });
});
