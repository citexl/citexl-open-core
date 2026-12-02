import { query, one } from "../db/index.js";
import { newOrgSettings } from "./plan-step.js";
import { findInvitation, invitationStatus, joinOrganisation, autoJoinByDomain } from "../v1/billing/org.js";

/**
 * Turns an identity from Google or Microsoft (see oidc.js) into one of our accounts.
 *
 *  1. The identity (provider, the provider's subject id) is already linked: that account signs in.
 *  2. Not linked, and an account has the same email: it is linked only when the provider vouches for the email. Otherwise the person
 *     is told to sign in with their password and connect the provider from the profile page (anyone can make a Microsoft account that
 *     claims someone else's address, so an unverified claim never reaches an existing account).
 *  3. No account: one is made. With an invitation (the email must be the invited one) the person joins that organisation; without
 *     one they get their own organisation, or join their company's when its owner enabled joining by email domain.
 *
 * An account made this way has no password. They can set one with "Forgot password" at any time.
 */

const NO_PASSWORD = "oidc$none"; // not a scrypt hash, so no password ever verifies against it

export class SignInError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function recordIdentity(userId, id) {
  await query(
    `INSERT INTO user_identities (user_id, provider, subject, email, last_login_at) VALUES ($1,$2,$3,$4, now())
     ON CONFLICT (provider, subject) DO UPDATE SET last_login_at = now()`,
    [userId, id.provider, id.subject, id.email || null]
  );
}

async function openInvitation(token, email) {
  if (!token) return null;
  const inv = await findInvitation(token);
  if (!inv || invitationStatus(inv) !== "pending") throw new SignInError("invite_invalid", "That invitation is no longer valid. Ask for a new one.");
  if (!email || inv.email.toLowerCase() !== email.toLowerCase()) {
    throw new SignInError("invite_mismatch", `This invitation is for ${inv.email}. Sign in with that address.`);
  }
  return inv;
}

/** @returns {{ user, created: boolean, linked?: boolean, joined?: object }} */
export async function signInWithIdentity(id) {
  // Connecting a provider to the account that is already signed in.
  if (id.linkUserId) {
    const taken = await one("SELECT user_id FROM user_identities WHERE provider = $1 AND subject = $2", [id.provider, id.subject]);
    if (taken && taken.user_id !== id.linkUserId) throw new SignInError("identity_taken", "That account is already connected to a different CiteXL account.");
    await recordIdentity(id.linkUserId, id);
    const user = await one("SELECT id, email, name, role, org_id FROM users WHERE id = $1", [id.linkUserId]);
    return { user, created: false, linked: true };
  }

  const known = await one(
    "SELECT u.id, u.email, u.name, u.role, u.org_id FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = $1 AND i.subject = $2",
    [id.provider, id.subject]
  );
  if (known) {
    await recordIdentity(known.id, id);
    const inv = await openInvitation(id.invite, id.email);
    if (inv) await joinOrganisation(inv, known.id);
    return { user: known, created: false };
  }

  if (!id.email) throw new SignInError("no_email", "The provider did not share an email address, so we cannot create your account.");
  const inv = await openInvitation(id.invite, id.email);

  const existing = await one("SELECT id, email, name, role, org_id, email_verified_at FROM users WHERE lower(email) = $1", [id.email]);
  if (existing) {
    if (!id.emailVerified) {
      throw new SignInError("account_exists", "An account with this email already exists. Sign in with your password, then connect it from your profile.");
    }
    await recordIdentity(existing.id, id);
    if (!existing.email_verified_at) await query("UPDATE users SET email_verified_at = now() WHERE id = $1", [existing.id]);
    if (inv) await joinOrganisation(inv, existing.id);
    const joined = await autoJoinByDomain(existing.id).catch(() => null);
    return { user: existing, created: false, linked: true, ...(joined ? { joined } : {}) };
  }

  // A new account.
  let user;
  if (inv) {
    user = await one(
      `INSERT INTO users (org_id, email, name, password_hash, role, email_verified_at) VALUES ($1,$2,$3,$4,'member', now()) RETURNING id, email, name, role, org_id`,
      [inv.org_id, id.email, id.name, NO_PASSWORD]
    );
    await joinOrganisation(inv, user.id);
  } else {
    const label = id.name || id.email.split("@")[0];
    // No name was asked for, so the first screen after sign-in asks for one (organizations.settings.setup_pending, cleared by /organisation/setup).
    const org = await one("INSERT INTO organizations (name, settings) VALUES ($1, $2::jsonb) RETURNING id", [`${label}'s workspace`, newOrgSettings({ named: false })]);
    user = await one(
      `INSERT INTO users (org_id, email, name, password_hash, role, email_verified_at) VALUES ($1,$2,$3,$4,'owner', $5) RETURNING id, email, name, role, org_id`,
      [org.id, id.email, id.name, NO_PASSWORD, id.emailVerified ? new Date() : null]
    );
    await query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,'owner') ON CONFLICT DO NOTHING", [org.id, user.id]);
  }
  await recordIdentity(user.id, id);
  const joined = id.emailVerified ? await autoJoinByDomain(user.id).catch(() => null) : null;
  return { user, created: true, ...(joined ? { joined } : {}) };
}

export const identitiesOf = (userId) =>
  query("SELECT provider, email, created_at, last_login_at FROM user_identities WHERE user_id = $1 ORDER BY created_at", [userId]);

/** Disconnects a provider, but never the last way to sign in: a person with no password needs another provider. */
export async function disconnectIdentity(userId, provider) {
  const user = await one("SELECT password_hash FROM users WHERE id = $1", [userId]);
  const identities = await identitiesOf(userId);
  const hasPassword = Boolean(user && user.password_hash && user.password_hash !== NO_PASSWORD);
  if (!identities.some((i) => i.provider === provider)) throw new SignInError("not_connected", "That sign-in is not connected.");
  if (!hasPassword && identities.length <= 1) {
    throw new SignInError("last_method", "This is your only way to sign in. Set a password with Forgot password first, then disconnect it.");
  }
  await query("DELETE FROM user_identities WHERE user_id = $1 AND provider = $2", [userId, provider]);
  return { disconnected: true };
}

export const hasPassword = async (userId) => {
  const u = await one("SELECT password_hash FROM users WHERE id = $1", [userId]);
  return Boolean(u && u.password_hash && u.password_hash !== NO_PASSWORD);
};
