import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { normalizeUrl } from "./extract.js";
import { looksUnrendered } from "./render.js";

/**
 * Richer page facts (R5.3). computePageFacts() is pure: HTML, final URL and response headers in, one JSON object out.
 * The crawler stores it as pages.extra.facts; the rules in rules/crawl/ and crawl/site-analysis.js read it. Adding a fact
 * never changes an existing column or the existing extra keys.
 *
 * facts = {
 *   version, weight:{html_bytes, response_ms, text_bytes, text_ratio},
 *   canonical:{count, hrefs[], self, in_body},
 *   hreflang:{entries:[{lang, href, valid}], invalid[], duplicates[], self_ref, x_default},
 *   pagination:{prev, next},
 *   images:{total, missing_alt, empty_alt, no_dimensions, lazy, missing_alt_sample[], sources[]},
 *   mixed_content:{active[], passive[], total},          // only on https pages
 *   security_headers:{hsts, hsts_max_age, csp, frame_protection, nosniff, referrer_policy, permissions_policy, x_powered_by},
 *   meta_refresh, viewport, main_hash, simhash,
 *   js_dependent:{scripts, text_words, empty_root, suspect}
 * }
 */

const BOILERPLATE = "nav, header, footer, aside, script, style, noscript, template, svg, iframe, form";
const LANG_CODE = /^(x-default|[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|[0-9]{3}))?)$/i;
const TOKEN = /[\p{L}\p{N}]+/gu;
const cap = (list, n) => list.slice(0, n);

/** 64-bit simhash of the text over 3-word shingles, as 16 hex characters. null for text too short to compare. */
export function simhash(text, { shingle = 3, minTokens = 30 } = {}) {
  const tokens = String(text || "").toLowerCase().match(TOKEN) || [];
  if (tokens.length < minTokens) return null;
  const weights = new Array(64).fill(0);
  const count = Math.max(1, tokens.length - shingle + 1);
  for (let i = 0; i < count; i++) {
    const gram = tokens.slice(i, i + shingle).join(" ");
    const h = crypto.createHash("md5").update(gram).digest().readBigUInt64BE(0);
    for (let bit = 0; bit < 64; bit++) weights[bit] += (h >> BigInt(bit)) & 1n ? 1 : -1;
  }
  let out = 0n;
  for (let bit = 0; bit < 64; bit++) if (weights[bit] > 0) out |= 1n << BigInt(bit);
  return out.toString(16).padStart(16, "0");
}

