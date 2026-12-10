import type { Components } from "react-markdown";
import { isHttpUrl } from "@/lib/links";

/**
 * How model-written markdown renders links and images. Images become links: loading one would
 * send a request to wherever the model pointed, and a model steered by a hostile page can put the
 * conversation in that URL (the page's CSP blocks other origins' images anyway, see next.config.ts).
 * Links open in a new tab without a referrer, so the chat keeps streaming and its URL stays here.
 */
export const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, title, children }) =>
    href && isHttpUrl(href) ? (
      <a href={href} title={title} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    ) : (
      <a href={href} title={title}>
        {children}
      </a>
    ),
  img: ({ src, alt }) => {
    const label = `[image${alt ? `: ${alt}` : ""}]`;
    return typeof src === "string" && isHttpUrl(src) ? (
      <a href={src} target="_blank" rel="noreferrer noopener">
        {label}
      </a>
    ) : (
      <span>{label}</span>
    );
  },
};
