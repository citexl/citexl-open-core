/* Load .env into process.env for local dev. In production Railway injects
   these directly, so this is a no-op there. */
import "dotenv/config";
// @ts-check
import { defineConfig } from 'astro/config';

import node from '@astrojs/node';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';


loadEnv({ path: fileURLToPath(new URL('../.env', import.meta.url)) });

// https://astro.build/config
export default defineConfig({
  adapter: node({
    mode: 'standalone'
  }),
  server: {
    host: true
  },
  security: {
    // Railway terminates TLS and forwards plain HTTP, so Astro builds the request
    // URL as http:// while browsers send an https:// Origin header. That mismatch
    // makes the built-in check reject every genuine form submission.
    //
    // CSRF is still covered: the session cookie is SameSite=Lax, so browsers do not
    // attach it to cross-site POST requests — which is the attack this guards against.
    checkOrigin: false
  }
});
