import type { APIRoute } from "astro";
import { BACKEND_URL } from "../../lib/backend.js";

export const prerender = false;

/**
 * Forwards any `/api/*` request hitting this app's own origin straight to
 * the real backend and relays the response back verbatim (status, body, and
 * any Set-Cookie) — a thin proxy, not logic.
 *
 * Client-side pages now call the backend's public URL directly (see
 * PUBLIC_BACKEND_URL and the `credentials: "include"` fetches throughout
 * app/src/pages), so this route isn't on that path anymore. It stays as a
 * fallback for anything still requesting a same-origin `/api/*` path.
 * Server-side frontmatter code calls lib/backend.js directly and never
 * touches this file either way.
 */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]);

async function proxy({ request, url }: Parameters<APIRoute>[0]) {
  const target = `${BACKEND_URL}${url.pathname}${url.search}`;
  const headers = new Headers();
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const authorization = request.headers.get("authorization");
  if (authorization) headers.set("authorization", authorization);

  const hasBody = !["GET", "HEAD"].includes(request.method);
  let res: Response;
  try {
    res = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? await request.arrayBuffer() : undefined,
      redirect: "manual", // a 302 (for example to Google's sign-in) must reach the browser, not be followed here
    });
  } catch (err) {
    // The backend is down or unreachable — surface a clear, bounded error
    // instead of letting the exception crash this request (or, if unhandled,
    // the whole SSR process along with every other in-flight request).
    console.error("Backend proxy request failed:", (err as Error).message);
    return new Response(JSON.stringify({ error: "Could not reach the backend service." }), {
      status: 502,
      headers: { "content-type": "application/json" },
    });
  }

  const outHeaders = new Headers();
  for (const [key, value] of res.headers.entries()) {
    if (!HOP_BY_HOP.has(key.toLowerCase())) outHeaders.append(key, value);
  }
  return new Response(res.body, { status: res.status, headers: outHeaders });
}

export const GET: APIRoute = proxy;
export const POST: APIRoute = proxy;
export const PUT: APIRoute = proxy;
export const PATCH: APIRoute = proxy;
export const DELETE: APIRoute = proxy;
