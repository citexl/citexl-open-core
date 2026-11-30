/**
 * Thin client for the CiteXL backend (../../backend). Pages call this
 * instead of touching Postgres or business logic directly — the app is the
 * frontend now, the backend is the only thing that talks to the database.
 *
 * Every call forwards the incoming request's Cookie header, so the session
 * the browser already has is what authenticates server-to-server too —
 * there is no separate frontend session, just this one, proxied.
 */
const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:4322";

async function request(path, { method = "GET", cookie, body, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${BACKEND_URL}${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === "AbortError") throw new Error("The backend did not respond in time.");
    throw new Error("Could not reach the backend.");
  }
  clearTimeout(timer);

  const setCookie = res.headers.get("set-cookie");
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data, setCookie };
}

/** Astro.request.headers.get("cookie") is the one thing every call needs. */
export function cookieOf(astroRequest) {
  return astroRequest.headers.get("cookie") || "";
}

export const backend = {
  get: (path, cookie) => request(path, { cookie }),
  post: (path, body, cookie) => request(path, { method: "POST", body: body ?? {}, cookie }),
};

/**
 * The pattern nearly every audit sub-page repeats: load the report (live job
 * or saved audit), and — only for a signed-in user's saved audit — pull the
 * project's score history for the trend charts. Centralised here so each
 * page just picks the columns it needs off `history`.
 */
export async function loadAuditPage(id, astroRequest, user) {
  const cookie = cookieOf(astroRequest);
  const audit = await backend.get(`/api/audits/${id}`, cookie);
  if (!audit.ok || audit.data.status !== "done") return null;

  const { report, isSaved, projectId } = audit.data;
  let history = [];
  if (user && isSaved && projectId) {
    const res = await backend.get(`/api/projects/${projectId}/audit-history?limit=30`, cookie);
    if (res.ok) history = res.data.history;
  }
  return { report, isSaved, projectId, history, cookie };
}

export { BACKEND_URL };
