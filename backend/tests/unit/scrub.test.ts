import { describe, expect, it } from "vitest";
import { createScrubber } from "../../src/modules/chat/scrub.js";
import { stripPromptScaffolding } from "../../src/modules/chat/citations.js";

/** Run a whole answer through the filter in fixed-size chunks. */
function stream(text: string, size: number): string {
  const scrubber = createScrubber();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += scrubber.push(text.slice(i, i + size));
  return out + scrubber.flush();
}

/**
 * The promise: whatever the model writes, the reader never sees the prompt's
 * own tags — and every character of the actual answer survives.
 *
 * The second half is the one that could silently break something, so every
 * case checks it. A filter that eats answer text is far worse than the
 * cosmetic defect it was added for.
 */
describe("streaming scrubber", () => {
  it("passes an ordinary answer through unchanged, at every chunk size", () => {
    const answer =
      "The primary fire assembly point is the north car park [S1].\n\n" +
      "- Wardens wear hi-vis vests [S2]\n- Sweep each floor before leaving [S2]\n\n" +
      "| Category | Limit |\n| --- | --- |\n| Travel | 2000 |\n";
    for (const size of [1, 2, 3, 7, 13, 64, 4096]) {
      expect(stream(answer, size), `chunk size ${size}`).toBe(answer);
    }
  });

  it("removes a leaked element, however the chunks fall", () => {
    // The real observed failure: a correct answer with a <matches> element
    // appended. Chunk size 1 is the adversarial case — every tag arrives one
    // character at a time, so the filter must decide incrementally.
    const leaked = "The assembly point is the north car park [S1].\n\n<matches>\nFire safety\n</matches>";
    for (const size of [1, 2, 5, 11, 4096]) {
      const out = stream(leaked, size);
      expect(out, `chunk size ${size}`).not.toContain("<matches>");
      expect(out, `chunk size ${size}`).not.toContain("</matches>");
      expect(out, `chunk size ${size}`).toContain("north car park [S1]");
    }
  });

  it("removes every element name the prompt uses, open, close and self-closing", () => {
    const cases = [
      '<source ref="S1" document="Handbook">',
      "</source>",
      "<sources>",
      "</sources>",
      '<context position="before">',
      '<document title="Handbook" version="2"/>',
      "<MATCHES>",
    ];
    for (const tag of cases) {
      for (const size of [1, 3, 4096]) {
        expect(stream(`before ${tag} after`, size), `${tag} @ ${size}`).toBe("before  after");
      }
    }
  });

  it("leaves angle brackets that are part of the answer", () => {
    // The cost of a careless filter. Each of these is text a document could
    // genuinely contain, and losing it would corrupt a quoted passage.
    const kept = [
      "Reject any value < 10 or > 90 [S1].",
      "The element is written <thead> in the specification [S2].",
      "Use <strong> rather than <b> [S1].",
      "a<b and b<c",
      "The <sourcemap> field is optional [S1].",
      "Compare 5<6<7.",
      "An unclosed <bracket at the very end",
    ];
    for (const text of kept) {
      for (const size of [1, 2, 6, 4096]) {
        expect(stream(text, size), `${text} @ ${size}`).toBe(text);
      }
    }
  });

  it("gives up holding rather than swallowing the rest of an answer", () => {
    // A `<` that never becomes a tag must not hold the stream. Without the
    // bound, "<s" followed by 10 kB of prose would hold all of it.
    const long = `<s${"o".repeat(400)} and then some ordinary prose`;
    expect(stream(long, 3)).toBe(long);
  });

  it("releases a partial tag left at the end of the stream", () => {
    // Better to show "<mat" than to lose it: the stream has ended, so nothing
    // more is coming to complete it.
    expect(stream("The answer [S1]. <mat", 2)).toBe("The answer [S1]. <mat");
  });
});

describe("stored-answer scaffolding strip", () => {
  it("removes a leaked element and its contents", () => {
    const leaked = "The assembly point is the north car park [S1].\n\n<matches>\nFire safety\n</matches>";
    expect(stripPromptScaffolding(leaked)).toBe(
      "The assembly point is the north car park [S1].",
    );
  });

  it("keeps the answer's own angle brackets", () => {
    const text = "Reject any value < 10 [S1]. The <thead> element is required [S2].";
    expect(stripPromptScaffolding(text)).toBe(text);
  });

  it("leaves a clean answer byte-identical apart from surrounding blank space", () => {
    const text = "Mileage is 45 pence per mile [S1].\n\n- First 10,000 miles [S1]";
    expect(stripPromptScaffolding(text)).toBe(text);
  });
});