/** Number of differing bits between two simhashes. */
export function hamming(a, b) {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

function securityHeaders(headers) {
  const h = headers || {};
  const csp = h["content-security-policy"] || null;
  const hsts = h["strict-transport-security"] || null;
  const maxAge = hsts ? Number((/max-age=(\d+)/i.exec(hsts) || [])[1]) : null;
  return {
    hsts: Boolean(hsts),
    hsts_max_age: Number.isFinite(maxAge) ? maxAge : null,
    csp: Boolean(csp),
    frame_protection: Boolean(h["x-frame-options"]) || /frame-ancestors/i.test(csp || ""),
    nosniff: /nosniff/i.test(h["x-content-type-options"] || ""),
    referrer_policy: Boolean(h["referrer-policy"]),
    permissions_policy: Boolean(h["permissions-policy"] || h["feature-policy"]),
    x_powered_by: h["x-powered-by"] || null,
  };
}

/**
 * @param {{html: string, url: string, headers?: object, ms?: number|null}} input  `url` is the final URL of the page.
 */
export function computePageFacts({ html, url, headers = {}, ms = null }) {
  const $ = cheerio.load(html || "");
  const resolve = (href) => (href && String(href).trim() ? normalizeUrl(href, url) : null);
  const isHttps = String(url).startsWith("https:");

  // canonical: count every tag, note any that sit outside <head> (search engines ignore those)
  const canonTags = $("link[rel~='canonical']");
  const canonHrefs = canonTags.map((_, el) => resolve($(el).attr("href"))).get().filter(Boolean);
  const sameUrl = (a, b) => String(a).replace(/\/$/, "") === String(b).replace(/\/$/, "");
  const canonical = {
    count: canonTags.length,
    hrefs: cap(canonHrefs, 5),
    self: canonHrefs.length > 0 && canonHrefs.every((c) => sameUrl(c, url)),
    in_body: canonTags.toArray().some((el) => $(el).closest("head").length === 0),
  };

  // hreflang
  const entries = $("link[rel='alternate'][hreflang]")
    .map((_, el) => {
      const lang = String($(el).attr("hreflang") || "").trim();
      return { lang, href: resolve($(el).attr("href") || ""), valid: LANG_CODE.test(lang) };
    })
    .get();
  const seenLang = new Set();
  const duplicates = [];
  for (const e of entries) {
    const key = e.lang.toLowerCase();
    if (seenLang.has(key) && !duplicates.includes(key)) duplicates.push(key);
    seenLang.add(key);
  }
  const hreflang = {
    entries: cap(entries, 60),
    invalid: entries.filter((e) => !e.valid).map((e) => e.lang).slice(0, 10),
    duplicates,
    self_ref: entries.some((e) => e.href && sameUrl(e.href, url)),
    x_default: entries.some((e) => e.lang.toLowerCase() === "x-default"),
  };

  const rel = (name) => resolve($(`link[rel~='${name}']`).first().attr("href") || $(`a[rel~='${name}']`).first().attr("href")) || null;
  const pagination = { prev: rel("prev"), next: rel("next") };

  // images
  const imgs = $("img").toArray();
  const sources = [];
  let missingAlt = 0, emptyAlt = 0, noDims = 0, lazy = 0;
  const missingSample = [];
  for (const el of imgs) {
    const node = $(el);
    const src = node.attr("src") || node.attr("data-src") || "";
    const abs = src && !/^data:/i.test(src) ? resolve(src) : null;
    if (abs && sources.length < 40) sources.push(abs);
    const alt = node.attr("alt");
    const decorative = /^(presentation|none)$/i.test(node.attr("role") || "") || node.attr("aria-hidden") === "true";
    if (alt === undefined && !decorative) {
      missingAlt++;
      if (abs && missingSample.length < 10) missingSample.push(abs);
    } else if (alt !== undefined && alt.trim() === "") emptyAlt++;
    if (!node.attr("width") || !node.attr("height")) noDims++;
    if (/^lazy$/i.test(node.attr("loading") || "")) lazy++;
  }
  const images = { total: imgs.length, missing_alt: missingAlt, empty_alt: emptyAlt, no_dimensions: noDims, lazy, missing_alt_sample: missingSample, sources };

  // mixed content: explicit http:// references on an https page
  const mixed = { active: [], passive: [], total: 0 };
  if (isHttps) {
    const plain = (v) => typeof v === "string" && /^http:\/\//i.test(v.trim());
    const scan = (selector, attr, kind) =>
      $(selector).each((_, el) => {
        const v = $(el).attr(attr);
        if (!plain(v)) return;
        mixed.total++;
        if (mixed[kind].length < 10) mixed[kind].push(v.trim());
      });
    scan("script[src]", "src", "active");
    scan("link[rel~='stylesheet'][href]", "href", "active");
    scan("iframe[src], object[data], embed[src]", "src", "active");
    scan("img[src]", "src", "passive");
    scan("source[src], video[src], audio[src]", "src", "passive");
  }

  const refresh = $("meta[http-equiv]")
    .filter((_, el) => String($(el).attr("http-equiv")).toLowerCase() === "refresh")
    .first()
    .attr("content") || null;
  const viewport = $("meta[name='viewport']").length > 0;
  const scripts = $("script").length;
  const emptyRoot = $("#root, #__next, #app, #___gatsby, [ng-app], [data-reactroot]").toArray().some((el) => $(el).text().trim().length < 20);
  const noscriptWarning = /enable javascript|requires javascript|javascript is (disabled|required)/i.test($("noscript").text());

  // main text (boilerplate stripped) for the duplicate checks and the weight ratio
  const htmlBytes = Buffer.byteLength(html || "");
  $(BOILERPLATE).remove();
  const main = ($("main").length ? $("main").text() : $("body").text() || $.root().text()).replace(/\s+/g, " ").trim().toLowerCase();
  const words = main ? main.split(" ").length : 0;

  return {
    version: 1,
    weight: { html_bytes: htmlBytes, response_ms: ms, text_bytes: Buffer.byteLength(main), text_ratio: htmlBytes ? Math.round((Buffer.byteLength(main) / htmlBytes) * 1000) / 1000 : null },
    canonical,
    hreflang,
    pagination,
    images,
    mixed_content: mixed,
    security_headers: securityHeaders(headers),
    meta_refresh: refresh,
    viewport,
    main_hash: words >= 20 ? crypto.createHash("sha1").update(main).digest("hex") : null,
    simhash: simhash(main),
    js_dependent: { scripts, text_words: words, empty_root: emptyRoot, suspect: looksUnrendered({ wordCount: words, scripts, emptyRoot, noscriptWarning }) },
  };
}

