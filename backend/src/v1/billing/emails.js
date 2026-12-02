import { query, one } from "../../db/index.js";
import { hasMailer, sendMail } from "../../lib/mailer.js";
import { renderEmail } from "../../lib/email-layout.js";
import { logger } from "../core/logger.js";

/**
 * Every email CiteXL sends: sign-up and security, team, and billing. Each template returns {subject, text, html}, both parts built
 * from one description (see lib/email-layout.js).
 *
 *  - Account emails (confirm your email, invitation, password reset, password changed, role changed, ownership) go through sendMail()
 *    directly. With no mail key it logs the message to the server console, so every flow can be tried in development.
 *  - Billing emails (credit added, payment failed, cancelled, low credit) are sent ONLY when a mail key exists (BREVO_API_KEY).
 *    Without one they are skipped silently: nobody is told about a payment by a console log.
 *
 * Links point at the web app (APP_BASE_URL, else ALLOWED_ORIGIN). The pages they open:
 *   /app/billing, /invite/<token>, /verify-email?token=<token>, /reset-password?token=<token>, /forgot-password, /app/team
 */

export const appBaseUrl = (env = process.env) => String(env.APP_BASE_URL || env.ALLOWED_ORIGIN || "http://localhost:4321").replace(/\/+$/, "");
export const appUrl = (path, env = process.env) => `${appBaseUrl(env)}${path.startsWith("/") ? path : `/${path}`}`;

const usd = (v) => `$${Number(v || 0).toFixed(2)}`;
const ROLE_PHRASE = { owner: "an owner", admin: "an admin", member: "a member", viewer: "a viewer (read only)" };
const ROLE_CAN = {
  owner: "As an owner you manage people, roles, billing and every project.",
  admin: "As an admin you manage people and every project.",
  member: "As a member you work on the projects shared with you and the ones you create.",
  viewer: "As a viewer you can read the projects shared with you but not change anything.",
};

