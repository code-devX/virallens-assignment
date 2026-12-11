import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { attachmentDisposition } from "../../src/http/headers.js";
import { escapeLikePattern } from "../../src/modules/documents/document.repo.js";
import { ExtractionError } from "../../src/modules/ingestion/extract/types.js";
import { assertZipWithinLimits } from "../../src/modules/ingestion/extract/zip-guard.js";

/**
 * Inputs an attacker controls byte for byte: the archive inside an upload, a
 * filename echoed back in a header, and search text placed in a SQL pattern.
 */

interface ZipEntry {
  name: string;
  data: Buffer;
  /** Deflate the data (method 8) rather than storing it (method 0). */
  deflate: boolean;
  /** Override the uncompressed size the central directory claims. */
  declaredSize?: number;
}

/**
 * A minimal, valid ZIP writer: local headers, central directory, EOCD. CRCs
 * are left at zero because the guard does not read them; mammoth would.
 */
function buildZip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const payload = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const method = entry.deflate ? 8 : 0;
    const declared = entry.declaredSize ?? entry.data.byteLength;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.byteLength, 26);
    locals.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.byteLength + name.byteLength + payload.byteLength;
  }

  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

const LIMITS = { maxEntries: 10, maxTotalBytes: 1024 * 1024 };

describe("assertZipWithinLimits", () => {
  it("accepts an archive inside the budget, stored and deflated", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: Buffer.from("<Types/>"), deflate: false },
      { name: "word/document.xml", data: Buffer.from("<w:document/>".repeat(100)), deflate: true },
    ]);
    await expect(assertZipWithinLimits(zip, LIMITS)).resolves.toBeUndefined();
  });

  it("refuses a bomb that declares an honest size", async () => {
    // 4 MiB of zeros deflates to about 4 KiB: a ratio of ~1000:1.
    const zip = buildZip([
      { name: "word/document.xml", data: Buffer.alloc(4 * 1024 * 1024), deflate: true },
    ]);
    expect(zip.byteLength).toBeLessThan(16 * 1024);
    await expect(assertZipWithinLimits(zip, LIMITS)).rejects.toThrow(/expands to more data/);
  });

  it("refuses a bomb that lies about its size, by inflating under a cap", async () => {
    // The declared size passes the cheap filter, so only the capped inflate
    // can catch it. This is the case a header-only check misses.
    const zip = buildZip([
      {
        name: "word/document.xml",
        data: Buffer.alloc(4 * 1024 * 1024),
        deflate: true,
        declaredSize: 100,
      },
    ]);
    await expect(assertZipWithinLimits(zip, LIMITS)).rejects.toThrow(/expands to more data/);
  });

  it("counts the budget across entries, not per entry", async () => {
    const part = Buffer.alloc(400 * 1024);
    const zip = buildZip([
      { name: "a.xml", data: part, deflate: true },
      { name: "b.xml", data: part, deflate: true },
      { name: "c.xml", data: part, deflate: true },
    ]);
    await expect(assertZipWithinLimits(zip, LIMITS)).rejects.toThrow(/expands to more data/);
  });

  it("refuses too many entries before reading any of them", async () => {
    const entries = Array.from({ length: 11 }, (_, i) => ({
      name: `part${i}.xml`,
      data: Buffer.from("x"),
      deflate: false,
    }));
    await expect(assertZipWithinLimits(buildZip(entries), LIMITS)).rejects.toThrow(
      /too many parts/,
    );
  });

  it("reports a truncated or non-ZIP file as unreadable, never as a crash", async () => {
    const zip = buildZip([{ name: "a.xml", data: Buffer.from("hello"), deflate: true }]);
    for (const bytes of [Buffer.from("not a zip at all"), zip.subarray(0, zip.byteLength - 30)]) {
      const failure = await assertZipWithinLimits(bytes, LIMITS).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ExtractionError);
      expect((failure as ExtractionError).userMessage).toMatch(/could not be read/);
    }
  });

  it("refuses an entry whose data runs past the end of the file", async () => {
    const zip = buildZip([{ name: "a.xml", data: Buffer.from("hello world"), deflate: false }]);
    // Claim a compressed size far larger than the file.
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(1_000_000, central + 20);
    await expect(assertZipWithinLimits(zip, LIMITS)).rejects.toThrow(/could not be read/);
  });
});

describe("attachmentDisposition", () => {
  it("cannot be broken out of by a hostile filename", () => {
    const header = attachmentDisposition('evil"; filename="x.html\r\nSet-Cookie: a=b');
    // One quoted fallback, no raw quote, no line break.
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.match(/"/g)).toHaveLength(2);
    expect(header).toContain('filename="evil_; filename=_x.html__Set-Cookie: a=b"');
  });

  it("encodes the RFC 8187 delimiter and the characters encodeURIComponent skips", () => {
    const header = attachmentDisposition("it's (final)*.pdf");
    expect(header).toContain("filename*=UTF-8''it%27s%20%28final%29%2A.pdf");
  });

  it("keeps non-ASCII names exact in filename* and ASCII-only in the fallback", () => {
    const header = attachmentDisposition("Договор.pdf");
    expect(header).toContain(`filename*=UTF-8''${encodeURIComponent("Договор.pdf")}`);
    expect(header).toContain('filename="_______.pdf"');
  });
});

describe("escapeLikePattern", () => {
  it("makes wildcard characters literal", () => {
    expect(escapeLikePattern("100%_done\\")).toBe("100\\%\\_done\\\\");
  });

  it("leaves ordinary text alone", () => {
    expect(escapeLikePattern("Q3 handbook (final)")).toBe("Q3 handbook (final)");
  });
});
