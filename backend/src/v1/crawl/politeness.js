/**
 * Politeness and speed (pure, no network, clock and sleep injectable so tests need no real waiting).
 *
 *  - HostGate: a per-host minimum gap between request starts. Slots are reserved synchronously, so many workers asking at
 *    once still leave the gap between them. A robots Crawl-delay raises the gap for that host; a 429 pushes the host back.
 *  - AdaptiveConcurrency: halves the number of parallel requests when a window of responses is slow or error-heavy, and
 *    adds one back when a whole window is fast and clean.
 *  - backoffMs / parseRetryAfter / isRetryable / withRetry: retry with exponential backoff and jitter, honouring Retry-After.
 *  - conditionalHeaders: If-None-Match / If-Modified-Since from what the last crawl stored, so an unchanged page costs a 304.
 */

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class HostGate {
  constructor({ minDelayMs = 0, maxDelayMs = 10000, now = Date.now, sleep = defaultSleep } = {}) {
    this.minDelayMs = minDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.now = now;
    this.sleep = sleep;
    this.delays = new Map(); // host -> ms from robots Crawl-delay
    this.next = new Map(); // host -> earliest start of the next request
  }

  /** Crawl-delay is declared in seconds; the gap is capped so a hostile value cannot stall a crawl for hours. */
  setCrawlDelay(host, seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.delays.set(host, Math.min(this.maxDelayMs, Math.round(seconds * 1000)));
  }

  delayFor(host) {
    return Math.max(this.minDelayMs, this.delays.get(host) || 0);
  }

  /** Pushes the whole host back (after a 429 or a Retry-After). */
  penalise(host, ms) {
    const until = this.now() + Math.min(ms, this.maxDelayMs * 3);
    this.next.set(host, Math.max(this.next.get(host) || 0, until));
  }

  /** Resolves when this caller may start a request to `host`. Returns the milliseconds waited. */
  async wait(host) {
    const gap = this.delayFor(host);
    const now = this.now();
    const slot = Math.max(now, this.next.get(host) || 0);
    this.next.set(host, slot + gap);
    const waitMs = slot - now;
    if (waitMs > 0) await this.sleep(waitMs);
    return Math.max(0, waitMs);
  }
}

export class AdaptiveConcurrency {
  constructor({ min = 1, max = 8, start = 4, window = 10, slowMs = 3000, fastMs = 800, errorRate = 0.25 } = {}) {
    Object.assign(this, { min, max, window, slowMs, fastMs, errorRate });
    this.current = Math.min(max, Math.max(min, start));
    this.samples = [];
    this.history = []; // [{limit, reason}] for the coverage report
  }

  get limit() {
    return this.current;
  }

  /** result: {ms, status, error}. A server error, a 429 or a transport error counts as a failure. */
  record({ ms = 0, status = null, error = null } = {}) {
    this.samples.push({ ms, failed: Boolean(error) || status == null || status === 429 || status >= 500 });
    if (this.samples.length < this.window) return this.current;
    const n = this.samples.length;
    const failures = this.samples.filter((s) => s.failed).length / n;
    const avg = this.samples.reduce((sum, s) => sum + s.ms, 0) / n;
    this.samples = [];
    if (failures >= this.errorRate || avg > this.slowMs) {
      const next = Math.max(this.min, Math.floor(this.current / 2));
      if (next !== this.current) this.history.push({ from: this.current, to: next, reason: failures >= this.errorRate ? "errors" : "slow" });
      this.current = next;
    } else if (failures === 0 && avg < this.fastMs && this.current < this.max) {
      this.history.push({ from: this.current, to: this.current + 1, reason: "fast" });
      this.current += 1;
    }
    return this.current;
  }
}

/** Exponential backoff with jitter: between half and the full exponential step, capped. */
export function backoffMs(attempt, { base = 400, cap = 8000, random = Math.random } = {}) {
  const step = Math.min(cap, base * 2 ** attempt);
  return Math.round(step / 2 + random() * (step / 2));
}

/** Retry-After as milliseconds: whole seconds or an HTTP date. null when absent or unreadable. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

const PERMANENT_ERRORS = /ENOTFOUND|EAI_AGAIN|CERT|SELF_SIGNED|ERR_TLS|UNABLE_TO_VERIFY|invalid url/i;
/** A response worth trying again: transport failure (not DNS or TLS), a timeout, 408/425/429 or a 5xx that means "try later". */
export function isRetryable(result) {
  if (result.status == null) return !PERMANENT_ERRORS.test(String(result.error || ""));
  return [408, 425, 429, 500, 502, 503, 504].includes(result.status);
}

/**
 * Runs attemptFn(attempt) until it returns something not worth retrying, or `retries` extra attempts are used.
 * Returns the last result with `attempts` set.
 */
export async function withRetry(attemptFn, { retries = 0, sleep = defaultSleep, random = Math.random, base = 400, cap = 8000, onRetry } = {}) {
  for (let attempt = 0; ; attempt++) {
    const result = await attemptFn(attempt);
    if (attempt >= retries || !isRetryable(result)) return { ...result, attempts: attempt + 1 };
    const wait = Math.max(parseRetryAfter(result.headers?.["retry-after"]) ?? 0, backoffMs(attempt, { base, cap, random }));
    onRetry?.(result, attempt, wait);
    await sleep(Math.min(wait, cap * 3));
  }
}

/** Validators from the previous crawl of this URL (pages.extra.headers). Empty object when there are none. */
export function conditionalHeaders(prevExtra) {
  const h = prevExtra?.headers || {};
  const out = {};
  if (h.etag) out["if-none-match"] = h.etag;
  if (h.last_modified) out["if-modified-since"] = h.last_modified;
  return out;
}

/** The gap to leave between requests to one host: the larger of the configured delay and robots Crawl-delay, in ms. */
export const effectiveDelayMs = (configMs, robotsSeconds, capMs = 10000) =>
  Math.min(capMs, Math.max(Number(configMs) || 0, robotsSeconds == null ? 0 : Math.round(robotsSeconds * 1000)));
