import { registerRenderer, currentRenderer } from "./render.js";

/**
 * JavaScript rendering through a headless-browser service over HTTP. Nothing browser-shaped runs inside the backend: the operator
 * runs a Browserless-compatible service (for example the ghcr.io/browserless/chromium image on Railway) and sets
 *   RENDER_URL    base URL of that service, e.g. https://render.up.railway.app  (POST {url} to /content returns the rendered HTML)
 *   RENDER_TOKEN  its token, when it has one
 *   CRAWL_RENDER  off (default) | sample | auto   (see render.js: only pages whose raw HTML looks like an empty shell are rendered)
 * Without RENDER_URL the crawler keeps working on raw HTML and flags pages that need rendering.
 */
export function httpRenderer({ endpoint, token = "", fetchImpl = fetch }) {
  const base = new URL(endpoint);
  if (!/\/content\/?$/.test(base.pathname)) base.pathname = base.pathname.replace(/\/$/, "") + "/content";
  if (token) base.searchParams.set("token", token);
  return {
    name: "http",
    available: true,
    async render(url, { timeoutMs = 20000, userAgent } = {}) {
      const started = Date.now();
      const res = await fetchImpl(base, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/html" },
        body: JSON.stringify({ url, gotoOptions: { waitUntil: "networkidle2", timeout: timeoutMs }, ...(userAgent ? { userAgent } : {}) }),
        signal: AbortSignal.timeout(timeoutMs + 5000),
      });
      if (!res.ok) throw new Error(`render service answered ${res.status}`);
      const html = await res.text();
      return { html, finalUrl: url, status: res.status, ms: Date.now() - started };
    },
  };
}

/** Register the HTTP renderer when RENDER_URL is set. Safe to call many times. Returns the renderer in force. */
export function registerRendererFromEnv(env = process.env, fetchImpl = fetch) {
  if (env.RENDER_URL && !currentRenderer().available) {
    try { registerRenderer(httpRenderer({ endpoint: env.RENDER_URL, token: env.RENDER_TOKEN || "", fetchImpl })); } catch { /* a bad URL leaves the stub in place */ }
  }
  return currentRenderer();
}
