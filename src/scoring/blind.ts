// Copyright (c) 2026 Garry Tan. MIT License.
// Blind packets for judges and panels (workbench plan section 3.3, GST-3226). A packet carries only what the judge may see:
// the fields that name an arm, model or source are dropped, and a random label stands in for the item's key. Labels and
// the packet order come from crypto random bytes (crypto.getRandomValues, the CREW rule for sealed-set labels), never
// from a seed, sha, repo name or task id, so nothing in a packet can be traced back without the key map. leaks is the
// outbound check: any forbidden name that survives in a packet's text.

export type RandomBytes = (n: number) => Uint8Array;
const cryptoBytes: RandomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

/** The label alphabet: lower-case letters and digits without 0, 1, i, l and o, which read alike. */
export const LABEL_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** How many labels mintLabel draws, and how many byte draws one label may take, before it gives up. */
export const MINT_ATTEMPTS = 1000;

/**
 * A random label of length characters, prefixed, that taken does not hold. Rejection sampling keeps every character
 * uniform. When the label space is full, or the random source yields no usable byte, it stops with E_BLIND_LABELS after
 * MINT_ATTEMPTS draws instead of spinning.
 */
export function mintLabel(taken: (l: string) => boolean, o: { prefix?: string; length?: number; random?: RandomBytes } = {}): string {
  const random = o.random ?? cryptoBytes, length = o.length ?? 8, prefix = o.prefix ?? "", n = LABEL_ALPHABET.length, limit = 256 - (256 % n);
  if (!Number.isSafeInteger(length) || length < 1) throw new Error("E_USAGE mintLabel: length is a whole number from 1, not " + length);
  for (let attempt = 0; attempt < MINT_ATTEMPTS; attempt++) {
    let l = "";
    for (let draws = 0; l.length < length; draws++) {
      if (draws === MINT_ATTEMPTS) throw new Error("E_BLIND_LABELS mintLabel: the random source gave no usable byte in " + MINT_ATTEMPTS + " draws");
      for (const b of random(length)) if (b < limit && l.length < length) l += LABEL_ALPHABET[b % n];
    }
    if (!taken(prefix + l)) return prefix + l;
  }
  throw new Error("E_BLIND_LABELS mintLabel: " + MINT_ATTEMPTS + " labels of " + length + " characters" + (prefix ? " after " + JSON.stringify(prefix) : "") + " were all taken; the label space is full, so use a longer label");
}

/** A uniform random integer in [0, n), from 32-bit draws with rejection. */
function below(n: number, random: RandomBytes): number {
  const limit = 2 ** 32 - (2 ** 32 % n);
  for (;;) {
    const b = random(4);
    const x = ((b[0]! << 24) >>> 0) + (b[1]! << 16) + (b[2]! << 8) + b[3]!;
    if (x < limit) return x % n;
  }
}

/** A Fisher-Yates shuffle on crypto random bytes. */
export function shuffled<T>(items: readonly T[], random: RandomBytes = cryptoBytes): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = below(i + 1, random);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface BlindSet<P> {
  /** The packets in random order, each with its label and without the stripped fields. */
  packets: Array<{ label: string } & P>;
  /** Label to item key, kept off anything the judge sees. */
  keys: Record<string, string>;
}

/**
 * Packets for items in random order: each item's strip fields dropped and a fresh label minted in place of its key. A
 * numeric strip key drops the field of the same name, since an object's field names are strings.
 */
export function blindPackets<T extends object, K extends keyof T>(items: readonly { key: string; item: T }[], strip: readonly K[], o: { prefix?: string; length?: number; random?: RandomBytes } = {}): BlindSet<Omit<T, K>> {
  const keys: Record<string, string> = {};
  const drop = new Set(strip.filter((k) => typeof k !== "symbol").map(String));
  const packets = shuffled(items, o.random).map(({ key, item }) => {
    const label = mintLabel((l) => Object.hasOwn(keys, l), o);
    keys[label] = key;
    const kept = Object.fromEntries(Object.entries(item).filter(([k]) => !drop.has(k))) as Omit<T, K>;
    if ("label" in kept) throw new Error("E_USAGE blindPackets: an item field named label would hide the minted label");
    return { label, ...kept };
  });
  return { packets, keys };
}

/** The forbidden names (arm names, model ids, source names) that appear in a packet's text, case-insensitive. */
export function leaks(text: string, forbidden: readonly string[]): string[] {
  const hay = text.toLowerCase();
  return forbidden.filter((f) => f.trim() !== "" && hay.includes(f.toLowerCase()));
}
