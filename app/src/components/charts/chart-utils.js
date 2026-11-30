/**
 * Pure helpers for the chart kit (no DOM, no Astro). Every chart component calls these on the server to turn data
 * into SVG geometry, so what is drawn is always to scale. Plain JS so it can be exercised with a node one-liner.
 *
 * Conventions used by every chart:
 *  - A rate or share is a number 0 to 100. A missing value is `null` and is shown as "n/a", never as 0.
 *  - A null in a series is a GAP: the line breaks there, it is never joined across and never plotted as 0.
 *  - n is the sample size behind a number. Under THIN_BELOW (20) answers the chart says so.
 */

export const THIN_BELOW = 20;

/** Score bands, the same edges as backend/src/v1/data/score-bands.js (whole-number bands). */
export const BANDS = [
  { band: "Weak", from: 0, to: 30, tone: "bad" },
  { band: "Fair", from: 31, to: 70, tone: "warn" },
  { band: "Good", from: 71, to: 90, tone: "good" },
  { band: "Excellent", from: 91, to: 100, tone: "great" },
];

export function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function sum(list) {
  let t = 0;
  for (const v of list) if (isNum(v)) t += v;
  return t;
}

/** Band for a 0 to 100 score, or null when there is no score. */
export function bandOf(score) {
  if (!isNum(score)) return null;
  const whole = Math.floor(clamp(score, 0, 100));
  return BANDS.find((b) => whole <= b.to) || BANDS[BANDS.length - 1];
}

/* ---------- number and date formatting ---------- */

export function fmtPct(v, dp = 0) {
  if (!isNum(v)) return "n/a";
  const f = dp > 0 ? v.toFixed(dp) : String(Math.round(v));
  return `${f}%`;
}

export function fmtInt(v) {
  if (!isNum(v)) return "n/a";
  return Math.round(v).toLocaleString("en-US");
}

export function fmtCompact(v) {
  if (!isNum(v)) return "n/a";
  const a = Math.abs(v);
  if (a >= 1e6) return `${trim(v / 1e6)}M`;
  if (a >= 1e4) return `${trim(v / 1e3)}k`;
  if (a >= 1e3) return `${trim(v / 1e3)}k`;
  return String(Math.round(v));
}

