import crypto from "node:crypto";
import { Router } from "express";
import { requireUser } from "../middleware/session.js";
import { query, one } from "../db/index.js";
import { makeContext } from "../v1/core/context.js";
import { getAccount, updateProfile, changePassword, sendVerificationEmail } from "../v1/billing/org.js";
import { hashPassword, validatePassword, readSessionCookie } from "../lib/auth.js";
import { identitiesOf, disconnectIdentity, hasPassword, SignInError } from "../lib/identities.js";
import { listProviders } from "../lib/oidc.js";
import { mfaStatus, startMfa, enableMfa, disableMfa, checkMfaCode, mfaEnabled } from "../lib/mfa.js";

/**
 * The signed-in person's own account: profile, password, connected sign-in methods, other sessions and email confirmation.
 * Open to every role (a viewer can still change their own password); it only ever touches the caller's own rows.
 */
export const accountRouter = Router();
accountRouter.use(requireUser);

const ctxOf = (req) => makeContext({ orgId: req.user.org_id, orgName: req.user.org_name, actor: { type: "user", id: req.user.id }, orgRole: req.user.org_role });
const handleOf = (sessionId) => crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 16);
const fail = (res, err) => {
  const status = err instanceof SignInError ? 400 : err.status || 400;
  res.status(status).json({ error: err.message || "Something went wrong." });
};

accountRouter.get("/", async (req, res) => {
  try {
    const account = await getAccount(ctxOf(req));
    const current = handleOf(readSessionCookie(req) || "");
    const sessions = (await query("SELECT id, created_at, expires_at, user_agent FROM sessions WHERE user_id = $1 AND expires_at > now() AND ended_at IS NULL ORDER BY created_at DESC", [req.user.id])).map((s) => ({
      handle: handleOf(s.id),
      created_at: s.created_at,
      expires_at: s.expires_at,
      user_agent: s.user_agent,
      current: handleOf(s.id) === current,
    }));
    res.json({
      ...account,
      has_password: await hasPassword(req.user.id),
      identities: await identitiesOf(req.user.id),
      providers: listProviders(),
      sessions,
    });
  } catch (err) {
    fail(res, err);
  }
});

accountRouter.post("/profile", async (req, res) => {
  try {
    res.json(await updateProfile(ctxOf(req), { name: req.body?.name }));
  } catch (err) {
    fail(res, err);
  }
});

/** Changing the password needs the current one. A person who signed up with Google or Microsoft has none, so they may just set one. */
/* ---- two-factor sign-in ---- */
accountRouter.get("/mfa", async (req, res) => res.json(await mfaStatus(req.user.id)));
accountRouter.post("/mfa/start", async (req, res) => { try { res.json(await startMfa(req.user)); } catch (err) { fail(res, err); } });
accountRouter.post("/mfa/enable", async (req, res) => { try { res.json(await enableMfa(req.user, req.body?.code)); } catch (err) { fail(res, err); } });
accountRouter.post("/mfa/disable", async (req, res) => {
  try {
    if (!(await mfaEnabled(req.user.id))) return res.json({ enabled: false });
    if (await hasPassword(req.user.id)) {
      const ok = await one("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
      const { verifyPassword } = await import("../lib/auth.js");
      if (!verifyPassword(String(req.body?.password || ""), ok.password_hash)) return res.status(400).json({ error: "Your password is not right." });
    }
    if (!(await checkMfaCode(req.user.id, req.body?.code))) return res.status(400).json({ error: "That code is not right." });
    await disableMfa(req.user.id);
    res.json({ enabled: false });
  } catch (err) { fail(res, err); }
});

accountRouter.post("/password", async (req, res) => {
  try {
    if (await hasPassword(req.user.id)) {
      return res.json(await changePassword(ctxOf(req), { currentPassword: req.body?.currentPassword, newPassword: req.body?.newPassword }));
    }
    const check = validatePassword(req.body?.newPassword);
    if (!check.ok) return res.status(400).json({ error: check.error });
    await query("UPDATE users SET password_hash = $2 WHERE id = $1", [req.user.id, hashPassword(check.value)]);
    res.json({ changed: true });
  } catch (err) {
    fail(res, err);
  }
});

/** Signs out other devices: one by its handle, or every other session with others:true. The session making the request stays. */
accountRouter.post("/sessions/revoke", async (req, res) => {
  const current = readSessionCookie(req) || "";
  const mine = await query("SELECT id FROM sessions WHERE user_id = $1", [req.user.id]);
  let ids = [];
  if (req.body?.others) ids = mine.map((s) => s.id).filter((id) => id !== current);
  else if (req.body?.handle) ids = mine.map((s) => s.id).filter((id) => handleOf(id) === String(req.body.handle) && id !== current);
  if (ids.length) await query("DELETE FROM sessions WHERE id = ANY($1::text[])", [ids]);
  res.json({ revoked: ids.length });
});

accountRouter.post("/identities/disconnect", async (req, res) => {
  try {
    res.json(await disconnectIdentity(req.user.id, String(req.body?.provider || "")));
  } catch (err) {
    fail(res, err);
  }
});

accountRouter.post("/verify-email/resend", async (req, res) => {
  try {
    res.json(await sendVerificationEmail({ id: req.user.id }));
  } catch (err) {
    fail(res, err);
  }
});
