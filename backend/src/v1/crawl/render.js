/**
 * JavaScript rendering (R5.4): the interface, the feature flag and a no-op stub. NO browser dependency is added here.
 *
 * Flag: CRAWL_RENDER = off (default) | sample | auto
 *   off     never render. Pages whose raw HTML looks empty are still flagged (extra.facts.js_dependent) so the report can say
 *           "this page needs rendering to be measured", but nothing is launched.
 *   sample  render up to CRAWL_RENDER_SAMPLE pages (default 10) that look unrendered.
 *   auto    render every page that looks unrendered, up to CRAWL_RENDER_MAX (default 200) per crawl.
 * Rendering costs compute and time, so even with the flag on it is only used for pages where the raw HTML is nearly empty,
 * and only on tiers that allow it (crawl/tiers.js `render`).
 *
 * A renderer is any object:
 *   { name: string,
 *     available: boolean,
 *     render(url, { timeoutMs, headers, userAgent }) -> Promise<{ html: string, finalUrl: string, status: number, ms: number }> }
 * A browser-backed implementation (for example Playwright, installed separately by the operator) registers itself with
 * registerRenderer(impl). Until one is registered, the stub below answers every request with rendered:false and a reason,
 * and the crawler keeps the raw HTML it already has.
 *
 * Per page the crawler records extra.render = { mode, rendered, reason?, ms? } so the screen can show whether a page was rendered.
 */

export const RENDER_MODES = ["off", "sample", "auto"];

export function renderMode(env = process.env) {
  const mode = String(env.CRAWL_RENDER || "off").toLowerCase();
  return RENDER_MODES.includes(mode) ? mode : "off";
}

/** The no-op renderer. Safe to call; never launches anything. */
export const stubRenderer = {
  name: "stub",
  available: false,
  async render() {
    return { rendered: false, reason: "renderer_not_installed" };
  },
};

let registered = stubRenderer;
export function registerRenderer(impl) {
  if (!impl || typeof impl.render !== "function") throw new Error("A renderer needs a render(url, opts) function.");
  registered = { name: "custom", available: true, ...impl };
}
export const currentRenderer = () => registered;

/**
 * Does the raw HTML look like an empty shell that a browser would fill in? Pure.
 * Signals: very little visible text, an empty app root (#root, #__next, #app, ng-app), and scripts doing the work.
 */
export function looksUnrendered({ wordCount = 0, scripts = 0, emptyRoot = false, noscriptWarning = false } = {}) {
  if (wordCount >= 150) return false;
  if (emptyRoot) return true;
  if (noscriptWarning && wordCount < 60) return true;
  return scripts >= 3 && wordCount < 40;
}

/**
 * Decide whether to render one page and, if so, do it. Returns {html, rendered, reason, ms}. `budget` is a mutable
 * {used} counter shared across the crawl so the sample / max caps hold.
 */
export async function maybeRender({ url, html, suspect, mode = renderMode(), budget = { used: 0 }, tierAllows = true, renderer = registered, timeoutMs = 20000, userAgent }) {
  if (mode === "off") return { html, rendered: false, reason: "render_off" };
  if (!suspect) return { html, rendered: false, reason: "not_needed" };
  if (!tierAllows) return { html, rendered: false, reason: "plan_does_not_include_rendering" };
  const cap = mode === "sample" ? Number(process.env.CRAWL_RENDER_SAMPLE || 10) : Number(process.env.CRAWL_RENDER_MAX || 200);
  if (budget.used >= cap) return { html, rendered: false, reason: "render_budget_used" };
  if (!renderer?.available) return { html, rendered: false, reason: "renderer_not_installed" };
  budget.used += 1;
  try {
    const out = await renderer.render(url, { timeoutMs, userAgent });
    if (!out?.html) return { html, rendered: false, reason: "render_returned_nothing" };
    return { html: out.html, rendered: true, ms: out.ms ?? null };
  } catch (err) {
    return { html, rendered: false, reason: `render_failed:${err.message}` };
  }
}
