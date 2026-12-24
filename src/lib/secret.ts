import { createHash, timingSafeEqual } from "node:crypto";

/** Compares hashes, so neither content nor length leaks through timing. */
export function sameSecret(a: string, b: string): boolean {
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(a), hash(b));
}
