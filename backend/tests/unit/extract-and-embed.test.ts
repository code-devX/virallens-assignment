import { describe, expect, it } from "vitest";
import { extractText } from "../../src/modules/ingestion/extract/text.js";
import { createLocalEmbeddings } from "../../src/ai/embeddings/local.js";
import { __resetQueryCache, embedQuery, queryCacheStats } from "../../src/ai/embeddings/index.js";
import { estimateTokens, truncateToTokens } from "../../src/util/tokens.js";
import { normalizeWhitespace, preview } from "../../src/util/text.js";

const buf = (text: string) => Buffer.from(text, "utf8");

describe("extractText — markdown", () => {
  it("reads ATX headings with their level", () => {
    const { blocks } = extractText(buf("# Title\n\nBody text.\n\n## Section\n\nMore text."), "text/markdown");
    expect(blocks[0]).toMatchObject({ type: "heading", text: "Title", level: 1 });
    expect(blocks[1]).toMatchObject({ type: "paragraph", text: "Body text." });
    expect(blocks[2]).toMatchObject({ type: "heading", text: "Section", level: 2 });
  });

  it("reads a setext heading", () => {
    const { blocks } = extractText(buf("Overview\n========\n\nBody."), "text/markdown");
    expect(blocks[0]).toMatchObject({ type: "heading", text: "Overview", level: 1 });
  });

  it("keeps a pipe table as a table block and drops the separator row", () => {
    const md = "| Tier | Price |\n| --- | --- |\n| Basic | 10 |\n| Pro | 25 |";
    const { blocks } = extractText(buf(md), "text/markdown");

    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("table");
    expect(blocks[0]?.text.split("\n")).toHaveLength(4); // header + sep + 2 rows
    expect(blocks[0]?.text).toContain("| Pro | 25 |");
  });

  it("keeps a fenced code block verbatim", () => {
    const md = "```sql\nSELECT *\n  FROM t;\n```";
    const { blocks } = extractText(buf(md), "text/markdown");
    // Reflowing code destroys it, so the newlines and indentation survive.
    expect(blocks[0]?.text).toContain("SELECT *\n  FROM t;");
  });

  it("separates paragraphs on blank lines", () => {
    const { blocks } = extractText(buf("One.\nStill one.\n\nTwo."), "text/plain");
    expect(blocks.map((b) => b.text)).toEqual(["One. Still one.", "Two."]);
  });

  it("strips a UTF-8 BOM so the first heading still parses", () => {
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf("# Title")]);
    expect(extractText(withBom, "text/markdown")[0 as never]).toBeUndefined();
    expect(extractText(withBom, "text/markdown").blocks[0]).toMatchObject({ type: "heading" });
  });

  it("throws a user-readable error on an empty file", () => {
    expect(() => extractText(buf("   \n  "), "text/plain")).toThrow(/no text/i);
  });
});

describe("extractText — CSV", () => {
  it("emits a markdown table with the header row", () => {
    const { blocks } = extractText(buf("name,qty\nbolt,12\nnut,40"), "text/csv");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text.split("\n")).toEqual([
      "| name | qty |",
      "| --- | --- |",
      "| bolt | 12 |",
      "| nut | 40 |",
    ]);
  });

  it("handles quoted fields containing the delimiter", () => {
    const { blocks } = extractText(buf('name,note\n"Smith, J.",ok'), "text/csv");
    expect(blocks[0]?.text).toContain("| Smith, J. | ok |");
  });

  it("repeats the header when a large file is split into several tables", () => {
    const rows = Array.from({ length: 95 }, (_, i) => `row${i},${i}`).join("\n");
    const { blocks } = extractText(buf(`name,value\n${rows}`), "text/csv");

    expect(blocks.length).toBeGreaterThan(1);
    for (const block of blocks) expect(block.text.startsWith("| name | value |")).toBe(true);
  });
});

