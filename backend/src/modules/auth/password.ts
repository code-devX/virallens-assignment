import {
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import { promisify } from "node:util";

/**
 * `promisify` resolves to the 3-argument overload of `scrypt`, which drops the
 * options we need. The signature is pinned here instead.
 */
const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
) => Promise<Buffer>;

/**
 * Password hashing with scrypt from Node's standard library.
 *
 * scrypt is memory-hard and built in. Argon2id would be a marginally better
 * choice, but it needs a native module, and a dependency that fails to compile
 * on a reviewer's machine costs more than the difference buys here. The
 * parameters below are the current OWASP-recommended scrypt settings
 * (N = 2^17, r = 8, p = 1), which take ~100 ms per hash on commodity hardware.
 *
 * Stored format: `scrypt$N$r$p$<salt b64url>$<hash b64url>`. The parameters
 * travel with the hash, so they can be raised later without invalidating
 * existing passwords — `needsRehash` reports which hashes are behind.
 */

const CURRENT = { N: 2 ** 17, r: 8, p: 1 } as const;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
/** scrypt needs roughly 128 * N * r bytes; give it headroom. */
const MAX_MEM = 256 * 1024 * 1024;

interface Parsed {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

function parse(encoded: string): Parsed | null {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [, n, r, p, salt, hash] = parts as [string, string, string, string, string, string];
  const parsed = {
    N: Number.parseInt(n, 10),
    r: Number.parseInt(r, 10),
    p: Number.parseInt(p, 10),
    salt: Buffer.from(salt, "base64url"),
    hash: Buffer.from(hash, "base64url"),
  };
  if (!Number.isFinite(parsed.N) || !Number.isFinite(parsed.r) || !Number.isFinite(parsed.p)) {
    return null;
  }
  // Refuse absurd parameters from a tampered row rather than allocating GBs.
  if (parsed.N > 2 ** 20 || parsed.r > 32 || parsed.p > 16) return null;
  if (parsed.salt.length === 0 || parsed.hash.length === 0) return null;
  return parsed;
}

async function derive(password: string, salt: Buffer, params: Parsed | typeof CURRENT) {
  return (await scrypt(password.normalize("NFKC"), salt, KEY_LENGTH, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: MAX_MEM,
  })) as Buffer;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const hash = await derive(password, salt, CURRENT);
  return [
    "scrypt",
    CURRENT.N,
    CURRENT.r,
    CURRENT.p,
    salt.toString("base64url"),
    hash.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parse(encoded);
  if (!parsed) return false;
  const candidate = await derive(password, parsed.salt, parsed);
  if (candidate.length !== parsed.hash.length) return false;
  return timingSafeEqual(candidate, parsed.hash);
}

/** True when the stored hash uses weaker parameters than we now require. */
export function needsRehash(encoded: string): boolean {
  const parsed = parse(encoded);
  if (!parsed) return true;
  return parsed.N < CURRENT.N || parsed.r < CURRENT.r || parsed.p < CURRENT.p;
}

/**
 * Burn a comparable amount of CPU when the email does not exist, so response
 * time does not reveal which addresses are registered.
 */
const DECOY_SALT = randomBytes(SALT_LENGTH);
export async function equalizeTiming(password: string): Promise<void> {
  await derive(password, DECOY_SALT, CURRENT);
}
