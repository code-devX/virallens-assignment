import { describe, expect, it } from "vitest";
import { needsRewrite } from "../../src/modules/chat/follow-up.js";

describe("needsRewrite", () => {
  it("skips the rewrite for a question that names its own subject", () => {
    expect(needsRewrite("What is the notice period for contractors?")).toBe(false);
    expect(needsRewrite("How many days of annual leave do new employees get?")).toBe(false);
    expect(needsRewrite("Which clause covers termination for convenience in the supplier agreement?")).toBe(false);
  });

  it("rewrites a question that points back with a pronoun or determiner", () => {
    expect(needsRewrite("What is the deadline for submitting it to finance?")).toBe(true);
    expect(needsRewrite("Who approves those expenses above the limit?")).toBe(true);
    expect(needsRewrite("Does their contract include a non-compete clause?")).toBe(true);
  });

  it("rewrites an ordinal or comparative reference", () => {
    expect(needsRewrite("Tell me about the second one in more detail")).toBe(true);
    expect(needsRewrite("How does the latter differ from the policy we discussed?")).toBe(true);
  });

  it("rewrites short fragments, which cannot stand alone", () => {
    expect(needsRewrite("Why?")).toBe(true);
    expect(needsRewrite("For managers?")).toBe(true);
    expect(needsRewrite("And the penalty")).toBe(true);
    expect(needsRewrite("")).toBe(true);
  });

  it("rewrites a continuation, even when the rest is concrete", () => {
    expect(needsRewrite("And what is the notice period for contractors?")).toBe(true);
    expect(needsRewrite("What about the notice period for contractors?")).toBe(true);
    expect(needsRewrite("How about part-time staff on fixed contracts?")).toBe(true);
  });

  it("treats curly apostrophes like straight ones", () => {
    expect(needsRewrite("What’s its renewal date under the agreement?")).toBe(true);
  });

  it("is not fooled by a referring word inside a longer word", () => {
    // "item", "therefore", "others'" substrings must not match "it", "there".
    expect(needsRewrite("Which items are excluded from the warranty coverage terms?")).toBe(false);
  });
});
