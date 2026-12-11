import { describe, expect, it } from "vitest";
import {
  groupIntoLines,
  joinWrappedLines,
  linesToBlocks,
  tableToMarkdown,
  type TextFragment,
} from "../../src/modules/ingestion/extract/layout.js";

/**
 * These tests are the reason layout.ts takes plain fragments rather than
 * pdf.js objects: the table and heading heuristics are the highest-risk part
 * of ingestion, and this way they are exercised against hand-built geometry
 * instead of a binary fixture nobody can read in a diff.
 */

const fragment = (
  text: string,
  x: number,
  y: number,
  options: { height?: number; bold?: boolean } = {},
): TextFragment => ({
  text,
  x,
  y,
  width: text.length * (options.height ?? 10) * 0.5,
  height: options.height ?? 10,
  ...(options.bold === undefined ? {} : { bold: options.bold }),
});

describe("groupIntoLines", () => {
  it("groups fragments on the same baseline and orders them left to right", () => {
    const lines = groupIntoLines([
      fragment("world", 60, 100),
      fragment("Hello", 10, 100),
      fragment("Next line", 10, 120),
    ]);

    expect(lines).toHaveLength(2);
    expect(lines[0]?.text).toBe("Hello world");
    expect(lines[1]?.text).toBe("Next line");
  });

  it("tolerates small baseline jitter within a line", () => {
    // Real PDFs shift the baseline slightly for subscripts and kerning.
    const lines = groupIntoLines([
      fragment("Total", 10, 100),
      fragment("42", 50, 100.9),
    ]);
    expect(lines).toHaveLength(1);
  });

  it("infers a space from a horizontal gap", () => {
    const lines = groupIntoLines([fragment("Policy", 10, 100), fragment("number", 50, 100)]);
    expect(lines[0]?.text).toBe("Policy number");
  });

  it("ignores whitespace-only fragments", () => {
    const lines = groupIntoLines([fragment("   ", 10, 100), fragment("Body", 20, 100)]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toBe("Body");
  });
});

describe("linesToBlocks", () => {
  it("detects a heading from a larger font size", () => {
    const blocks = linesToBlocks(
      groupIntoLines([
        fragment("Termination", 10, 100, { height: 18 }),
        fragment("Either party may terminate with notice.", 10, 130),
        fragment("Notice must be in writing.", 10, 145),
      ]),
    );

    expect(blocks[0]).toMatchObject({ type: "heading", text: "Termination" });
    expect(blocks[1]?.type).toBe("paragraph");
  });

  it("does not treat a long sentence-like line as a heading", () => {
    const blocks = linesToBlocks(
      groupIntoLines([
        fragment("The parties agree to the following terms and conditions.", 10, 100),
        fragment("Further provisions apply.", 10, 115),
      ]),
    );
    expect(blocks.every((b) => b.type === "paragraph")).toBe(true);
  });

  it("recognises a numbered section heading at body size", () => {
    const blocks = linesToBlocks(
      groupIntoLines([
        fragment("7.3 Limitation of liability", 10, 100),
        fragment("Liability is capped at fees paid.", 10, 118),
      ]),
    );
    expect(blocks[0]).toMatchObject({ type: "heading" });
    expect((blocks[0] as { text: string }).text).toBe("7.3 Limitation of liability");
  });

  it("reconstructs a three-column table from aligned gutters", () => {
    const rows = [
      ["Region", "Q1", "Q2"],
      ["North", "120", "140"],
      ["South", "90", "115"],
    ];
    const fragments = rows.flatMap((row, rowIndex) =>
      row.map((cell, columnIndex) => fragment(cell, 10 + columnIndex * 120, 100 + rowIndex * 16)),
    );

    const blocks = linesToBlocks(groupIntoLines(fragments));
    const tableBlock = blocks.find((b) => b.type === "table");

    expect(tableBlock).toBeDefined();
    expect((tableBlock as { rows: string[][] }).rows).toEqual(rows);
  });

  it("does not call a two-row, two-column key/value pair a table", () => {
    // "Date: 4 March / Ref: 118" is prose furniture, not tabular data.
    const fragments = [
      fragment("Date", 10, 100),
      fragment("4 March", 200, 100),
      fragment("Ref", 10, 116),
      fragment("118", 200, 116),
    ];
    const blocks = linesToBlocks(groupIntoLines(fragments));
    expect(blocks.some((b) => b.type === "table")).toBe(false);
  });

  it("splits paragraphs on a vertical gap", () => {
    const blocks = linesToBlocks(
      groupIntoLines([
        fragment("First paragraph line one.", 10, 100),
        fragment("First paragraph line two.", 10, 112),
        // A gap well over the line height starts a new paragraph.
        fragment("Second paragraph begins here.", 10, 160),
      ]),
    );

    const paragraphs = blocks.filter((b) => b.type === "paragraph");
    expect(paragraphs).toHaveLength(2);
    expect((paragraphs[0] as { text: string }).text).toBe(
      "First paragraph line one. First paragraph line two.",
    );
  });

  it("ends a table when the column layout stops matching", () => {
    const fragments = [
      fragment("Item", 10, 100),
      fragment("Qty", 150, 100),
      fragment("Cost", 260, 100),
      fragment("Bolt", 10, 116),
      fragment("12", 150, 116),
      fragment("4.50", 260, 116),
      fragment("All prices exclude tax and are subject to change.", 10, 150),
    ];
    const blocks = linesToBlocks(groupIntoLines(fragments));

    expect(blocks.filter((b) => b.type === "table")).toHaveLength(1);
    expect(blocks.at(-1)).toMatchObject({ type: "paragraph" });
  });
});

describe("linesToBlocks: transitive column grouping", () => {
  it("keeps a column together when its cells are only linked through each other", () => {
    // Column 2 is right-aligned under a centred header, so its header cell and
    // its last data cell are 30pt apart — further than the 22pt tolerance —
    // and belong to one column only by way of the row between them:
    //
    //     Category      Limit     Approver     x = 10,  95, 190
    //     Travel         2000     Manager      x = 10, 110, 190
    //     Equipment      1200     Director     x = 10, 125, 190
    //
    // Union-find links 95-110 and 110-125, so all three resolve to one column.
    // Any rule that measures each cell against a single reference row instead
    // has to decide what to do with a cell outside tolerance of every
    // reference, and both available answers are wrong: drop the run, or guess
    // the nearest column and risk putting a figure under the wrong heading.
    const lines = groupIntoLines([
      fragment("Category", 10, 100),
      fragment("Limit", 95, 100),
      fragment("Approver", 190, 100),

      fragment("Travel", 10, 120),
      fragment("2000", 110, 120),
      fragment("Manager", 190, 120),

      fragment("Equipment", 10, 140),
      fragment("1200", 125, 140),
      fragment("Director", 190, 140),
    ]);

    const blocks = linesToBlocks(lines);
    const table = blocks.find((b) => b.type === "table");
    expect(table, "three aligned rows should be detected as a table").toBeDefined();
    if (table?.type !== "table") throw new Error("unreachable");

    // Exactly three columns — not four, which is what happens when a stray
    // cell fails to join its column and opens one of its own.
    expect(table.rows.every((row) => row.length === 3)).toBe(true);

    // And every figure is under the right heading. This is the assertion that
    // matters: a cited number beside the wrong label is the failure mode.
    const [header, travel, equipment] = table.rows;
    expect(header).toEqual(["Category", "Limit", "Approver"]);
    expect(travel).toEqual(["Travel", "2000", "Manager"]);
    expect(equipment).toEqual(["Equipment", "1200", "Director"]);
  });

  it("does not merge two genuinely separate columns that happen to be close", () => {
    // Tolerance scales with font size; these are far enough apart to stay
    // distinct, and merging them would silently concatenate two fields.
    const lines = groupIntoLines([
      fragment("Region", 10, 100),
      fragment("Q1", 200, 100),
      fragment("Q2", 300, 100),

      fragment("North", 10, 120),
      fragment("11", 200, 120),
      fragment("12", 300, 120),

      fragment("South", 10, 140),
      fragment("21", 200, 140),
      fragment("22", 300, 140),
    ]);

    const table = linesToBlocks(lines).find((b) => b.type === "table");
    if (table?.type !== "table") throw new Error("expected a table");
    expect(table.rows[0]).toEqual(["Region", "Q1", "Q2"]);
    expect(table.rows[2]).toEqual(["South", "21", "22"]);
  });

  it("produces the same table however the fragments are ordered", () => {
    // Determinism: a reprocessed PDF must chunk identically, so the grouping
    // cannot depend on the order pdf.js happened to emit fragments in.
    const fragments = [
      fragment("Category", 10, 100),
      fragment("Limit", 95, 100),
      fragment("Approver", 190, 100),
      fragment("Travel", 10, 120),
      fragment("2000", 110, 120),
      fragment("Manager", 190, 120),
      fragment("Equipment", 10, 140),
      fragment("1200", 125, 140),
      fragment("Director", 190, 140),
    ];

    const forward = linesToBlocks(groupIntoLines(fragments));
    const reversed = linesToBlocks(groupIntoLines([...fragments].reverse()));
    expect(reversed).toEqual(forward);
  });
});

describe("linesToBlocks: rejecting layouts that are not tables", () => {
  it("refuses rather than inventing columns when rows do not align", () => {
    // Each row's second and third cells drift far enough that nothing links
    // them into shared columns. Clustering would then give one column per
    // stray cell — a sparse five-column "table" with an invented header row
    // over mostly empty cells. Refusing is correct: a missed table costs a
    // little recall, a fabricated one puts a number under the wrong label.
    const lines = groupIntoLines([
      fragment("Category", 10, 100),
      fragment("Limit", 95, 100),
      fragment("Approver", 190, 100),

      fragment("Travel", 10, 120),
      fragment("2000", 130, 120),
      fragment("Manager", 230, 120),
    ]);

    expect(linesToBlocks(lines).some((b) => b.type === "table")).toBe(false);
  });

  it("still refuses a two-by-two block, which is a key/value pair", () => {
    const lines = groupIntoLines([
      fragment("Date", 10, 100),
      fragment("4 March", 90, 100),
      fragment("Author", 10, 120),
      fragment("A. Chaubey", 90, 120),
    ]);

    expect(linesToBlocks(lines).some((b) => b.type === "table")).toBe(false);
  });
});

describe("tableToMarkdown", () => {
  it("emits a header row, a separator and the body", () => {
    const markdown = tableToMarkdown([
      ["Name", "Value"],
      ["Alpha", "1"],
    ]);
    expect(markdown.split("\n")).toEqual(["| Name | Value |", "| --- | --- |", "| Alpha | 1 |"]);
  });

  it("pads short rows so the table stays rectangular", () => {
    const markdown = tableToMarkdown([["A", "B", "C"], ["1"]]);
    expect(markdown.split("\n")[2]).toBe("| 1 |  |  |");
  });

  it("escapes pipes inside cells", () => {
    const markdown = tableToMarkdown([["a|b"], ["c"]]);
    expect(markdown).toContain("a\\|b");
  });
});

describe("joinWrappedLines", () => {
  it("rejoins a word hyphenated across a line break", () => {
    expect(joinWrappedLines(["The manage-", "ment team agreed."])).toBe(
      "The management team agreed.",
    );
  });

  it("leaves a real compound hyphen alone", () => {
    // Uppercase after the break means it was not a wrap.
    expect(joinWrappedLines(["COVID-", "19 cases"])).toBe("COVID- 19 cases");
  });

  it("collapses whitespace", () => {
    expect(joinWrappedLines(["  a  ", "", "  b  "])).toBe("a b");
  });
});
