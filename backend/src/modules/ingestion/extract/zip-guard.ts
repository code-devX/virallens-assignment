import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";
import { ExtractionError } from "./types.js";

/**
 * Refuse a ZIP container that would decompress past a budget, before any
 * parser inflates it.
 *
 * A .docx is a ZIP archive, and the upload limit bounds only its compressed
 * size. Deflate reaches ratios above 1000:1 on repetitive input, so a 25 MB
 * upload can expand to tens of gigabytes inside the Word parser, which
 * inflates every part into memory and would take the whole process down with
 * it, along with every other user's requests.
 *
 * The sizes an archive declares are attacker-controlled, so they are only a
 * cheap first filter. The real check inflates each entry with zlib's
 * `maxOutputLength`, which stops decompression at the remaining budget instead
 * of allocating whatever the stream asks for. That costs one extra inflate of
 * an accepted file, bounded by the budget, in exchange for a hard ceiling on
 * memory that holds whatever the headers claim.
 *
 * Only what this check needs is parsed: the end-of-central-directory record,
 * the central directory, and each local header's length fields. ZIP64 is
 * rejected; no Word document under the upload limit needs it.
 */

export interface ZipLimits {
  /** Most entries the archive may contain. */
  maxEntries: number;
  /** Most bytes all entries may decompress to, in total. */
  maxTotalBytes: number;
}

export const DOCX_ZIP_LIMITS: ZipLimits = {
  maxEntries: 5_000,
  maxTotalBytes: 200 * 1024 * 1024,
};

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_LENGTH = 22;
/** The EOCD record is followed by a comment of at most 65,535 bytes. */
const EOCD_SEARCH_WINDOW = EOCD_MIN_LENGTH + 0xffff;
const CENTRAL_HEADER_LENGTH = 46;
const LOCAL_HEADER_LENGTH = 30;
const ZIP64_MARKER = 0xffffffff;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const inflateRawAsync = promisify(inflateRaw);

export async function assertZipWithinLimits(bytes: Buffer, limits: ZipLimits): Promise<void> {
  const entries = readCentralDirectory(bytes, limits);

  // Cheap filter first: an archive that admits to being too large is refused
  // without decompressing anything.
  let declared = 0;
  for (const entry of entries) declared += entry.uncompressedSize;
  if (declared > limits.maxTotalBytes) throw tooLarge();

  let remaining = limits.maxTotalBytes;
  for (const entry of entries) {
    const data = entryData(bytes, entry);
    if (entry.method === METHOD_STORED) {
      remaining -= data.byteLength;
    } else {
      let inflated: Buffer;
      try {
        // `maxOutputLength` must be at least 1; a budget of 0 with any
        // output left still fails, which is the correct outcome.
        inflated = await inflateRawAsync(data, { maxOutputLength: Math.max(remaining, 1) });
      } catch (error) {
        if (error instanceof RangeError) throw tooLarge();
        throw malformed(error);
      }
      remaining -= inflated.byteLength;
    }
    if (remaining < 0) throw tooLarge();
  }
}

interface CentralEntry {
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function readCentralDirectory(bytes: Buffer, limits: ZipLimits): CentralEntry[] {
  const eocd = findEndOfCentralDirectory(bytes);
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const directorySize = bytes.readUInt32LE(eocd + 12);
  const directoryOffset = bytes.readUInt32LE(eocd + 16);

  if (entryCount > limits.maxEntries) {
    throw new ExtractionError("That Word document contains too many parts to process safely.");
  }
  if (directoryOffset === ZIP64_MARKER || directoryOffset + directorySize > eocd) {
    throw malformed();
  }

  const entries: CentralEntry[] = [];
  let cursor = directoryOffset;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + CENTRAL_HEADER_LENGTH > eocd) throw malformed();
    if (bytes.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) throw malformed();

    const method = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localHeaderOffset = bytes.readUInt32LE(cursor + 42);

    if (
      compressedSize === ZIP64_MARKER ||
      uncompressedSize === ZIP64_MARKER ||
      localHeaderOffset === ZIP64_MARKER
    ) {
      throw malformed();
    }
    if (method !== METHOD_STORED && method !== METHOD_DEFLATE) throw malformed();

    entries.push({ method, compressedSize, uncompressedSize, localHeaderOffset });
    cursor += CENTRAL_HEADER_LENGTH + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Scan backwards, because the record sits before a variable-length comment. */
function findEndOfCentralDirectory(bytes: Buffer): number {
  const stop = Math.max(0, bytes.byteLength - EOCD_SEARCH_WINDOW);
  for (let offset = bytes.byteLength - EOCD_MIN_LENGTH; offset >= stop; offset--) {
    if (bytes.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw malformed();
}

/**
 * The compressed bytes of one entry. The size comes from the central
 * directory, which is authoritative: a local header may defer its sizes to a
 * trailing data descriptor and record zero.
 */
function entryData(bytes: Buffer, entry: CentralEntry): Buffer {
  const header = entry.localHeaderOffset;
  if (header + LOCAL_HEADER_LENGTH > bytes.byteLength) throw malformed();
  if (bytes.readUInt32LE(header) !== LOCAL_SIGNATURE) throw malformed();

  const nameLength = bytes.readUInt16LE(header + 26);
  const extraLength = bytes.readUInt16LE(header + 28);
  const start = header + LOCAL_HEADER_LENGTH + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > bytes.byteLength) throw malformed();
  return bytes.subarray(start, end);
}

function tooLarge(): ExtractionError {
  return new ExtractionError(
    "That Word document expands to more data than can be processed safely. " +
      "If it contains large embedded media, remove it and upload the text.",
  );
}

function malformed(cause?: unknown): ExtractionError {
  return new ExtractionError(
    "That Word document could not be read. Re-save it as .docx and try again.",
    cause === undefined ? undefined : { cause },
  );
}
