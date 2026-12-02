import { defineMiddleware } from "astro:middleware";
import { backend, cookieOf } from "./lib/backend.js";

/* Pages are rendered on the server, and a hosted server runs in UTC, so every time on screen would read 5h30m behind India.
   The server's clock zone is set once here: APP_TIMEZONE (default Asia/Kolkata), unless the host already sets TZ itself. */
if (!process.env.TZ) process.env.TZ = process.env.APP_TIMEZONE || "Asia/Kolkata";

/** Pages that never require a session. */
const PUBLIC_PREFIXES = ["/login", "/signup", "/forgot-password", "/reset-password", "/set-password", "/check-email", "/invite/", "/verify-email", "/review/", "/r/", "/api/", "/_astro", "/favicon"];

/** The marketing site and the throwaway audit flow stay open to anonymous visitors. */
/* /ui is the chart gallery: sample numbers only, no client data, so it needs
   no session to open. */
const PUBLIC_EXACT = new Set(["/", "/ui", "/privacy", "/terms"]);

function isPublic(pathname) {
  if (PUBLIC_EXACT.has(pathname)) return true;
  if (pathname.startsWith("/audit/")) return true;
  return PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));
}

/**
 * Session resolution now happens by asking the backend, not by querying
 * Postgres here — this app no longer holds a database connection at all.
 * The browser's cookie is forwarded as-is; the backend is the only thing
 * that ever reads or writes a session row.
 */
export const onRequest = defineMiddleware(async (context, next) => {
  context.locals.user = null;

  const cookie = cookieOf(context.request);
  let sessionEnded = "";
  if (cookie) {
    try {
      const { ok, data } = await backend.get("/api/auth/me", cookie);
      if (ok) { context.locals.user = data.user; sessionEnded = data.session_ended || ""; }
    } catch (err) {
      console.error("Could not reach the backend for session lookup:", err.message);
    }
  }

  const { pathname, search } = context.url;
  // An organisation made at sign-in (Google) has no name the person chose yet: ask for it first, then carry on where they were going.
  if (context.locals.user?.org_setup_pending && pathname !== "/welcome" && pathname !== "/logout" && !pathname.startsWith("/api/") && !pathname.startsWith("/_astro") && !pathname.startsWith("/favicon")) {
    return context.redirect(`/welcome?next=${encodeURIComponent(pathname + search)}`);
  }
  // A new organisation's owner picks a plan (Free included) before seeing the app. Held here until they do.
  if (context.locals.user?.org_plan_pending && !context.locals.user.org_setup_pending && pathname !== "/choose-plan" && pathname !== "/logout" && !pathname.startsWith("/api/") && !pathname.startsWith("/_astro") && !pathname.startsWith("/favicon")) {
    return context.redirect(`/choose-plan?next=${encodeURIComponent(pathname + search)}`);
  }
  if (!isPublic(pathname) && !context.locals.user) {
    // Signed out because the account signed in on another device: say so on the sign-in page.
    const why = sessionEnded === "signed_in_elsewhere" ? "&error=signed_in_elsewhere" : "";
    return context.redirect(`/login?next=${encodeURIComponent(pathname + search)}${why}`);
  }

  return next();
});
