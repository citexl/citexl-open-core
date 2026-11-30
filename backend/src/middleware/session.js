import { hasDatabase } from "../db/index.js";
import { readSessionCookie, userForSession } from "../lib/auth.js";

/** Attaches req.user (or null) from the session cookie. Never blocks a
    request — routes that require a session check req.user themselves. */
export async function attachUser(req, res, next) {
  req.user = null;
  req.hasDatabase = hasDatabase();
  if (hasDatabase()) {
    try {
      const sessionId = readSessionCookie(req);
      req.user = await userForSession(sessionId);
    } catch (err) {
      console.error("Session lookup failed:", err.message);
    }
  }
  next();
}

export function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "Please sign in first." });
  if (req.user.org_role === "none") return res.status(403).json({ error: "Your access to this organisation is suspended. Ask an owner or admin." });
  if (req.user.org_suspended && req.user.role !== "admin") return res.status(403).json({ error: "This organisation is suspended. Contact CiteXL support." });
  next();
}