/** Pure: {subject, text, html} for each email kind. */
export const TEMPLATES = {
  /* ----- sign-up and security ----- */
  verify_email: ({ name, url }) =>
    renderEmail({
      subject: "Confirm your email address",
      preheader: "One click to confirm this is your address.",
      heading: name ? `Hello ${name}, confirm your email` : "Confirm your email address",
      paragraphs: ["Confirm that this is your email address so we can reach you about your account, and so you can join your company's organisation if it uses CiteXL."],
      button: { label: "Confirm my email", url },
      note: "The link works once and expires in 24 hours.",
      reason: "You are getting this because an account was created with this address. If that was not you, ignore this message.",
    }),

  /* The first email after signing up with an address: confirms it and sets the password in one step. */
  welcome_set_password: ({ name, orgName, url }) =>
    renderEmail({
      subject: "Welcome to CiteXL: confirm your email and set your password",
      preheader: "One step left: confirm your address and choose a password.",
      heading: name ? `Welcome, ${name}` : "Welcome to CiteXL",
      paragraphs: [
        orgName ? `**${orgName}** is ready. Confirm that this is your email address and choose a password, then name your organisation and add your first website.` : "Confirm that this is your email address and choose a password. Then you name your organisation and add your first website.",
      ],
      button: { label: "Confirm email and set password", url },
      note: "The link works once and expires in 48 hours.",
      reason: "You are getting this because someone signed up to CiteXL with this address. If that was not you, ignore this message and nothing will happen.",
    }),

  /* Someone signed up with an address that already has an account. Sent instead of saying so on screen. */
  account_exists: ({ name, url, resetUrl }) =>
    renderEmail({
      subject: "You already have a CiteXL account",
      preheader: "Sign in, or reset your password.",
      heading: name ? `Hello ${name}, you already have an account` : "You already have a CiteXL account",
      paragraphs: ["Someone tried to sign up with this address, but it already has an account, so nothing new was created.", `If it was you, sign in. If you forgot your password, you can reset it: ${resetUrl || ""}`.trim()],
      button: { label: "Sign in", url },
      reason: "You are getting this because someone signed up with this address. If it was not you, you can ignore this message.",
    }),

  invitation: ({ orgName, inviterName, role, url, days = 7, projects = [] }) =>
    renderEmail({
      subject: `You are invited to ${orgName} on CiteXL`,
      preheader: `${inviterName || "A colleague"} invited you to ${orgName}.`,
      heading: `Join ${orgName} on CiteXL`,
      paragraphs: [`${inviterName || "A colleague"} invited you to join **${orgName}** as ${ROLE_PHRASE[role] || "a member"}.`, ROLE_CAN[role] || ROLE_CAN.member],
      facts: projects.length ? [`Projects shared with you: ${projects.join(", ")}`] : [],
      button: { label: "Accept the invitation", url },
      note: `The link works once and expires in ${days} days. You can sign in with Google or create a password.`,
      reason: "You are getting this because someone invited this address. If you were not expecting it, ignore this message.",
    }),

  password_reset: ({ url, minutes = 60 }) =>
    renderEmail({
      subject: "Reset your CiteXL password",
      preheader: "A link to choose a new password.",
      heading: "Reset your password",
      paragraphs: ["Someone asked to reset the password for this account. Choose a new one with the button below."],
      button: { label: "Choose a new password", url },
      note: `The link works once and expires in ${minutes === 60 ? "1 hour" : `${minutes} minutes`}. If you did not ask for this, ignore this message; your password stays as it is.`,
      reason: "You are getting this because a password reset was requested for your address.",
    }),

  password_changed: ({ name, url, when }) =>
    renderEmail({
      subject: "Your CiteXL password was changed",
      preheader: "If this was not you, reset it now.",
      heading: name ? `${name}, your password was changed` : "Your password was changed",
      paragraphs: ["The password for your CiteXL account was just changed, and you were signed out on your other devices.", "If you made this change, there is nothing to do."],
      facts: when ? [`When: ${when}`] : [],
      button: { label: "This was not me: reset my password", url },
      reason: "This is a security notice sent to every account when its password changes.",
    }),

  /* ----- team ----- */
  role_changed: ({ orgName, role, previousRole, byName, url }) =>
    renderEmail({
      subject: `Your role in ${orgName} changed`,
      preheader: `You are now ${ROLE_PHRASE[role] || "a member"}.`,
      heading: `You are now ${ROLE_PHRASE[role] || "a member"} in ${orgName}`,
      paragraphs: [`${byName || "An owner"} changed your role${previousRole ? ` from ${previousRole} to ${role}` : ""}.`, ROLE_CAN[role] || ROLE_CAN.member],
      button: { label: "Open CiteXL", url },
      reason: `You are getting this because you belong to ${orgName}.`,
    }),

  ownership_transferred: ({ orgName, byName, newOwner, url }) =>
    renderEmail({
      subject: newOwner ? `You now own ${orgName} on CiteXL` : `You are no longer the owner of ${orgName}`,
      preheader: newOwner ? "Ownership was handed to you." : "You are now an admin.",
      heading: newOwner ? `You now own ${orgName}` : `${orgName} has a new owner`,
      paragraphs: newOwner
        ? [`${byName || "The previous owner"} transferred ownership of **${orgName}** to you. You manage people, roles, billing and every project.`]
        : [`Ownership of **${orgName}** was transferred. You are now an admin: you still manage people and every project, but billing and roles belong to the owner.`],
      button: { label: "Open the team page", url },
      reason: `You are getting this because you belong to ${orgName}.`,
    }),

  /* ----- billing ----- */
  subscribed: ({ amountUsd, balanceUsd, billingUrl, planName }) =>
    planName
      ? renderEmail({
          subject: `You are on the ${planName} plan`,
          preheader: `We received ${usd(amountUsd)}.`,
          heading: `Welcome to the ${planName} plan`,
          paragraphs: [`We received your payment of **${usd(amountUsd)}**. The ${planName} plan is active now, with the limits and monthly credit it includes. Your credit balance is **${usd(balanceUsd)}**.`],
          button: { label: "See your plan and usage", url: billingUrl },
          reason: "You are getting this because you own this organisation.",
        })
      : renderEmail({
      subject: `Payment received: ${usd(amountUsd)} of credit added`,
      preheader: `Your balance is now ${usd(balanceUsd)}.`,
      heading: "Payment received",
      paragraphs: [`We received your payment and added **${usd(amountUsd)}** of credit to your organisation. Your balance is now **${usd(balanceUsd)}**.`],
      button: { label: "See invoices and usage", url: billingUrl },
      reason: "You are getting this because you own this organisation.",
    }),

  payment_failed: ({ billingUrl, subscription = false, graceDays = 7 }) =>
    renderEmail({
      subject: "Your payment did not go through",
      preheader: subscription ? `Update your card within ${graceDays} days to keep paid checks running.` : "No credit was added.",
      heading: "Your payment did not go through",
      paragraphs: subscription
        ? [`We could not take your last subscription payment. Your plan stays active and Stripe will try the card again. If it is not paid within **${graceDays} days**, paid checks (rank checks, AI answers and email lookups) pause until it is. Your data is not affected.`]
        : ["We could not take your last payment. No credit was added and nothing else has changed."],
      button: { label: subscription ? "Update the payment method" : "Check the card or try again", url: billingUrl },
      reason: "You are getting this because you own this organisation.",
    }),

  cancelled: ({ billingUrl }) =>
    renderEmail({
      subject: "Your subscription was cancelled",
      preheader: "Your account and data stay as they are.",
      heading: "Your subscription was cancelled",
      paragraphs: ["Your subscription has ended. Your account and data stay as they are, and your monthly free credit continues. You can add credit again at any time."],
      button: { label: "Add credit", url: billingUrl },
      reason: "You are getting this because you own this organisation.",
    }),

  low_credit: ({ balanceUsd, thresholdUsd, billingUrl }) =>
    renderEmail({
      subject: "Your credit is running low",
      preheader: `Your balance is ${usd(balanceUsd)}.`,
      heading: "Your credit is running low",
      paragraphs: [`The credit balance of your organisation is **${usd(balanceUsd)}**, below the ${usd(thresholdUsd)} warning level. Paid jobs are refused once it runs out.`],
      button: { label: "Add credit", url: billingUrl },
      reason: "You are getting this because you own this organisation.",
    }),

  /* A receipt for a paid invoice or a top-up. Sent to the owners (and one extra address) when invoice emails are on. */
  invoice_paid: ({ amountUsd, number, description, hostedUrl, pdfUrl, billingUrl }) =>
    renderEmail({
      subject: `Receipt: ${usd(amountUsd)} paid`,
      preheader: `Your payment of ${usd(amountUsd)} went through.`,
      heading: "Payment received",
      paragraphs: [
        `We received **${usd(amountUsd)}**${description ? ` for ${description}` : ""}${number ? ` (invoice ${number})` : ""}. Thank you.`,
        ...(pdfUrl ? [`PDF: ${pdfUrl}`] : []),
      ],
      button: { label: hostedUrl ? "View receipt" : "Open billing", url: hostedUrl || billingUrl },
      reason: "You are getting this because invoice emails are on for this organisation. An owner can change that on the Billing page.",
    }),

  auto_reload_done: ({ amountUsd, balanceUsd, hostedUrl, billingUrl }) =>
    renderEmail({
      subject: `Credit topped up: ${usd(amountUsd)} added`,
      preheader: `Your balance is now ${usd(balanceUsd)}.`,
      heading: "Credit added automatically",
      paragraphs: [`Your balance fell below your auto-reload level, so we charged the card on file **${usd(amountUsd)}**. The balance is now **${usd(balanceUsd)}**.`],
      button: { label: hostedUrl ? "View receipt" : "Open billing", url: hostedUrl || billingUrl },
      reason: "You are getting this because auto-reload is on for this organisation. An owner can change it on the Billing page.",
    }),

  auto_reload_failed: ({ reason, billingUrl }) =>
    renderEmail({
      subject: "Automatic top-up failed and was switched off",
      preheader: "Paid jobs will be refused when your credit runs out.",
      heading: "We could not top up your credit",
      paragraphs: [`The automatic top-up was declined${reason ? `: ${reason}` : ""}. We switched auto-reload off so your card is not charged again. Paid jobs are refused once the credit runs out.`, "Update the card, then turn auto-reload on again."],
      button: { label: "Update payment method", url: billingUrl },
      reason: "You are getting this because you own this organisation.",
    }),
};

