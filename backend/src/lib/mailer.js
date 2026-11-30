/**
 * Outbound mail: Brevo's transactional REST API (POST /v3/smtp/email), no SDK, kept small and dependency-free.
 *
 * Without BREVO_API_KEY configured, sendMail() never throws: it logs the message to the server console instead, so the
 * forgot-password flow stays fully testable in dev without a real mail provider, and a missing key never breaks the
 * request that triggered the email.
 *
 * BREVO_API_KEY is the API key (starts with "xkeysib-"), not an SMTP key. MAIL_FROM is "Name <address@domain>" or just an
 * address; the address must be a verified sender, or on an authenticated domain (SPF and DKIM), in the Brevo account, or
 * Brevo rejects the message.
 */
const BREVO_URL = "https://api.brevo.com/v3/smtp/email";

export function hasMailer() {
  return Boolean(process.env.BREVO_API_KEY);
}

/** "CiteXL <hello@example.com>" -> { name, email }. A bare address has no name. */
export function parseFrom(value) {
  const raw = String(value || "").trim();
  const m = raw.match(/^\s*"?([^"<]*?)"?\s*<([^>\s]+)>\s*$/);
  if (m) return { name: m[1].trim() || undefined, email: m[2] };
  return { email: raw };
}

/**
 * @param {{ to: string, subject: string, html?: string, text?: string }} message  html, text, or both
 * @returns {Promise<{ ok: boolean, devLogged?: boolean, error?: string }>}
 */
export async function sendMail({ to, subject, html, text }) {
  if (!hasMailer()) {
    console.log(`[mailer] No BREVO_API_KEY configured: logging instead of sending.\nTo: ${to}\nSubject: ${subject}\n${html || text}`);
    return { ok: true, devLogged: true };
  }
  // No guessed default: Brevo rejects any sender that is not verified in the account, so a missing MAIL_FROM is reported, not papered over.
  if (!process.env.MAIL_FROM) return { ok: false, error: "MAIL_FROM is not set. Set it to a sender verified in Brevo, for example: CiteXL <name@yourdomain>." };
  const sender = parseFrom(process.env.MAIL_FROM);

  try {
    const res = await fetch(BREVO_URL, {
      method: "POST",
      headers: { "api-key": process.env.BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: sender.email, ...(sender.name ? { name: sender.name } : {}) },
        to: [{ email: to }],
        subject,
        ...(html ? { htmlContent: html } : {}),
        ...(text ? { textContent: text } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { ok: false, error: body?.message || `Brevo returned HTTP ${res.status}.` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: "Could not reach the mail provider." };
  }
}
