import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { flattenJsonLd, parseJsonLdBlocks, typesOf, nodeTypes, hasValue } from "./schema-validate.js";

/**
 * Page extraction (cheerio) and URL helpers shared by the crawler and the seo.* rules. extractPage() is pure: HTML in,
 * the pages columns plus the `extra` JSON out. URL policy: fragments and tracking parameters are stripped, parameters are
 * sorted, the host is lower-cased, the root path is "/", and every other path keeps the trailing slash the site uses.
 */

const TRACKING = /^(utm_|mc_|pk_)|^(gclid|fbclid|msclkid|yclid|_ga|_gl|igshid|ref_src)$/i;
export const DEFAULT_FILTER_PARAMS = new Set(["q", "query", "search", "s", "topic", "tag", "category", "cat", "filter", "sort", "order", "page", "view"]);
const ASSET_EXT = /\.(?:jpe?g|png|gif|webp|avif|svg|ico|css|m?js|json|xml|txt|pdf|zip|gz|mp4|webm|mp3|woff2?|ttf|eot|map|docx?|xlsx?|pptx?)$/i;

/**
 * Strips filter and facet query parameters from a crawl URL so `/work?q=azure` and `/work?q=cloud` fold into `/work`.
 * Keeps non-filter parameters (e.g. `?id=123`) intact. Returns `{ url, folded }`.
 */
export function foldFilterUrl(href, { extraParams = [], keepParams = [], enabled = true } = {}) {
  const norm = normalizeUrl(href);
  if (!norm || !enabled) return { url: norm, folded: false };
  try {
    const u = new URL(norm);
    const keepSet = new Set(keepParams.map((k) => String(k).toLowerCase()));
    const dropSet = new Set([...DEFAULT_FILTER_PARAMS, ...extraParams.map((k) => String(k).toLowerCase())]);
    const kept = [];
    let folded = false;
    for (const [k, v] of u.searchParams) {
      const lower = k.toLowerCase();
      if (!keepSet.has(lower) && dropSet.has(lower)) folded = true;
      else kept.push([k, v]);
    }
    if (!folded) return { url: norm, folded: false };
    u.search = "";
    for (const [k, v] of kept) u.searchParams.append(k, v);
    return { url: u.href, folded: true };
  } catch {
    return { url: norm, folded: false };
  }
}

