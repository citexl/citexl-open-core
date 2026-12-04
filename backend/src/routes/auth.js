import { Router } from "express";
import {
  createAccount,
  authenticate,
  createSession,
  admitLogin,
  destroySession,
  setSessionCookie,
  clearSessionCookie,
  readSessionCookie,
  endedReasonFor,
  createPasswordReset,
  checkPasswordResetToken,
  resetPassword,
  startSignup,
  checkSignupToken,
  completeSignup,
} from "../lib/auth.js";
import { one, query } from "../db/index.js";
import { mfaEnabled, checkMfaCode, makeChallenge, readChallenge, tooManyTries, noteFailure } from "../lib/mfa.js";
import { sendAccountEmail, appUrl } from "../v1/billing/emails.js";
import { beginLogin, finishLogin, listProviders, appBase, OidcError } from "../lib/oidc.js";
import { signInWithIdentity, SignInError } from "../lib/identities.js";
import { findInvitation, invitationStatus, joinOrganisation, verifyEmail, sendVerificationEmail, autoJoinByDomain } from "../v1/billing/org.js";

export const authRouter = Router();

authRouter.post("/signup", async (req, res) => {
  if (!req.hasDatabase) return res.status(503).json({ error: "The database is not configured yet." });

  const { email, password, name, orgName, inviteToken } = req.body || {};

  // From an invitation link: join that organisation (no new one is created). The address must be the one invited, which also
  // proves the person owns it, so the account starts verified.
  let invitation = null;
  if (inviteToken) {
    invitation = await findInvitation(inviteToken);
    if (!invitation || invitationStatus(invitation) !== "pending") {
      return res.status(400).json({ error: "This invitation is no longer valid. Ask for a new one." });
    }
    if (String(email || "").trim().toLowerCase() !== invitation.email.toLowerCase()) {
      return res.status(400).json({ error: `This invitation is for ${invitation.email}. Use that address.` });
    }
  }

  // Signing up with just an address (no password yet): the organisation is made, a link is emailed, and the password is chosen after the
  // address is confirmed. The answer is the same whether or not the address already had an account.
  if (!invitation && !String(password || "").trim()) {
    const started = await startSignup({ email, name, orgName });
    if (started.error) return res.status(400).json({ error: started.error });
    const next = typeof req.body?.next === "string" && req.body.next.startsWith("/") && !req.body.next.startsWith("//") ? req.body.next : "";
    const link = (token) => appUrl(`/set-password?token=${encodeURIComponent(token)}${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    if (started.token) await sendAccountEmail("welcome_set_password", started.user.email, { name: started.user.name || name, orgName: orgName ? started.orgName : undefined, url: link(started.token) });
    else if (started.exists) await sendAccountEmail("account_exists", started.user.email, { name: started.user.name, url: appUrl("/login"), resetUrl: appUrl("/forgot-password") });
    return res.json({ ok: true, pending: true });
  }

  const result = await createAccount({ email, password, name, orgName, invitation });
  if (result.error) return res.status(400).json({ error: result.error });
  if (invitation) await joinOrganisation(invitation, result.user.id);

  // A new account is asked to confirm its address (an invitation already proved it). Sending never holds up or fails the sign-up.
  if (!invitation) sendVerificationEmail({ id: result.user.id }).catch((err) => console.warn("verification email failed:", err.message));

  const session = await createSession(result.user.id, req.headers["user-agent"]);
  setSessionCookie(res, session);
  res.json({ user: result.user });
});

/** Asks for the sign-up link again. Always answers the same; sends only for an unfinished sign-up, and not more than once a minute. */
authRouter.post("/resend-signup", async (req, res) => {
  if (!req.hasDatabase) return res.status(503).json({ error: "The database is not configured yet." });
  const email = String(req.body?.email || "");
  const row = await one("SELECT u.id, u.email, u.name, o.name AS org_name FROM users u LEFT JOIN organizations o ON o.id = u.org_id WHERE u.email = $1", [email.trim().toLowerCase()]);
  if (row) {
    const started = await startSignup({ email: row.email, name: row.name, orgName: row.org_name || "Your organisation" });
    if (started.pending && started.token) {
      const next = typeof req.body?.next === "string" && req.body.next.startsWith("/") && !req.body.next.startsWith("//") ? req.body.next : "";
      await sendAccountEmail("welcome_set_password", row.email, { name: row.name, orgName: row.org_name, url: appUrl(`/set-password?token=${encodeURIComponent(started.token)}${next ? `&next=${encodeURIComponent(next)}` : ""}`) });
    }
  }
  res.json({ ok: true, message: "If that address has an unfinished sign-up, a new link has been sent." });
});

/** Whether a sign-up link can still be used. */
authRouter.get("/set-password/:token", async (req, res) => {
  res.json({ valid: await checkSignupToken(req.params.token) });
});

/** The link in the sign-up email: confirms the address, sets the password, and signs the person in. */
authRouter.post("/set-password", async (req, res) => {
  if (!req.hasDatabase) return res.status(503).json({ error: "The database is not configured yet." });
  const done = await completeSignup(req.body?.token, req.body?.password);
  if (done.error) return res.status(400).json({ error: done.error });
  // Confirming the address may also let them join their company's organisation (the same step the confirmation link does).
  await autoJoinByDomain(done.user.id).catch(() => null);
  const session = await createSession(done.user.id, req.headers["user-agent"]);
  setSessionCookie(res, session);
  res.json({ user: done.user });
});

authRouter.post("/login", async (req, res) => {
  if (!req.hasDatabase) return res.status(503).json({ error: "The database is not configured yet." });

  const { email, password } = req.body || {};
  const result = await authenticate({ email, password });
  if (result.error) return res.status(401).json({ error: result.error });
  // Two-factor on: the password alone is not enough. No session yet, only a short-lived challenge to send back with the code.
  if (await mfaEnabled(result.user.id)) return res.json({ mfa_required: true, challenge: makeChallenge(result.user.id) });

  const admitted = await admitLogin(result.user.id, { endOthers: req.body?.end_other_sessions === true, userAgent: req.headers["user-agent"] });
  if (admitted.error) return res.status(409).json({ error: admitted.error, message: `This account is signed in on ${admitted.limit} devices already. Sign out one of them, or log out the other devices and continue.`, limit: admitted.limit, sessions: admitted.sessions });
  setSessionCookie(res, admitted.session);
  res.json({ user: result.user });
});

/** Second step of a sign-in with two-factor: the challenge from the password step plus a code from the app (or a recovery code). */
authRouter.post("/login/mfa", async (req, res) => {
  const userId = readChallenge(req.body?.challenge);
  if (!userId) return res.status(401).json({ error: "That sign-in took too long. Start again." });
  if (tooManyTries(userId)) return res.status(429).json({ error: "Too many wrong codes. Wait ten minutes and try again." });
  if (!(await checkMfaCode(userId, req.body?.code))) { noteFailure(userId); return res.status(401).json({ error: "That code is not right." }); }
  const user = await one("SELECT id, email, name, role, org_id FROM users WHERE id = $1", [userId]);
  const admitted = await admitLogin(user.id, { endOthers: req.body?.end_other_sessions === true, userAgent: req.headers["user-agent"] });
  if (admitted.error) return res.status(409).json({ error: admitted.error, message: `This account is signed in on ${admitted.limit} devices already. Sign out one of them, or log out the other devices and continue.`, limit: admitted.limit, sessions: admitted.sessions });
  setSessionCookie(res, admitted.session);
  res.json({ user });
});

authRouter.post("/logout", async (req, res) => {
  const sessionId = readSessionCookie(req);
  await destroySession(sessionId);
  clearSessionCookie(res);
  res.json({ ok: true });
});

/** Which "Continue with ..." buttons to show: only providers that are set up on this server. */
authRouter.get("/providers", (req, res) => {
  res.json({ providers: listProviders() });
});

/** Starts Google or Microsoft sign-in. ?next= is a same-site path, ?invite= an invitation token, ?link=1 connects it to the signed-in account. */
authRouter.get("/:provider/start", async (req, res) => {
  const base = appBase();
  try {
    if (!req.hasDatabase) throw new OidcError("no_database", "The database is not configured yet.");
    const link = req.query.link === "1";
    if (link && !req.user) return res.redirect(302, `${base}/login?next=${encodeURIComponent("/app/profile")}`);
    const { url } = await beginLogin(req.params.provider, { next: req.query.next, invite: req.query.invite, linkUserId: link ? req.user.id : null });
    res.redirect(302, url);
  } catch (err) {
    res.redirect(302, `${base}/login?error=${encodeURIComponent(err.code || "failed")}`);
  }
});

/** The provider sends the person back here. The address is the web app's, so the session cookie is set for the app's own origin. */
export const oidcCallback = (provider) => async (req, res) => {
  const base = appBase();
  let identity = null;
  try {
    identity = await finishLogin(provider, req.query);
    const out = await signInWithIdentity(identity);
    if (identity.linkUserId) return res.redirect(302, `${base}/app/profile?linked=${encodeURIComponent(provider)}`);
    const session = await createSession(out.user.id, req.headers["user-agent"]);
    setSessionCookie(res, session);
    res.redirect(302, base + identity.next);
  } catch (err) {
    if (!(err instanceof OidcError) && !(err instanceof SignInError)) console.error("Provider sign-in failed:", err.message);
    const code = err.code || "failed";
    const where = identity?.linkUserId ? "/app/profile" : "/login";
    res.redirect(302, `${base}${where}?error=${encodeURIComponent(code)}`);
  }
};
authRouter.get("/:provider/callback", (req, res) => oidcCallback(req.params.provider)(req, res));

/** The link in the confirmation email. Public: the token is the proof. */
authRouter.post("/verify-email", async (req, res) => {
  try {
    res.json(await verifyEmail(String(req.body?.token || "")));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

/** The owner of a new organisation has chosen a plan (or Free): stop sending them to the plan screen. */
authRouter.post("/plan-chosen", async (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Sign in first." });
  if (req.user.org_id && req.user.org_role === "owner") await query("UPDATE organizations SET settings = (settings - 'plan_pending') || '{\"plan_chosen\": true}'::jsonb WHERE id = $1", [req.user.org_id]);
  res.json({ ok: true });
});

authRouter.get("/me", async (req, res) => {
  if (req.user) return res.json({ user: req.user });
  // No usable session: say why when the session was ended by signing in on another device, so the app can tell the person.
  let session_ended = null;
  try { session_ended = await endedReasonFor(readSessionCookie(req)); } catch { /* the plain answer is enough */ }
  res.json({ user: null, ...(session_ended ? { session_ended } : {}) });
});

/**
 * Always answers the same way whether or not the email exists — an
 * "email not found" response is exactly how you enumerate every account
 * on the platform.
 */
authRouter.post("/forgot-password", async (req, res) => {
  const GENERIC = { ok: true, message: "If that email has an account, a reset link has been sent." };
  if (!req.hasDatabase) return res.status(503).json({ error: "The database is not configured yet." });

  const email = String(req.body?.email || "");
  const result = await createPasswordReset(email);
  if (!result) return res.json(GENERIC);

  await sendAccountEmail("password_reset", result.user.email, { url: appUrl(`/reset-password?token=${encodeURIComponent(result.token)}`) });

  res.json(GENERIC);
});

authRouter.get("/reset-password/:token", async (req, res) => {
  res.json({ valid: await checkPasswordResetToken(req.params.token) });
});

authRouter.post("/reset-password", async (req, res) => {
  if (!req.hasDatabase) return res.status(503).json({ error: "The database is not configured yet." });

  const result = await resetPassword(req.body?.token, req.body?.password);
  if (result.error) return res.status(400).json({ error: result.error });
  if (result.email) await sendAccountEmail("password_changed", result.email, { name: result.name, url: appUrl("/forgot-password"), when: new Date().toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC" });
  res.json({ ok: true });
});
