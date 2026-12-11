import { randomUUID, randomBytes } from "node:crypto";

export const newId = (): string => randomUUID();

/** URL-safe opaque token. 32 bytes = 256 bits of entropy. */
export function opaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
