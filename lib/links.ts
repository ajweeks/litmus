// Link helpers shared by the browser and the server. Kept free of Node imports so the UI can use them.

/** A link the UI may put in an href: only web URLs, never javascript: or data: schemes. */
export function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Whether `raw` is a path on this site, safe to navigate to from a query parameter: it starts with
 * one `/`, and has no backslash, whitespace or control character anywhere. Browsers read `\` as `/`
 * and drop tabs and newlines from URLs, so `/\t/evil.example` would otherwise land on `//evil.example`.
 */
export function isSameSitePath(raw: string | null | undefined): raw is string {
  return !!raw && raw.startsWith("/") && !raw.startsWith("//") && !/[\\\s\x00-\x1f\x7f]/.test(raw);
}

/**
 * The URL without `utm_*` tracking parameters. Search APIs add their own (OpenAI's web search
 * appends `utm_source=openai`), and they shouldn't be passed on to the sites we link to.
 * Anything that isn't a parseable web URL is returned unchanged.
 */
export function stripTracking(url: string): string {
  if (!isHttpUrl(url) || !/[?&]utm_/i.test(url)) return url;
  const u = new URL(url);
  for (const key of [...u.searchParams.keys()]) if (/^utm_/i.test(key)) u.searchParams.delete(key);
  return u.toString();
}

/** Link that scrolls to and highlights `quote` on the page (a URL text fragment). */
export function withTextFragment(url: string, quote: string): string {
  // A URL that isn't a web address never becomes a link target.
  if (!isHttpUrl(url)) return "#";
  // Verdicts saved before tracking was stripped at parse time still carry it.
  url = stripTracking(url);
  const words = quote.replace(/\s+/g, " ").trim().split(" ");
  if (!quote.trim() || /:~:text=/.test(url)) return url;
  // Text fragments must match exactly, so long quotes use "start,end" with a few words from each end.
  // These characters have meaning inside the directive and must be percent-encoded.
  const enc = (s: string) => encodeURIComponent(s).replace(/-/g, "%2D").replace(/,/g, "%2C").replace(/&/g, "%26");
  const directive =
    words.length > 10 ? `${enc(words.slice(0, 4).join(" "))},${enc(words.slice(-4).join(" "))}` : enc(words.join(" "));
  return `${url}${url.includes("#") ? "" : "#"}:~:text=${directive}`;
}

/**
 * A URL reduced to the page it names, for telling whether two links point at the same source:
 * the scheme, `www.` and mobile `m.` prefixes, the fragment, tracking parameters and a trailing
 * slash don't make a different page. Anything that isn't a web URL is returned trimmed.
 */
export function sourceKey(url: string): string {
  if (!isHttpUrl(url)) return url.trim();
  const u = new URL(stripTracking(url.trim()));
  const host = u.hostname.toLowerCase().replace(/^(www\d*|m|mobile)\./, "");
  u.searchParams.sort();
  const query = u.searchParams.toString();
  return `${host}${u.pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`;
}

/** Web addresses written in a text: markdown links, `<autolinks>` and bare URLs, in order, each once. */
export function urlsInText(text: string): string[] {
  return [...new Set(webLinks(text))];
}

function* webLinks(text: string) {
  // A bare URL runs to whitespace or a bracket; sentence punctuation at its end isn't part of it.
  for (const m of text.matchAll(/https?:\/\/[^\s<>()[\]{}"'`]+(?:\([^\s<>()]*\)[^\s<>()[\]{}"'`]*)*/gi)) {
    const url = m[0].replace(/[.,;:!?*_~]+$/, "");
    if (isHttpUrl(url)) yield url;
  }
}

/** Hosts whose links only redirect to the real page (Gemini's grounding), so they name no source. */
const REDIRECT_HOSTS = /(^|\.)vertexaisearch\.cloud\.google\.com$/i;

/** At most this many sources are kept for one answer. */
const ANSWER_SOURCES = 40;

/**
 * The pages an answer relied on: what its provider reported it cited, the pages it fetched, and
 * the links it wrote. Web URLs only, without tracking, each page once, at most 40, cited ones first.
 */
export function answerSources(a: { content?: string; cited?: Iterable<string>; fetched?: Iterable<string> }): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  // Stop scanning the answer once the prompt has enough distinct pages.
  for (const group of [a.cited ?? [], a.fetched ?? [], webLinks(a.content ?? "")]) {
    for (const raw of group) {
      const url = stripTracking(raw.trim());
      if (url.length > 2000 || !isHttpUrl(url) || REDIRECT_HOSTS.test(new URL(url).hostname)) continue;
      const key = sourceKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(url);
      if (out.length === ANSWER_SOURCES) return out;
    }
  }
  return out;
}