/** Sends a billing email only when a mail key exists. Returns {ok, skipped?, error?}. Never throws. */
export async function sendLifecycleEmail(kind, to, vars = {}) {
  if (!to) return { ok: false, skipped: "no_recipient" };
  if (!hasMailer()) return { ok: false, skipped: "no_mailer" };
  try {
    const { subject, text, html } = TEMPLATES[kind]({ billingUrl: appUrl("/app/billing"), ...vars });
    return await sendMail({ to, subject, text, html });
  } catch (err) {
    logger.warn({ err: err.message, kind }, "billing: lifecycle email failed");
    return { ok: false, error: err.message };
  }
}

/** Emails of the organisation's owners. */
export async function ownerEmails(orgId) {
  const rows = await query(
    `SELECT u.email FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.role = 'owner' ORDER BY m.created_at`,
    [orgId]
  );
  return rows.map((r) => r.email);
}

export async function sendLifecycleToOwners(orgId, kind, vars = {}) {
  if (!hasMailer()) return [];
  const results = [];
  for (const to of await ownerEmails(orgId)) results.push(await sendLifecycleEmail(kind, to, vars));
  return results;
}

/** Who gets receipts: the owners plus the extra address, or nobody when the organisation turned invoice emails off. */
export async function invoiceRecipients(orgId) {
  const c = await one("SELECT invoice_emails_enabled, invoice_email_extra FROM customers WHERE org_id = $1", [orgId]);
  if (c && c.invoice_emails_enabled === false) return [];
  const list = await ownerEmails(orgId);
  const extra = String(c?.invoice_email_extra || "").trim().toLowerCase();
  if (extra && !list.map((e) => String(e).toLowerCase()).includes(extra)) list.push(extra);
  return list;
}

export async function sendInvoiceEmail(orgId, kind, vars = {}) {
  if (!hasMailer()) return [];
  const results = [];
  for (const to of await invoiceRecipients(orgId)) results.push(await sendLifecycleEmail(kind, to, vars));
  return results;
}

/** Account and team emails (logged to the console in development when there is no mail key). Never throws. */
export async function sendAccountEmail(kind, to, vars = {}) {
  try {
    const { subject, text, html } = TEMPLATES[kind](vars);
    return await sendMail({ to, subject, text, html });
  } catch (err) {
    logger.warn({ err: err.message, kind }, "account email failed");
    return { ok: false, error: err.message };
  }
}
