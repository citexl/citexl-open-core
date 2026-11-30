/**
 * The agent envelope: what an MCP tool hands back to a model, text first.
 *
 * A route that sets `agent: true` in defineRoute returns an object whose `summary` field is one to three plain sentences
 * ("what you are looking at, with n"). Over MCP the tool result is ONE text block: the summary, a blank line, then the whole
 * object as JSON. A model reads the summary first and the figures second; a client that parses the JSON splits at the first
 * blank line (splitEnvelope). REST returns the same object unchanged, so REST and MCP agree on every field.
 *
 * Idea taken from Limelit Open's result envelope (docs/tools.md: window_days, n, low_n, caption on every metric tool) and
 * OpenSEO's text budget on tool output (src/server/mcp/formatters.ts, MIT); the code here is our own.
 *
 * Metric tools share these fields (metricFields):
 *   window_days  the window the figures cover
 *   n            how many answers (or citations, see basis_label) the figures rest on
 *   basis_label  what n counts: "answers" | "citations"
 *   low_n        true when n is under 20: the figures are still settling and the summary says so
 */

export const MIN_N = 20;
/** Characters of text one tool result may carry. A longer JSON body is replaced by a pointer, never cut mid-object. */
export const TEXT_BUDGET = 40_000;

export const lowN = (n) => !(Number(n) >= MIN_N);

/** The fields every metric tool carries. */
export const metricFields = ({ days, n, basis = "answers" }) => ({ window_days: days, n, basis_label: basis, low_n: lowN(n) });

/** "n = 12 answers (under 20, still settling)". Quoted in summaries so a model cannot drop the sample size. */
export function nNote(n, basis = "answers") {
  const word = n === 1 ? basis.replace(/s$/, "") : basis;
  return lowN(n) ? `n = ${n} ${word}, under ${MIN_N}, so still settling` : `n = ${n} ${word}`;
}

export const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);
export const fmtPct = (v) => (v == null ? "n/a" : `${v}%`);

/** The text of a tool result for a route that returned `data` (an object with a string `summary`). */
export function renderEnvelope(data, { budget = TEXT_BUDGET } = {}) {
  const summary = typeof data?.summary === "string" ? data.summary.trim() : "";
  let json = JSON.stringify(data);
  if (json.length > budget) {
    json = JSON.stringify({
      truncated: true,
      keys: Object.keys(data || {}),
      hint: "The full result is too large for one tool result. Ask again with a smaller window (days) or limit.",
    });
  }
  return summary ? `${summary}\n\n${json}` : json;
}

/** Inverse of renderEnvelope: { summary, data }. Plain JSON text (no summary) gives summary "". */
export function splitEnvelope(text) {
  const raw = String(text);
  if (raw.startsWith("{") || raw.startsWith("[")) return { summary: "", data: JSON.parse(raw) };
  const cut = raw.indexOf("\n\n{");
  if (cut < 0) throw new Error("Not an agent envelope: no JSON body after the summary.");
  return { summary: raw.slice(0, cut), data: JSON.parse(raw.slice(cut + 2)) };
}

/** UTC calendar day, YYYY-MM-DD. */
export const dayOf = (d) => new Date(d).toISOString().slice(0, 10);

/** Every UTC day from `since` to `until` inclusive, as YYYY-MM-DD. */
export function daysBetween(since, until) {
  const out = [];
  const end = dayOf(until);
  for (let t = new Date(dayOf(since)); dayOf(t) <= end; t = new Date(t.getTime() + 86400000)) out.push(dayOf(t));
  return out;
}
