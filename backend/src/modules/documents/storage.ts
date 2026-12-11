import { createHash } from "node:crypto";
import { mkdir, rm, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../../env.js";
import { logger } from "../../logger.js";

/**
 * Original uploaded bytes on local disk.
 *
 * Why keep them at all: a user who re-reads an answer needs to be able to open
 * the file it came from, and a parser improvement should be re-runnable
 * without asking everyone to upload again.
 *
 * The storage key is built only from UUIDs we generated plus a whitelisted
 * extension, so no part of a user-supplied filename reaches the filesystem.
 * `resolveWithinRoot` is belt-and-braces on top of that.
 *
 * Swapping this for S3 means reimplementing these four functions; nothing else
 * in the codebase touches the filesystem.
 */

const ROOT = path.resolve(env.STORAGE_DIR);
const SAFE_KEY = /^[0-9a-f-]{36}\/[0-9a-f-]{36}(\.[a-z0-9]{1,8})?$/;

export function buildStorageKey(userId: string, versionId: string, extension: string): string {
  // Allow-list, not a filter. Stripping "bad characters" from "../../etc/passwd"
  // still leaves dots, so instead we accept only a short run of alphanumerics
  // and drop the extension entirely if the input is not exactly that.
  const match = /^\.?([a-z0-9]{1,8})$/.exec(extension.toLowerCase());
  const suffix = match ? `.${match[1]}` : "";
  return `${userId}/${versionId}${suffix}`;
}

function resolveWithinRoot(key: string): string {
  if (!SAFE_KEY.test(key)) throw new Error(`refusing to use unexpected storage key: ${key}`);
  const resolved = path.resolve(ROOT, key);
  const prefix = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  if (!resolved.startsWith(prefix)) throw new Error("storage key escaped the storage root");
  return resolved;
}

export async function ensureStorageReady(): Promise<void> {
  await mkdir(ROOT, { recursive: true });
  logger.debug({ root: ROOT }, "storage ready");
}

export async function putObject(key: string, bytes: Buffer): Promise<void> {
  const target = resolveWithinRoot(key);
  await mkdir(path.dirname(target), { recursive: true });
  // 0600: only the service account can read uploaded documents.
  await writeFile(target, bytes, { mode: 0o600 });
}

export async function getObject(key: string): Promise<Buffer> {
  return readFile(resolveWithinRoot(key));
}

/** Idempotent: a missing object is a success, because the goal state is "gone". */
export async function deleteObject(key: string): Promise<void> {
  await rm(resolveWithinRoot(key), { force: true });
}

export async function deleteUserObjects(userId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(userId)) throw new Error("unexpected user id");
  await rm(path.resolve(ROOT, userId), { recursive: true, force: true });
}

export function sha256(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

export const storageRoot = ROOT;
