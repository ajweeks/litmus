// Keep source quotes verbatim. Models paraphrase or stitch together "quotes", so a quote is only
// kept if it can be found in text the page really contains: first the cited_text the web search
// API attaches to its citations (verbatim by construction), then the live page. Whatever is shown
// is the page's own wording, not the model's.

import { isHttpUrl, withTextFragment } from "./links";
import { ConcurrencyLimit } from "./concurrency";
import { LIMITS } from "./config";
import { safeFetchBytes, safeFetchText } from "./safeFetch";
import { locate } from "./text";

export { isHttpUrl, withTextFragment };

/** Minimal HTML → text: drop scripts/styles/markup, decode common entities, keep word boundaries. */
export function htmlToText(html: string): string {
  return html
    // A byte-limited fetch may stop inside a script or comment. Its contents aren't page wording.
    .replace(/<!--[\s\S]*?(?:-->|$)|<svg(?=[\s/])[^<>]*\/>|<(script|style|noscript|svg|template)(?=[\s/>])[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^<>]*>/gi, "\n")
    .replace(/<[^<>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&ndash;|&mdash;/g, "-")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+|x[\da-f]+);/gi, (_, n: string) => {
      const code = /^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
      return String.fromCodePoint(code);
    })
    .replace(/&amp;/g, "&")
    .replace(/[ \t\r\f\v]+/g, " ");
}

/** A page's text: one string per PDF page, or a single string for HTML and plain text. */
interface PageText {
  pages: string[];
  pdf: boolean;
}

// Every check in the process shares these. A page read buffers up to 3 MB (a PDF up to 20 MB), and
// parsing a PDF holds the main thread, so a burst of checks would otherwise run the server out of
// memory or stall every other request. Work that waits too long is skipped: the quote is then
// left unverified, as for a page that couldn't be read.
const pageFetches = new ConcurrencyLimit(LIMITS.pageFetches, 30_000);
const pdfParses = new ConcurrencyLimit(LIMITS.pdfParses, 30_000);

/** PDF text per page, with words hyphenated across line breaks joined again ("yr-\nkesexamen"). */
async function pdfPages(bytes: Uint8Array): Promise<string[]> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  // verbosity 0 = errors only. pdf.js warns about things text extraction never needs (JBIG2/JPX image
  // decoders that unpdf only registers for image APIs, broken Type3/TrueType font programs).
  const doc = await getDocumentProxy(bytes, { verbosity: 0 });
  const { text } = await extractText(doc, { mergePages: false });
  return (Array.isArray(text) ? text : [text]).map((t) => t.replace(/(\p{L})-\s*\n\s*(\p{L})/gu, "$1$2"));
}

/** Up to 50 pages within `LIMITS.pageCacheChars`. Transient failures expire sooner. */
const pageCache = new Map<string, { text: PageText | null; expiresAt: number }>();
let cachedChars = 0;
const charsOf = (t: PageText | null) => (t ? t.pages.reduce((n, p) => n + p.length, 0) : 0);

function cachePage(url: string, text: PageText | null) {
  const size = charsOf(text);
  if (size > LIMITS.pageCacheChars) return;
  if (pageCache.has(url)) {
    cachedChars -= charsOf(pageCache.get(url)!.text);
    pageCache.delete(url);
  }
  while (pageCache.size && (pageCache.size >= 50 || cachedChars + size > LIMITS.pageCacheChars)) {
    const [oldest, t] = pageCache.entries().next().value!;
    cachedChars -= charsOf(t.text);
    pageCache.delete(oldest);
  }
  pageCache.set(url, { text, expiresAt: Date.now() + (text ? 5 * 60_000 : 30_000) });
  cachedChars += size;
}

/** Marks a page that wasn't read because the server was busy: not cached, it may be readable later. */
const BUSY = Symbol("busy");

/** Pages being read now, so claims citing the same page at once share one download. */
const reading = new Map<string, Promise<PageText | null>>();

/** The page's text, or null if it can't be read. Only public http(s) hosts are fetched (lib/safeFetch.ts). */
function fetchPageText(url: string): Promise<PageText | null> {
  const cached = pageCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.text);
  return reading.get(url) ?? startReading(url);
}

