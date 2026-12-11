import { describe, expect, it } from "vitest";
import { chunkDocument, splitSentences, splitTable } from "../../src/modules/ingestion/chunk.js";
import type { ExtractedBlock } from "../../src/modules/ingestion/extract/index.js";
import { estimateTokens } from "../../src/util/tokens.js";

const heading = (text: string, level: number, page = 1): ExtractedBlock => ({
  type: "heading",
  text,
  level,
  pageFrom: page,
  pageTo: page,
});
const para = (text: string, page = 1): ExtractedBlock => ({
  type: "paragraph",
  text,
  pageFrom: page,
  pageTo: page,
});
const table = (text: string, page = 1): ExtractedBlock => ({
  type: "table",
  text,
  pageFrom: page,
  pageTo: page,
});

const options = { targetTokens: 120, overlapTokens: 20 };

/** Filler prose with enough tokens to force boundaries. */
const sentence = (n: number) =>
  `Section statement number ${n} describes the applicable operational requirement in detail.`;
const prose = (count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => sentence(from + i)).join(" ");

describe("chunkDocument", () => {
  it("prefixes every chunk with its heading breadcrumb", () => {
    const chunks = chunkDocument(
      [
        heading("Benefits", 1),
        heading("Leave", 2),
        heading("Parental", 3),
        para("Eligible employees receive 18 weeks of paid parental leave."),
      ],
      options,
    );

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.headingPath).toBe("Benefits › Leave › Parental");
    // The breadcrumb is in the embedded text, not just metadata: that is what
    // disambiguates "18 weeks" from any other 18 weeks in the document.
    expect(chunks[0]?.content.startsWith("Benefits › Leave › Parental")).toBe(true);
    expect(chunks[0]?.content).toContain("18 weeks");
  });

  it("starts a new chunk at a heading even when the budget is not spent", () => {
    const chunks = chunkDocument(
      [heading("Scope", 1), para("Short."), heading("Liability", 1), para("Also short.")],
      options,
    );

    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.headingPath).toBe("Scope");
    expect(chunks[1]?.headingPath).toBe("Liability");
    // Content must not bleed across the section boundary.
    expect(chunks[0]?.content).not.toContain("Also short");
  });

  it("pops deeper headings when a shallower one appears", () => {
    const chunks = chunkDocument(
      [
        heading("Part A", 1),
        heading("Detail", 3),
        para("First body paragraph here."),
        heading("Part B", 1),
        para("Second body paragraph here."),
      ],
      options,
    );

    expect(chunks[0]?.headingPath).toBe("Part A › Detail");
    // "Detail" must not survive into Part B.
    expect(chunks[1]?.headingPath).toBe("Part B");
  });

  it("keeps a table whole and as its own chunk", () => {
    const markdown = ["| Tier | Price |", "| --- | --- |", "| Basic | 10 |", "| Pro | 25 |"].join(
      "\n",
    );
    const chunks = chunkDocument(
      [heading("Pricing", 1), para("Prices are per seat per month."), table(markdown)],
      options,
    );

    const tableChunk = chunks.find((c) => c.kind === "table");
    expect(tableChunk).toBeDefined();
    // Header row and every data row stay together — a price without its tier
    // label reads as fact while being unidentifiable.
    expect(tableChunk?.content).toContain("| Tier | Price |");
    expect(tableChunk?.content).toContain("| Basic | 10 |");
    expect(tableChunk?.content).toContain("| Pro | 25 |");
    expect(tableChunk?.headingPath).toBe("Pricing");
    // Prose did not get merged into the table chunk.
    expect(tableChunk?.content).not.toContain("per seat");
  });

  it("respects the token budget", () => {
    const chunks = chunkDocument([heading("Long", 1), para(prose(40))], options);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      // Allow headroom for the breadcrumb and the sentence-aligned overlap.
      expect(chunk.contentTokens).toBeLessThanOrEqual(options.targetTokens * 1.6);
    }
  });

  it("overlaps consecutive prose chunks on a sentence boundary", () => {
    const chunks = chunkDocument([para(prose(30))], options);
    expect(chunks.length).toBeGreaterThan(1);

    const first = chunks[0]?.content ?? "";
    const second = chunks[1]?.content ?? "";
    const lastSentenceOfFirst = splitSentences(first).at(-1) ?? "";

    expect(lastSentenceOfFirst.length).toBeGreaterThan(0);
    // The overlap is a whole sentence, repeated verbatim.
    expect(second).toContain(lastSentenceOfFirst);
  });

  it("numbers chunks contiguously from zero", () => {
    const chunks = chunkDocument(
      [heading("A", 1), para(prose(20)), table("| a | b |\n| --- | --- |\n| 1 | 2 |")],
      options,
    );
    expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i));
  });

  it("carries page ranges through", () => {
    const chunks = chunkDocument(
      [heading("Report", 1, 4), para("Body text on page four.", 4), para("More on page five.", 5)],
      { targetTokens: 600, overlapTokens: 0 },
    );
    expect(chunks[0]?.pageFrom).toBe(4);
    expect(chunks[0]?.pageTo).toBe(5);
  });

  it("folds a stray one-liner into its neighbour instead of indexing it alone", () => {
    const chunks = chunkDocument(
      [heading("Notes", 1), para(prose(4)), para("Fig. 1")],
      { targetTokens: 400, overlapTokens: 0 },
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain("Fig. 1");
  });

  it("returns nothing for a document with no content blocks", () => {
    expect(chunkDocument([heading("Only a heading", 1)], options)).toEqual([]);
  });
});

