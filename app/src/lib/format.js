/**
 * One set of display formats for the whole app, so the same kind of value always reads the same way:
 *   dates        "3 Dec 2026"            (a day with no time; date-only strings are read as the calendar day, not shifted by time zone)
 *   timestamps   "3 Dec 2026, 2:05 pm"   (Indian time, where the business runs)
 *   months       "Dec 2026"              (a "2026-12" label)
 *   counts       "1,335"                 (whole numbers, thousands separators)
 *   compact      "1.3K", "1.3M"          (large traffic and volume figures: one decimal, unit always shown)
 *   money        "$0.81"                 (two decimals; pass decimals to change)
 * Pure and dependency-free, so it runs on the server (Astro frontmatter) and in the browser. A missing value is shown as "n/a".
 */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NA = "n/a";
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

/**
 * The calendar day. A date-only string ("2026-12-03") is kept as written. A full timestamp is read in India time (Asia/Kolkata),
 * so a UTC time late in the evening shows the Indian day, the same as the rest of the app.
 */
function dayParts(value) {
  if (value == null || value === "") return null;
  const s = String(value);
  const only = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (only) return { y: Number(only[1]), m: Number(only[2]), d: Number(only[3]) };
  const t = new Date(s);
  if (Number.isNaN(t.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(t);
  const get = (type) => Number(parts.find((x) => x.type === type)?.value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

/** "3 Dec 2026". Returns n/a when the value is missing or not a date. */
export function dateLabel(value) {
  const p = dayParts(value);
  return p ? `${p.d} ${MONTHS[p.m - 1]} ${p.y}` : NA;
}

/** "3 Dec 2026, 2:05 pm" for a timestamp, in Indian time. */
export function timeLabel(value) {
  if (value == null || value === "") return NA;
  const t = new Date(String(value));
  if (Number.isNaN(t.getTime())) return dateLabel(value);
  const parts = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }).formatToParts(t);
  const get = (type) => parts.find((x) => x.type === type)?.value || "";
  return `${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")} ${get("dayPeriod").toLowerCase()}`;
}

/** "Dec 2026" from "2026-12" (or a date in that month). */
export function monthLabel(value) {
  const m = /^(\d{4})-(\d{2})/.exec(String(value ?? ""));
  if (m) return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  const p = dayParts(value);
  return p ? `${MONTHS[p.m - 1]} ${p.y}` : NA;
}

/** Whole numbers with thousands separators: 1335 -> "1,335". */
export function count(n) {
  return isNum(n) ? Math.round(n).toLocaleString("en-US") : NA;
}

/**
 * Traffic and volume figures in one style: 950 -> "950", 1335 -> "1.3K", 1335000 -> "1.3M". Values under 1,000 are whole numbers.
 * The unit is always part of the output, so a bare "106" or "1,335.0K" cannot appear next to each other.
 */
export function compact(n) {
  if (!isNum(n)) return NA;
  const a = Math.abs(n);
  if (a >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return Math.round(n).toLocaleString("en-US");
}

/** "$0.81" (two decimals unless told otherwise). Always carries the currency sign. */
export function money(n, { decimals = 2, currency = "$" } = {}) {
  if (!isNum(n)) return NA;
  return `${currency}${n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

/** Singular or plural by count: plural(1, "error") -> "1 error"; plural(2, "error") -> "2 errors". */
export function plural(n, one, many = `${one}s`) {
  const k = isNum(n) ? Math.round(n) : 0;
  return `${k.toLocaleString("en-US")} ${k === 1 ? one : many}`;
}