export function normalizeUrl(href, base) {
  let u;
  try {
    u = new URL(String(href).trim(), base);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  u.username = "";
  u.password = "";
  const keep = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  u.search = "";
  for (const [k, v] of keep) u.searchParams.append(k, v);
  return u.href;
}

export const hostOf = (url) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
};
export const pathOf = (url) => {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return "";
  }
};
export const isCrawlableUrl = (url) => {
  try {
    return !ASSET_EXT.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

const BLOCKS = "p, div, li, ul, ol, h1, h2, h3, h4, h5, h6, section, article, aside, header, footer, nav, main, tr, td, th, br, a, button, label, blockquote, pre, dt, dd, figcaption, summary";
const collapse = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const toDate = (s) => {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

function metaContent($, key, attr = "name") {
  let found = null;
  $("meta").each((_, el) => {
    if (found !== null) return;
    if (String($(el).attr(attr) || "").toLowerCase() === key) found = $(el).attr("content") ?? "";
  });
  return found;
}

function pickModified(nodes, $, headers) {
  for (const n of nodes) {
    const d = toDate(n.dateModified);
    if (d) return { date: d, source: "jsonld" };
  }
  const meta = toDate(metaContent($, "article:modified_time", "property"));
  if (meta) return { date: meta, source: "meta" };
  const header = toDate(headers["last-modified"]);
  if (header) return { date: header, source: "header" };
  return { date: null, source: null };
}

/**
 * @param {{html: string, url: string, headers?: Record<string,string>}} input  `url` is the final URL (base for relative links).
 * @returns {{columns: object, extra: object}} columns map 1:1 to pages columns (except depth/inbound, computed after the crawl).
 */
export function extractPage({ html, url, headers = {} }) {
  const $ = cheerio.load(html || "");
  const resolve = (href) => normalizeUrl(href, url);
  const host = hostOf(url);

  const ldBlocks = $("script[type]")
    .filter((_, el) => /ld\+json/i.test($(el).attr("type") || ""))
    .map((_, el) => $(el).text())
    .get();
  const { objects: jsonld, errors: jsonldErrors } = parseJsonLdBlocks(ldBlocks);
  const nodes = jsonld.flatMap((o) => flattenJsonLd(o));
  const microdata = [];
  $("[itemtype]").each((_, el) => {
    for (const t of String($(el).attr("itemtype")).split(/\s+/)) {
      const bare = t.split("/").filter(Boolean).pop();
      if (bare) microdata.push(bare);
    }
  });
  const schemaTypes = [...new Set([...typesOf(nodes), ...microdata])];

  const internal = new Set();
  const external = new Set();
  $("a[href]").each((_, el) => {
    const raw = String($(el).attr("href") || "").trim();
    if (!raw || raw.startsWith("#")) return;
    const abs = resolve(raw);
    if (!abs) return;
    if (hostOf(abs) === host) {
      if (abs !== url) internal.add(abs);
    } else {
      external.add(abs);
    }
  });

  const outline = [];
  $("h1,h2,h3,h4,h5,h6").each((_, el) => {
    outline.push({ level: Number(el.tagName[1]), text: collapse($(el).text()).slice(0, 200) });
  });

  const canonicalHref = $("link[rel~='canonical']").first().attr("href");
  const robotsMeta = metaContent($, "robots");
  const hreflang = $("link[rel='alternate'][hreflang]")
    .map((_, el) => ({ lang: $(el).attr("hreflang"), href: resolve($(el).attr("href") || "") }))
    .get();
  const og = {};
  $("meta[property^='og:']").each((_, el) => {
    og[String($(el).attr("property")).slice(3)] = $(el).attr("content") ?? "";
  });

  const authorLinks = $("a[rel~='author']")
    .map((_, el) => ({ href: resolve($(el).attr("href") || ""), text: collapse($(el).text()).slice(0, 100) }))
    .get();
  const itempropAuthor = $("[itemprop='author']").map((_, el) => collapse($(el).text()).slice(0, 100)).get().filter(Boolean);
  const byline = $(".byline, [class*='byline'], [class*='author-name']").map((_, el) => collapse($(el).text()).slice(0, 100)).get().filter(Boolean);
  const jsonldAuthor = nodes.some((n) => hasValue(n.author));
  const authorSignals = {
    rel_author: authorLinks,
    itemprop_author: itempropAuthor,
    byline,
    jsonld_author: jsonldAuthor,
    has_author: authorLinks.length > 0 || itempropAuthor.length > 0 || byline.length > 0 || jsonldAuthor,
  };

  const dataSnippetCount = $("[data-snippet], [data-nosnippet]").length;
  const modified = pickModified(nodes, $, headers);

  const title = collapse($("title").first().text()) || null;
  const description = metaContent($, "description");

  $("script, style, noscript, template, svg, iframe").remove();
  $(BLOCKS).after(" "); // so adjacent blocks do not fuse into one word
  const text = collapse($("body").text() || $.root().text());
  const words = text ? text.split(" ") : [];

  return {
    columns: {
      canonical: canonicalHref ? resolve(canonicalHref) : null,
      robots_meta: robotsMeta == null ? null : collapse(robotsMeta).toLowerCase(),
      title,
      meta_description: description == null ? null : collapse(description),
      h1_count: outline.filter((h) => h.level === 1).length,
      heading_outline: outline,
      schema_types: schemaTypes,
      word_count: words.length,
      content_hash: crypto.createHash("sha256").update(text.toLowerCase()).digest("hex"),
      date_modified: modified.date,
    },
    extra: {
      is_html: true,
      lang: $("html").attr("lang") || null,
      hreflang,
      og,
      jsonld,
      jsonld_errors: jsonldErrors,
      links: { internal: [...internal], external: [...external] },
      text_excerpt: text.slice(0, 600),
      first_screen_text: words.slice(0, 200).join(" "),
      author_signals: authorSignals,
      data_snippet_count: dataSnippetCount,
      date_modified_source: modified.source,
    },
  };
}

// --- helpers the rules share ---

export const isRedirectStatus = (s) => s >= 300 && s < 400;
/** A fetched, parsed 2xx HTML page: the population the content rules judge. */
export const isHtmlOk = (p) => p.status >= 200 && p.status < 300 && p.extra?.is_html !== false;
export const isNoindex = (p) => {
  const meta = String(p.robots_meta || "").toLowerCase();
  const header = String(p.extra?.headers?.x_robots_tag || "").toLowerCase();
  return /\bnoindex\b|\bnone\b/.test(meta) || /\bnoindex\b|\bnone\b/.test(header);
};
export const isHomepage = (p) => p.depth === 0 && isHtmlOk(p);
export const pageTypes = (p) => (Array.isArray(p.schema_types) ? p.schema_types : []);
export const isArticle = (p) =>
  pageTypes(p).some((t) => ["Article", "BlogPosting", "NewsArticle", "TechArticle"].includes(t)) || /\/(blog|news|articles?|insights|posts?)\/[^/]/i.test(pathOf(p.url));
export { nodeTypes };
