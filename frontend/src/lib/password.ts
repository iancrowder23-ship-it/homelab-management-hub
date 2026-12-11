// Password generator for the vault: crypto-random, no modulo bias, skips look-alike characters.
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%^&*-_=+?";

function pick(chars: string): string {
  const limit = 256 - (256 % chars.length);
  const buf = new Uint8Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return chars[buf[0] % chars.length];
  }
}

/** A password with at least one of each chosen kind of character. */
export function generatePassword(length = 24, symbols = true): string {
  const sets = [LOWER, UPPER, DIGITS, ...(symbols ? [SYMBOLS] : [])];
  const all = sets.join("");
  const out = sets.map(pick);
  while (out.length < length) out.push(pick(all));
  // Fisher–Yates with unbiased indices, so the required characters aren't always first.
  for (let i = out.length - 1; i > 0; i--) {
    const r = new Uint32Array(1);
    const limit = 2 ** 32 - (2 ** 32 % (i + 1));
    do crypto.getRandomValues(r);
    while (r[0] >= limit);
    const j = r[0] % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join("");
}
