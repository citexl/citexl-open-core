/**
 * One layout for every email CiteXL sends. A template describes its content once (heading, paragraphs, one button, a note) and
 * this renders both parts of the message from it, so the plain-text and HTML versions always say the same thing.
 *
 * The HTML is built for mail clients, not browsers: tables for layout, every style inline, system fonts, no images that carry meaning
 * (the wordmark is text), one button that is also printed as a plain link underneath, and a hidden preheader line for the inbox preview.
 */

// CiteXL brand, as on citexl.com: night ink for text and buttons, cobalt as the accent, square corners, and the blue-to-coral gradient on the
// top bar and the mark (a solid blue for clients that ignore gradients).
const INK = "#0b1324";
const BLUE = "#1c4fd8";
const MARK_SOLID = "#4285f4";
const MARK_GRADIENT = "linear-gradient(135deg,#4285f4,#9b72cb 55%,#d96570)";
const BODY = "#2a3647";
const MUTED = "#66728a";
const LINE = "#e6e9f0";
const PAPER = "#f6f7fb";
const FONT = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const appHome = (env = process.env) => String(env.APP_BASE_URL || env.ALLOWED_ORIGIN || "http://localhost:4321").replace(/\/+$/, "");

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Escapes, then turns **bold** into <strong>. Nothing else is interpreted, so a name or organisation can never inject markup. */
const inline = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
const plain = (s) => String(s ?? "").replace(/\*\*([^*]+)\*\*/g, "$1");

/**
 * @param {object} spec
 * @param {string} spec.subject
 * @param {string} [spec.preheader]   the grey line some inboxes show after the subject
 * @param {string} spec.heading
 * @param {string[]} [spec.paragraphs]
 * @param {{label: string, url: string}} [spec.button]
 * @param {string[]} [spec.facts]     short lines shown as a quiet list (what was shared, when, from where)
 * @param {string} [spec.note]        small print under the button (expiry, what to do if this was not you)
 * @param {string} [spec.reason]      why this person got the email
 * @returns {{subject: string, text: string, html: string}}
 */
export function renderEmail(spec) {
  const { subject, preheader = "", heading, paragraphs = [], button = null, facts = [], note = "", reason = "" } = spec;

  const text = [
    plain(heading),
    "",
    ...paragraphs.flatMap((p) => [plain(p), ""]),
    ...(facts.length ? [...facts.map((f) => `- ${plain(f)}`), ""] : []),
    ...(button ? [`${button.label}: ${button.url}`, ""] : []),
    ...(note ? [plain(note), ""] : []),
    "CiteXL: SEO and AI-search visibility",
    appHome(),
    ...(reason ? ["", plain(reason)] : []),
  ].join("\n");

  const para = (p) => `<p style="margin:0 0 16px;font:400 15px/1.6 ${FONT};color:${BODY}">${inline(p)}</p>`;
  const factList = facts.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;width:100%;background:${PAPER};border-left:3px solid ${BLUE}"><tr><td style="padding:12px 16px">${facts
        .map((f) => `<div style="font:400 14px/1.7 ${FONT};color:${BODY}">${inline(f)}</div>`)
        .join("")}</td></tr></table>`
    : "";
  const cta = button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 20px"><tr><td style="background:${INK}"><a href="${esc(button.url)}" style="display:inline-block;padding:12px 22px;font:600 15px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:6px">${esc(button.label)}</a></td></tr></table>
       <p style="margin:0 0 20px;font:400 13px/1.5 ${FONT};color:${MUTED}">Or paste this address into your browser:<br><a href="${esc(button.url)}" style="color:${MUTED};word-break:break-all">${esc(button.url)}</a></p>`
    : "";
  const small = note ? `<p style="margin:0 0 8px;font:400 13px/1.6 ${FONT};color:${MUTED}">${inline(note)}</p>` : "";

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:${PAPER}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${PAPER}">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAPER}"><tr><td align="center" style="padding:32px 16px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
    <tr><td style="padding:0 4px 16px">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td width="30" height="30" align="center" style="width:30px;height:30px;background:${INK};border-bottom:3px solid ${MARK_SOLID};background-image:${MARK_GRADIENT};background-repeat:no-repeat;background-size:100% 3px;background-position:bottom;font:700 17px/27px ${FONT};color:#ffffff">C</td>
        <td style="padding-left:10px;font:700 20px/1 ${FONT};color:${INK};letter-spacing:-0.02em">Cite<span style="color:#9b72cb">XL</span></td>
      </tr></table>
    </td></tr>
    <tr><td style="background:#ffffff;border:1px solid ${LINE};border-top:3px solid ${BLUE};padding:28px 28px 20px">
      <h1 style="margin:0 0 16px;font:600 20px/1.3 ${FONT};color:${INK};letter-spacing:-0.01em">${inline(heading)}</h1>
      ${paragraphs.map(para).join("")}${factList}${cta}${small}
    </td></tr>
    <tr><td style="padding:16px 4px 0;font:400 12px/1.6 ${FONT};color:${MUTED}">${reason ? `${inline(reason)}<br><br>` : ""}<strong style="color:${INK}">CiteXL</strong>: SEO and AI-search visibility<br><a href="${esc(appHome())}" style="color:${MUTED}">${esc(appHome().replace(/^https?:\/\//, ""))}</a></td></tr>
  </table>
</td></tr></table>
</body></html>`;

  return { subject, text, html };
}
