// Fuzzy text location shared by the server (char offsets) and the browser (highlighting).

/**
 * What a character becomes when normalizing, for those that change other than by case: markdown
 * that rendering removes is dropped (""), runs of whitespace become one space, and typographic
 * quotes and dashes become plain ones. `|` is table syntax: a quote of a table row keeps it, but
 * the rendered row has only the cells' text.
 */
const FOLD = new Map<string, string>([
  ..."*_`#>[]|".split("").map((c) => [c, ""] as const),
  ..."‘’‚‛′".split("").map((c) => [c, "'"] as const),
  ..."“”„‟″".split("").map((c) => [c, '"'] as const),
  ..."‐‑‒–—―−".split("").map((c) => [c, "-"] as const),
]);

/** For each ASCII code: KEEP, DROP (markdown), SPACE, or LOWER (A-Z). */
const KEEP = 0, DROP = 1, SPACE = 2, LOWER = 3;
const ASCII = new Uint8Array(128).map((_, code) => {
  const ch = String.fromCharCode(code);
  if (FOLD.get(ch) === "") return DROP;
  if (/\s/.test(ch)) return SPACE;
  return ch >= "A" && ch <= "Z" ? LOWER : KEEP;
});

/**
 * Normalize text for matching and keep a map from each normalized character back to its
 * index in the original string.
 */
export function normalizeWithMap(text: string): { norm: string; map: number[] } {
  const { norm, map } = normalized(text);
  return { norm, map: Array.from(map) };
}

/**
 * normalizeWithMap, with the map in a typed array. It runs over whole source pages (megabytes),
 * so ASCII, nearly all of a page, takes a table lookup per character, and the output is built in
 * buffers rather than a character at a time.
 */
function normalized(text: string): { norm: string; map: Int32Array } {
  // Room for every character as it is; lower-casing can lengthen one ("İ" becomes two), and then
  // the buffer grows to keep room for the rest.
  let units = new Uint16Array(text.length);
  let map = new Int32Array(text.length);
  let n = 0;
  let lastSpace = true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      const kind = ASCII[code];
      if (kind === DROP) continue;
      if (kind === SPACE) {
        if (lastSpace) continue;
        lastSpace = true;
        units[n] = 32;
      } else {
        lastSpace = false;
        units[n] = kind === LOWER ? code + 32 : code;
      }
      map[n++] = i;
      continue;
    }
    const ch = FOLD.get(text[i]) ?? text[i];
    if (ch === "") continue;
    if (/\s/.test(ch)) {
      if (lastSpace) continue;
      lastSpace = true;
      units[n] = 32;
      map[n++] = i;
    } else {
      lastSpace = false;
      const lower = ch.toLowerCase();
      if (n + lower.length + (text.length - i - 1) > units.length) {
        const grown = new Uint16Array(units.length * 2 + lower.length);
        grown.set(units);
        units = grown;
        const offsets = new Int32Array(units.length);
        offsets.set(map);
        map = offsets;
      }
      for (let k = 0; k < lower.length; k++) {
        units[n] = lower.charCodeAt(k);
        map[n++] = i;
      }
    }
  }
  let norm = "";
  for (let at = 0; at < n; at += 8192) norm += String.fromCharCode.apply(null, units.subarray(at, Math.min(n, at + 8192)) as unknown as number[]);
  return { norm, map: map.subarray(0, n) };
}

export function normalize(text: string): string {
  return normalized(text).norm.trim();
}

/** Find `quote` in `text`, ignoring markdown, case and whitespace. Returns [start, end) in `text`, or null. */
export function locate(text: string, quote: string, from = 0): [number, number] | null {
  const q = normalize(quote);
  if (!q) return null;
  const { norm, map } = normalized(text);
  const startNorm = from > 0 ? map.findIndex((orig) => orig >= from) : 0;
  if (startNorm < 0) return null;
  const idx = norm.indexOf(q, startNorm);
  if (idx < 0) return null;
  return [map[idx], map[idx + q.length - 1] + 1];
}
