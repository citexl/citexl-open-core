/**
 * Rate limits for the sign-up, login and forgot-password endpoints (R7.1). In memory, per process: it stops a script
 * hammering one instance, which is the realistic threat for these routes; a shared store is only needed with many replicas.
 *
 *   const limiter = createLimiter({ windowMs: 15 * 60_000, max: 10 });
 *   limiter.hit("1.2.3.4")  ->  {allowed: true} | {allowed: false, retryAfterMs}
 *
 * Express middleware: limitBy("login", {windowMs, max, key: (req) => ...}). Set AUTH_RATE_LIMIT_DISABLED=true to turn
 * the limits off (tests). Failed and successful attempts both count, which is what makes it a brake and not a lockout list.
 */

export function createLimiter({ windowMs, max, now = () => Date.now() }) {
  const hits = new Map(); // key -> timestamps within the window
  let lastSweep = now();
  const sweep = (t) => {
    if (t - lastSweep < windowMs && hits.size < 5000) return;
    lastSweep = t;
    for (const [k, list] of hits) {
      const live = list.filter((x) => t - x < windowMs);
      if (live.length) hits.set(k, live);
      else hits.delete(k);
    }
  };
  return {
    hit(key) {
      const t = now();
      sweep(t);
      const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
      if (list.length >= max) {
        hits.set(key, list);
        return { allowed: false, retryAfterMs: Math.max(1, windowMs - (t - list[0])) };
      }
      list.push(t);
      hits.set(key, list);
      return { allowed: true, remaining: max - list.length };
    },
    reset(key) {
      hits.delete(key);
    },
    size: () => hits.size,
  };
}

/** The caller's address; behind Railway's proxy the first X-Forwarded-For entry is the client. */
export const clientIp = (req) => String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || req.ip || "unknown";

const disabled = () => ["true", "1"].includes(String(process.env.AUTH_RATE_LIMIT_DISABLED || "").toLowerCase());

/** Express middleware answering 429 in the legacy {error: "..."} shape the web app already reads. */
export function limitBy(name, { windowMs, max, key = clientIp }) {
  const limiter = createLimiter({ windowMs, max });
  return (req, res, next) => {
    if (disabled()) return next();
    const verdict = limiter.hit(`${name}:${key(req)}`);
    if (verdict.allowed) return next();
    const minutes = Math.max(1, Math.ceil(verdict.retryAfterMs / 60000));
    res.setHeader("Retry-After", String(Math.ceil(verdict.retryAfterMs / 1000)));
    return res.status(429).json({ error: `Too many attempts. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.` });
  };
}

export const signupLimit = limitBy("signup", { windowMs: 60 * 60_000, max: 10 });
export const loginLimit = limitBy("login", { windowMs: 15 * 60_000, max: 20 });
export const loginByEmailLimit = limitBy("login-email", { windowMs: 15 * 60_000, max: 8, key: (req) => String(req.body?.email || "").trim().toLowerCase() || clientIp(req) });
export const forgotLimit = limitBy("forgot", { windowMs: 60 * 60_000, max: 5 });