function trim(n) {
  const s = n.toFixed(n >= 100 ? 0 : 1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

export function fmtUsd(v) {
  if (!isNum(v)) return "n/a";
  if (v === 0) return "$0.00";
  return `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Parse "YYYY-MM-DD" (or a longer ISO string) as a UTC day. NaN when it is not a date. */
export function parseDay(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(s)) return NaN;
  return Date.parse(`${s.slice(0, 10)}T00:00:00Z`);
}

/** "Aug 6" (short) or "Thu, Aug 6" (long). Anything that is not a date is returned as it came. */
export function fmtDate(s, style = "short") {
  const t = parseDay(s);
  if (!Number.isFinite(t)) return String(s ?? "");
  const d = new Date(t);
  const base = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return style === "long" ? `${DAYS[d.getUTCDay()]}, ${base}` : base;
}

export function fmtDelta(v, unit = "") {
  if (!isNum(v)) return "n/a";
  const r = Math.round(v * 10) / 10;
  if (r === 0) return `0${unit}`;
  return `${r > 0 ? "+" : "−"}${Math.abs(r)}${unit}`;
}

/** Plain-language ordinal: 1st, 2nd, 3rd, 4th. */
export function ordinal(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10 > 3 ? 0 : n % 10] || "th"}`;
}

/* ---------- scales and ticks ---------- */

/** Round a span to a friendly step (1, 2, 5, 10 times a power of ten). */
export function niceStep(span, count) {
  if (!(span > 0)) return 1;
  const raw = span / Math.max(1, count);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / pow;
  const f = m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10;
  return f * pow;
}

/** { min, max, ticks } covering [lo, hi] with about `count` ticks on round numbers. */
export function niceTicks(lo, hi, count = 4) {
  if (!isNum(lo) || !isNum(hi)) return { min: 0, max: 1, ticks: [0, 1] };
  if (hi === lo) hi = lo + 1;
  const step = niceStep(hi - lo, count);
  const min = Math.floor(lo / step) * step;
  const max = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(Math.round(v * 1e9) / 1e9);
  return { min, max, ticks };
}

/**
 * Positions 0..1 along an axis for a list of x labels. When every label is an ISO date the axis is a real time scale
 * (a gap of two weeks is wider than a gap of one day); otherwise points are evenly spaced.
 */
export function xPositions(xs) {
  const n = xs.length;
  if (n === 0) return [];
  if (n === 1) return [0.5];
  const times = xs.map(parseDay);
  if (times.every(Number.isFinite)) {
    const lo = times[0];
    const hi = times[n - 1];
    if (hi > lo) return times.map((t) => (t - lo) / (hi - lo));
  }
  return xs.map((_, i) => i / (n - 1));
}

/** Evenly pick up to `max` indices out of `count`, always including the first and the last. */
export function pickIndices(count, max) {
  if (count <= 0) return [];
  if (count <= max) return Array.from({ length: count }, (_, i) => i);
  const out = new Set([0, count - 1]);
  for (let k = 1; k < max - 1; k++) out.add(Math.round((k * (count - 1)) / (max - 1)));
  return [...out].sort((a, b) => a - b);
}

/* ---------- paths ---------- */

/** Split a value list into runs of consecutive non-null points: the null gap rule. */
export function splitRuns(values) {
  const runs = [];
  let cur = [];
  values.forEach((v, i) => {
    if (isNum(v)) cur.push({ i, v });
    else if (cur.length) {
      runs.push(cur);
      cur = [];
    }
  });
  if (cur.length) runs.push(cur);
  return runs;
}

const f1 = (n) => (Math.round(n * 10) / 10).toString();

/** SVG path for one run of {i, v} points. A run of a single point has no line: draw it as a dot instead. */
export function linePath(run, xOf, yOf) {
  return run.map((p, k) => `${k === 0 ? "M" : "L"}${f1(xOf(p.i))} ${f1(yOf(p.v))}`).join(" ");
}

export function areaPath(run, xOf, yOf, yBase) {
  if (run.length === 0) return "";
  const top = run.map((p, k) => `${k === 0 ? "M" : "L"}${f1(xOf(p.i))} ${f1(yOf(p.v))}`).join(" ");
  const last = run[run.length - 1];
  const first = run[0];
  return `${top} L${f1(xOf(last.i))} ${f1(yBase)} L${f1(xOf(first.i))} ${f1(yBase)} Z`;
}

export function polar(cx, cy, r, deg) {
  const a = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}

/** Arc along a circle from angle a0 to a1 (degrees, 0 at 12 o'clock, clockwise). Handles a full circle. */
export function arcPath(cx, cy, r, a0, a1) {
  let sweep = a1 - a0;
  if (sweep >= 359.999) {
    const [x0, y0] = polar(cx, cy, r, a0);
    const [x1, y1] = polar(cx, cy, r, a0 + 180);
    return `M${f1(x0)} ${f1(y0)} A${r} ${r} 0 1 1 ${f1(x1)} ${f1(y1)} A${r} ${r} 0 1 1 ${f1(x0)} ${f1(y0)}`;
  }
  if (sweep < 0) sweep = 0;
  const [x0, y0] = polar(cx, cy, r, a0);
  const [x1, y1] = polar(cx, cy, r, a1);
  const large = sweep > 180 ? 1 : 0;
  return `M${f1(x0)} ${f1(y0)} A${r} ${r} 0 ${large} 1 ${f1(x1)} ${f1(y1)}`;
}

/* ---------- grouping and ranking ---------- */

/**
 * Keep the `n` biggest items by `value` (and any item flagged by `keep`, such as the own brand), group the rest.
 * Returns { top, rest, restValue } with `top` sorted by value, biggest first (n counts the kept items too).
 */
export function topWithRest(items, n, { value = (x) => x.value, keep = () => false } = {}) {
  const sorted = [...items].sort((a, b) => (value(b) ?? -1) - (value(a) ?? -1));
  let slots = Math.max(0, n - sorted.filter(keep).length);
  const top = [];
  const rest = [];
  for (const it of sorted) {
    if (keep(it)) top.push(it);
    else if (slots > 0) {
      top.push(it);
      slots -= 1;
    } else rest.push(it);
  }
  return { top, rest, restValue: sum(rest.map((x) => value(x))) };
}

/** Rank of `id` among items by value (1 = best); ties share a rank. null when the item has no value. */
export function rankOf(items, id, value = (x) => x.value, idOf = (x) => x.id) {
  const me = items.find((x) => idOf(x) === id);
  if (!me || !isNum(value(me))) return null;
  const ahead = items.filter((x) => isNum(value(x)) && value(x) > value(me)).length;
  return ahead + 1;
}

/* ---------- rank buckets ---------- */

export const RANK_BUCKETS = [
  { key: "b1", label: "1 to 3", max: 3 },
  { key: "b2", label: "4 to 10", max: 10 },
  { key: "b3", label: "11 to 20", max: 20 },
  { key: "b4", label: "21 to 100", max: 100 },
  { key: "b5", label: "Not in top 100", max: Infinity },
];

/** Bucket key for a position. null (not ranking) is b5. */
export function rankBucket(pos) {
  if (!isNum(pos) || pos <= 0) return "b5";
  return (RANK_BUCKETS.find((b) => pos <= b.max) || RANK_BUCKETS[4]).key;
}

/** Disjoint bucket counts from a list of positions: { b1, b2, b3, b4, b5 }. */
export function bucketRanks(positions) {
  const out = { b1: 0, b2: 0, b3: 0, b4: 0, b5: 0 };
  for (const p of positions) out[rankBucket(p)] += 1;
  return out;
}

/** The five answer positions, best first: how the brand showed up in one answer. */
export const ANSWER_POSITIONS = [
  { key: "first", label: "Named first" },
  { key: "listed", label: "Listed" },
  { key: "mentioned", label: "Mentioned" },
  { key: "source_only", label: "Source only" },
  { key: "absent", label: "Absent" },
];

/* ---------- misc ---------- */

/** A stable 1 to 7 palette slot for a series, by order. The own brand never takes a slot (it uses the accent). */
export function slotFor(order) {
  return (order % 7) + 1;
}

/** Share of a total as a 0 to 100 number, null when there is no total. */
export function shareOf(part, total) {
  if (!isNum(part) || !isNum(total) || total <= 0) return null;
  return (part / total) * 100;
}

export function plural(n, one, many) {
  return `${fmtInt(n)} ${n === 1 ? one : many || `${one}s`}`;
}
