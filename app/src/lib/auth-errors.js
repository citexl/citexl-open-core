/** What to tell someone when a provider sign-in sends them back to the sign-in page with ?error=<code>. */
const TEXT = {
  not_configured: "That sign-in is not set up yet. Use your email and password.",
  denied: "The sign-in was cancelled.",
  bad_state: "That sign-in took too long or was already used. Start again.",
  bad_token: "The sign-in could not be verified. Try again.",
  bad_request: "The sign-in did not complete. Try again.",
  token_refused: "The provider did not accept the sign-in. Try again.",
  provider_unreachable: "Could not reach the provider. Try again in a moment.",
  account_exists: "An account with this email already exists. Sign in with your password, then connect Microsoft from your profile.",
  no_email: "The provider did not share an email address, so an account could not be created.",
  invite_invalid: "That invitation is no longer valid. Ask for a new one.",
  invite_mismatch: "That invitation was sent to a different email address. Sign in with the address it was sent to.",
  identity_taken: "That account is already connected to a different CiteXL account.",
  signed_in_elsewhere: "You were signed out because this account signed in on another device. Each account can be used on one device at a time. Sign in again to continue here; that signs out the other device.",
  failed: "The sign-in did not work. Try again.",
};

export const authErrorText = (code) => (code ? TEXT[code] || TEXT.failed : "");
