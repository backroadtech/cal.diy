import { md } from "@calcom/lib/markdownIt";
import DOMPurify from "dompurify";

if (typeof window == "undefined") {
  console.warn(
    "`markdownToSafeHTMLClient` should not be used on the server side. use markdownToSafeHTML instead"
  );
}

export function markdownToSafeHTMLClient(markdown: string | null) {
  if (!markdown) return "";

  const html = md.render(markdown);

  const safeHTML = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      "address", "article", "aside", "footer", "header",
      "h1", "h2", "h3", "h4", "h5", "h6",
      "main", "nav", "section", "blockquote", "dd", "div",
      "dl", "dt", "figcaption", "figure", "hr", "li",
      "menu", "ol", "p", "pre", "ul", "a", "abbr",
      "b", "bdi", "bdo", "br", "cite", "code", "data",
      "dfn", "em", "i", "kbd", "mark", "q", "rb",
      "rp", "rt", "rtc", "ruby", "s", "samp", "small",
      "span", "strong", "sub", "sup", "time", "u",
      "var", "wbr", "caption", "col", "colgroup",
      "table", "tbody", "td", "tfoot", "th", "thead", "tr",
    ],
    ALLOWED_ATTR: ["href"],
    ALLOWED_URI_REGEXP:
      /^(?:(?:https?|mailto|tel):|(?:[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$)))/i,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    SANITIZE_DOM: true,
    SANITIZE_NAMED_PROPS: true,
    RETURN_DOM_FRAGMENT: true,
  });

  for (const element of safeHTML.querySelectorAll("[href]")) {
    const href = element.getAttribute("href") || "";

    if (element.tagName.toLowerCase() !== "a") {
      element.removeAttribute("href");
      continue;
    }

    try {
      const normalized = href.replace(/[\u0000-\u0020\u007f]/g, "");

      if (/^[\\/]{2}/.test(normalized)) {
        element.removeAttribute("href");
        continue;
      }

      const url = new URL(normalized, "https://relative.invalid");

      if (!["http:", "https:", "mailto:", "tel:"].includes(url.protocol)) {
        element.removeAttribute("href");
      }
    } catch {
      element.removeAttribute("href");
    }
  }

  const container = document.createElement("div");
  container.appendChild(safeHTML);

  const sanitizedMarkup = container.innerHTML;

  let safeHTMLWithListFormatting = sanitizedMarkup
    .replace(
      /<ul>/g,
      "<ul style='list-style-type: disc; list-style-position: inside; margin-left: 12px; margin-bottom: 4px'>"
    )
    .replace(
      /<ol>/g,
      "<ol style='list-style-type: decimal; list-style-position: inside; margin-left: 12px; margin-bottom: 4px'>"
    )
    .replace(/<a\s+href=/g, "<a target='_blank' rel='noopener noreferrer' class='text-blue-500 hover:text-blue-600' href=")
    .replace(/<h1[^>]*>/g, "<h1 style='font-size: 25px; font-weight: bold; margin-bottom: 8px'>")
    .replace(/<h2[^>]*>/g, "<h2 style='font-size: 20px; font-weight: bold; margin-bottom: 8px'>");

  // Match: <li>Some text </li><li><ul>...</ul></li> or
  // Convert to: <li>Some text <ul>...</ul></li>
  safeHTMLWithListFormatting = safeHTMLWithListFormatting.replace(
    /<li>([^<]+|<strong>.*?<\/strong>)<\/li>\s*<li>\s*<ul([^>]*)>([\s\S]*?)<\/ul>\s*<\/li>/g,
    "<li>$1<ul$2>$3</ul></li>"
  );

  return DOMPurify.sanitize(safeHTMLWithListFormatting, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "style",
      "base",
      "meta",
      "link",
    ],
    FORBID_ATTR: ["srcdoc", "formaction", "action", "srcset"],
    ADD_ATTR: ["target", "rel"],
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    SANITIZE_DOM: true,
    SANITIZE_NAMED_PROPS: true,
  });
}