describe("local embeddings", () => {
  const provider = createLocalEmbeddings(256, "local-hash-v1");

  it("returns one unit vector of the configured size per input", async () => {
    const [a, b] = await provider.embed(["annual leave policy", "fire safety"], "document");
    expect(a).toHaveLength(256);
    const norm = Math.sqrt((a as number[]).reduce((sum, v) => sum + v * v, 0));
    expect(norm).toBeCloseTo(1, 6);
    expect(a).not.toEqual(b);
  });

  it("is deterministic, so a re-index does not change retrieval", async () => {
    const [first] = await provider.embed(["same text"], "document");
    const [second] = await provider.embed(["same text"], "query");
    expect(first).toEqual(second);
  });

  it("scores lexical overlap above unrelated text", async () => {
    const [query, related, unrelated] = await provider.embed(
      [
        "how much parental leave do employees get",
        "Employees receive 18 weeks of paid parental leave.",
        "The fire assembly point is the north car park.",
      ],
      "document",
    );
    const dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * (b[i] as number), 0);
    expect(dot(query as number[], related as number[])).toBeGreaterThan(
      dot(query as number[], unrelated as number[]),
    );
  });

  it("returns a zero vector for text with no tokens, without throwing", async () => {
    const [vector] = await provider.embed(["!!! ???"], "query");
    expect(vector).toHaveLength(256);
    expect((vector as number[]).every((v) => v === 0)).toBe(true);
  });
});

describe("query embedding cache", () => {
  // The counters are lifetime totals that survive clear(), so each case
  // measures the change it caused rather than an absolute value.
  const delta = async (work: () => Promise<unknown>) => {
    const before = queryCacheStats();
    await work();
    const after = queryCacheStats();
    return { hits: after.hits - before.hits, misses: after.misses - before.misses, size: after.size };
  };

  it("serves a repeat question from the same user without a second embedding", async () => {
    __resetQueryCache();
    let first: number[] = [];
    let again: number[] = [];
    const counts = await delta(async () => {
      first = await embedQuery({ userId: "user-a", text: "What is the equipment limit?" });
      again = await embedQuery({ userId: "user-a", text: "What is the equipment limit?" });
    });

    expect(again).toEqual(first);
    expect(counts).toEqual({ hits: 1, misses: 1, size: 1 });
  });

  it("never lets one user's question warm the cache for another", async () => {
    // A shared entry would answer user B faster, and that timing difference
    // would tell B that someone else recently asked exactly this question.
    __resetQueryCache();
    const counts = await delta(async () => {
      await embedQuery({ userId: "user-a", text: "Is the merger confidential?" });
      await embedQuery({ userId: "user-b", text: "Is the merger confidential?" });
    });

    expect(counts).toEqual({ hits: 0, misses: 2, size: 2 });
  });

  it("hands out a copy, so a caller cannot corrupt the cached vector", async () => {
    __resetQueryCache();
    const first = await embedQuery({ userId: "user-a", text: "parental leave" });
    const snapshot = [...first];
    first.fill(0);

    expect(await embedQuery({ userId: "user-a", text: "parental leave" })).toEqual(snapshot);
  });
});

describe("token estimation", () => {
  it("is in the right ballpark for English prose", () => {
    const text = "The quick brown fox jumps over the lazy dog.";
    const tokens = estimateTokens(text);
    // A real tokenizer gives ~10 here. We only need to be close enough to
    // budget chunks, not exact.
    expect(tokens).toBeGreaterThan(7);
    expect(tokens).toBeLessThan(16);
  });

  it("grows with length and is zero for empty input", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("word word")).toBeGreaterThan(estimateTokens("word"));
  });

  it("truncates to a budget on a word boundary", () => {
    const text = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu";
    const cut = truncateToTokens(text, 8);
    expect(estimateTokens(cut)).toBeLessThanOrEqual(8);
    expect(text.startsWith(cut)).toBe(true);
    expect(cut.endsWith(" ")).toBe(false);
  });

  it("leaves text that already fits untouched", () => {
    expect(truncateToTokens("short", 100)).toBe("short");
  });
});

describe("text hygiene", () => {
  it("removes the unicode noise PDF extraction produces", () => {
    expect(normalizeWhitespace("soft­hyphen​ zero width")).toBe(
      "softhyphen zero width",
    );
  });

  it("collapses runs of blank lines to one", () => {
    expect(normalizeWhitespace("a\n\n\n\nb")).toBe("a\n\nb");
  });

  it("previews on a single line with an ellipsis", () => {
    expect(preview("one\ntwo   three", 50)).toBe("one two three");
    expect(preview("abcdefghij", 5)).toBe("abcd…");
  });
});
