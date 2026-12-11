import { describe, expect, it } from "vitest";
import { isLocatingQuestion, stripLocatingFrame } from "../../src/modules/retrieval/query.js";

/**
 * The promise: a question asking *where* something is searches for the thing,
 * not for the asking. And a question that is not one of those is never
 * touched — the cost of a wrong strip is a search for the wrong topic, which
 * is worse than the recall it was trying to buy.
 */
describe("locating frames", () => {
  it("leaves the topic behind", () => {
    const cases: Array<[string, string]> = [
      ["Which document covers payment terms?", "payment terms"],
      ["Which of my documents talks about temperature?", "temperature"],
      ["which file mentions autoclaving", "autoclaving"],
      ["What document describes the notice period?", "the notice period"],
      ["Which pdf contains the mileage rate?", "the mileage rate"],
      ["Where is the fire assembly point?", "the fire assembly point"],
      ["Where does it say anything about overtime?", "anything about overtime"],
      ["Where can I find the refund policy?", "the refund policy"],
      ["Which document should I read for expenses?", "expenses"],
      ["Does any of my documents mention parental leave?", "parental leave"],
      ["Find me the document about supplier disputes", "supplier disputes"],
      ["In which report is the late payment interest?", "the late payment interest"],
    ];
    for (const [question, topic] of cases) {
      expect(stripLocatingFrame(question), question).toBe(topic);
    }
  });

  it("leaves an ordinary question alone", () => {
    // The adversarial half. Each of these contains a word the frames look for,
    // and none of them is asking where something is.
    const untouched = [
      "What is the late payment interest rate?",
      "Which limits apply, and who approves them?",
      "What does the document retention policy say?",
      "Summarise the main points",
      "How many documents do I need to keep?",
      "Which of the two limits is higher?",
      "What file formats can I upload?",
      "Where the contract is silent, what applies?",
      "Does the handbook mention parental leave?",
      "whichever document applies, what is the notice period",
    ];
    for (const question of untouched) {
      expect(stripLocatingFrame(question), question).toBe(question);
      expect(isLocatingQuestion(question), question).toBe(false);
    }
  });

  it("keeps the question when stripping would leave nothing to search for", () => {
    // "which document mentions" with no topic: the frame is the whole
    // question, and an empty query retrieves nothing, so a refusal would
    // replace a weak-but-real search.
    for (const question of [
      "Which document mentions?",
      "Where is it?",
      "which file covers ...",
      "Which document covers a?",
    ]) {
      expect(stripLocatingFrame(question), question).toBe(question);
    }
  });

  it("is idempotent", () => {
    // The stripped topic must not itself look like a frame, or a second pass
    // anywhere in the pipeline would eat the topic.
    const once = stripLocatingFrame("Which document covers payment terms?");
    expect(stripLocatingFrame(once)).toBe(once);
  });

  it("handles the whole question being whitespace or punctuation", () => {
    expect(stripLocatingFrame("   ")).toBe("   ");
    expect(stripLocatingFrame("?")).toBe("?");
  });
});
