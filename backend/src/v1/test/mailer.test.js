import { test } from "node:test";
import assert from "node:assert/strict";
import { sendMail, parseFrom, hasMailer } from "../../lib/mailer.js";

// Stubs only: fetch is replaced, no real mail is sent.
const KEYS = ["BREVO_API_KEY", "MAIL_FROM"];
async function withEnv(env, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try { await fn(); } finally {
    globalThis.fetch = realFetch;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test("a message goes to Brevo with the api-key header, sender, recipient, subject, HTML and text", async () => {
  await withEnv({ BREVO_API_KEY: "xkeysib-test", MAIL_FROM: "CiteXL <hello@example.test>" }, async () => {
    assert.equal(hasMailer(), true);
    const calls = [];
    globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return { ok: true, status: 201, json: async () => ({ messageId: "<1@x>" }) }; };
    const r = await sendMail({ to: "a@example.test", subject: "Hi", html: "<p>Hi</p>", text: "Hi" });
    assert.equal(r.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(calls[0].init.headers["api-key"], "xkeysib-test");
    const body = JSON.parse(calls[0].init.body);
    assert.deepEqual(body.sender, { email: "hello@example.test", name: "CiteXL" });
    assert.deepEqual(body.to, [{ email: "a@example.test" }]);
    assert.equal(body.subject, "Hi");
    assert.equal(body.htmlContent, "<p>Hi</p>");
    assert.equal(body.textContent, "Hi");
  });
});

test("a Brevo error comes back as a message and does not throw", async () => {
  await withEnv({ BREVO_API_KEY: "xkeysib-test", MAIL_FROM: "CiteXL <hello@example.test>" }, async () => {
    globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ code: "invalid_parameter", message: "Sender is not valid" }) });
    const r = await sendMail({ to: "a@example.test", subject: "Hi", text: "Hi" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "Sender is not valid");
  });
  await withEnv({ BREVO_API_KEY: "xkeysib-test", MAIL_FROM: "CiteXL <hello@example.test>" }, async () => {
    globalThis.fetch = async () => { throw new Error("offline"); };
    const r = await sendMail({ to: "a@example.test", subject: "Hi", text: "Hi" });
    assert.equal(r.ok, false);
    assert.equal(r.error, "Could not reach the mail provider.");
  });
});

test("a key without MAIL_FROM is reported and nothing is sent", async () => {
  await withEnv({ BREVO_API_KEY: "xkeysib-test" }, async () => {
    let fetched = false;
    globalThis.fetch = async () => { fetched = true; return { ok: true }; };
    const r = await sendMail({ to: "a@example.test", subject: "Hi", text: "Hi" });
    assert.equal(r.ok, false);
    assert.match(r.error, /MAIL_FROM is not set/);
    assert.equal(fetched, false);
  });
});

test("with no key the message is only logged and nothing is sent", async () => {
  await withEnv({}, async () => {
    assert.equal(hasMailer(), false);
    let fetched = false;
    globalThis.fetch = async () => { fetched = true; return { ok: true }; };
    const log = console.log; console.log = () => {};
    try { const r = await sendMail({ to: "a@example.test", subject: "Hi", text: "Hi" }); assert.equal(r.devLogged, true); } finally { console.log = log; }
    assert.equal(fetched, false);
  });
});

test("the From address is split into name and email", () => {
  assert.deepEqual(parseFrom("CiteXL <hello@example.test>"), { name: "CiteXL", email: "hello@example.test" });
  assert.deepEqual(parseFrom('"Geo, Lytics" <hello@example.test>'), { name: "Geo, Lytics", email: "hello@example.test" });
  assert.deepEqual(parseFrom("hello@example.test"), { email: "hello@example.test" });
});