function startReading(url: string): Promise<PageText | null> {
  const pending = pageFetches
    .run(async () => ({ text: await readPage(url) }) as const)
    .then((read) => {
      // No fetch slot in time (null) or no PDF parser in time (BUSY): not cached, so a later check retries.
      if (!read || read.text === BUSY) return null;
      cachePage(url, read.text);
      return read.text;
    })
    .finally(() => reading.delete(url));
  reading.set(url, pending);
  return pending;
}

/** Fetch and extract a page's text: null if it can't be read or isn't text or a PDF. */
async function readPage(url: string): Promise<PageText | null | typeof BUSY> {
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; litmus/0.1; quote verification)" };
  const pdf = async (bytes: Uint8Array) => {
    const pages = await pdfParses.run(() => pdfPages(bytes));
    return pages ? { pages, pdf: true } : BUSY;
  };
  try {
    if (/\.pdf($|[?#])/i.test(url)) {
      const res = await safeFetchBytes(url, { headers, maxBytes: LIMITS.pdfBytes, timeoutMs: 20000 });
      if (res.status >= 200 && res.status < 300 && !res.truncated && /pdf|octet-stream/.test(res.contentType)) return await pdf(res.bytes);
      return null;
    }
    const res = await safeFetchText(url, { headers });
    if (res.status < 200 || res.status >= 300) return null;
    if (/text\/plain/i.test(res.contentType)) return { pages: [res.text], pdf: false };
    if (/text\/html/i.test(res.contentType)) return { pages: [htmlToText(res.text)], pdf: false };
    if (/application\/pdf/.test(res.contentType)) {
      const bytes = await safeFetchBytes(url, { headers, maxBytes: LIMITS.pdfBytes, timeoutMs: 20000 });
      if (!bytes.truncated) return await pdf(bytes.bytes);
    }
    return null;
  } catch {
    return null;
  }
}

/** The exact span of `haystack` that matches `quote` (ignoring case, whitespace and markup characters). */
function findVerbatim(haystack: string, quote: string): string | null {
  const at = locate(haystack, quote);
  return at ? haystack.slice(at[0], at[1]).trim() : null;
}

export interface VerifiedQuote {
  /** Page wording: the model's quote as found on the page, or the search API's own snippet, or "". */
  quote: string;
  /** True only when the model's quote itself was found on the page (not a fallback snippet). */
  verified: boolean;
  /** For a PDF: the 1-based page the quote is on. */
  page: number | null;
}

/**
 * Check `quote` against `url`. Only call this for URLs that came back from the web search
 * (never arbitrary model output), since it fetches the page.
 */
export async function verifyQuote(url: string, quote: string, citedTexts: string[]): Promise<VerifiedQuote> {
  const q = quote.trim();
  if (q) {
    for (const cited of citedTexts) {
      const hit = findVerbatim(cited, q);
      if (hit) {
        // The snippet proves the wording; for a PDF, still find the page so the link can open it.
        const page = /\.pdf($|[?#])/i.test(url) ? await pageOf(url, hit) : null;
        return { quote: hit, verified: true, page };
      }
    }
    const text = await fetchPageText(url);
    if (text)
      for (let i = 0; i < text.pages.length; i++) {
        const hit = findVerbatim(text.pages[i], q);
        if (hit) return { quote: hit, verified: true, page: text.pdf ? i + 1 : null };
      }
  }
  // The model's quote didn't check out; fall back to what the search API itself quoted from this
  // page. That is the page's wording but not necessarily about the claim, so it is not "verified".
  return { quote: citedTexts[0]?.trim() ?? "", verified: false, page: null };
}

async function pageOf(url: string, quote: string): Promise<number | null> {
  const text = await fetchPageText(url);
  if (!text?.pdf) return null;
  const i = text.pages.findIndex((p) => !!findVerbatim(p, quote));
  return i < 0 ? null : i + 1;
}

/** The verbatim quote only (see verifyQuote). */
export async function verbatimQuote(url: string, quote: string, citedTexts: string[]): Promise<string> {
  return (await verifyQuote(url, quote, citedTexts)).quote;
}