describe("splitTable", () => {
  it("repeats the header in every piece", () => {
    const rows = Array.from({ length: 60 }, (_, i) => `| Item ${i} | Value ${i} | Note ${i} |`);
    const markdown = ["| Item | Value | Note |", "| --- | --- | --- |", ...rows].join("\n");

    const pieces = splitTable(markdown, 120);

    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.startsWith("| Item | Value | Note |")).toBe(true);
      expect(piece.split("\n")[1]).toBe("| --- | --- | --- |");
      expect(estimateTokens(piece)).toBeLessThanOrEqual(200);
    }
    // No row is lost or duplicated.
    const dataRows = pieces.flatMap((p) => p.split("\n").slice(2));
    expect(dataRows).toHaveLength(60);
    expect(new Set(dataRows).size).toBe(60);
  });

  it("leaves a table that already fits untouched", () => {
    const markdown = "| a | b |\n| --- | --- |\n| 1 | 2 |";
    expect(splitTable(markdown, 500)).toEqual([markdown]);
  });
});

describe("chunk overlap", () => {
  it("never carries overlap text across a heading boundary", () => {
    // The bug this guards against: the tail of the last chunk of section A was
    // prepended to the first chunk of section B, so a passage breadcrumbed
    // "Expenses" opened with a sentence about parental leave. A reader
    // following that citation lands in the wrong section of the document.
    const blocks: ExtractedBlock[] = [
      heading("Leave", 1),
      heading("Parental leave", 2),
      para("Eligible employees receive eighteen weeks of paid parental leave."),
      heading("Expenses", 1),
      para("Receipts must be submitted within thirty days of the expense."),
    ];

    const chunks = chunkDocument(blocks, options);
    const expenses = chunks.filter((c) => c.headingPath === "Expenses");

    expect(expenses.length).toBeGreaterThan(0);
    for (const chunk of expenses) {
      expect(chunk.content).not.toContain("parental leave");
    }
  });

  it("still overlaps consecutive chunks inside one section", () => {
    const blocks: ExtractedBlock[] = [
      heading("Operations", 1),
      ...Array.from({ length: 8 }, (_, i) => para(sentence(i))),
    ];

    const chunks = chunkDocument(blocks, options);
    expect(chunks.length).toBeGreaterThan(1);

    // Every chunk after the first repeats at least one sentence of its
    // predecessor, so an answer spanning a boundary still has a whole thought.
    const first = chunks[0];
    const second = chunks[1];
    expect(first && second).toBeTruthy();
    const firstSentences = splitSentences(first?.content ?? "");
    const lastOfFirst = firstSentences[firstSentences.length - 1] as string;
    expect(second?.content).toContain(lastOfFirst);
  });
});

describe("splitSentences", () => {
  it("splits on terminators followed by a capital", () => {
    expect(splitSentences("One thing happened. Another thing followed.")).toEqual([
      "One thing happened.",
      "Another thing followed.",
    ]);
  });

  it("does not split on short abbreviations", () => {
    // The failure mode this guards against is citing half a reference.
    expect(splitSentences("See Fig. 3 for the layout.")).toHaveLength(1);
    expect(splitSentences("Dr. Chen signed the report.")).toHaveLength(1);
  });

  it("keeps a trailing fragment with no terminator", () => {
    expect(splitSentences("Complete sentence. Trailing fragment")).toEqual([
      "Complete sentence.",
      "Trailing fragment",
    ]);
  });

  it("handles runs of terminators", () => {
    expect(splitSentences("Really?! Yes.")).toEqual(["Really?!", "Yes."]);
  });
});
