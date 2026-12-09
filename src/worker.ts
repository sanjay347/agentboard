// Cloudflare Workers entry point: the production deployment. The dashboard is
// served from public/ as static assets (see wrangler.jsonc); everything else
// comes here. The database is D1, bound as DB.
import { createApp } from "./app.ts";
import { Store } from "./db.ts";
import { d1Sql } from "./sql-d1.ts";
import type { D1Database } from "./sql-d1.ts";

interface Env {
  DB: D1Database;
  PUBLIC_URL?: string;
  /** Secret (wrangler secret put ADMIN_KEY): sent as X-Admin-Key to create a board. */
  ADMIN_KEY?: string;
  ALLOW_PUBLIC_SIGNUP?: string;
  /** Firebase project for accounts. All three are public values, set as vars in wrangler.jsonc. */
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_API_KEY?: string;
  FIREBASE_AUTH_DOMAIN?: string;
  /** Sign-in methods to offer, comma-separated: google, apple, password. */
  AUTH_PROVIDERS?: string;
}

const providers = (list = "google,password") => list.split(",").map((p) => p.trim()).filter(Boolean);

// The schema check runs once per isolate, not once per request.
let ready: Promise<Store> | undefined;

const app = createApp({
  store: (c) => (ready ??= Store.open(d1Sql((c.env as Env).DB)).catch((e) => { ready = undefined; throw e; })),
  publicUrl: (c) => (c.env as Env).PUBLIC_URL,
  // Never an emulator here: production only accepts tokens Google signed.
  firebase: (c) => {
    const env = c.env as Env;
    if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_API_KEY) return undefined;
    return { projectId: env.FIREBASE_PROJECT_ID, apiKey: env.FIREBASE_API_KEY, authDomain: env.FIREBASE_AUTH_DOMAIN ?? `${env.FIREBASE_PROJECT_ID}.firebaseapp.com`, providers: providers(env.AUTH_PROVIDERS) };
  },
  // Failures only, into Workers Logs (see observability in wrangler.jsonc).
  log: (line) => console.warn(line),
  logOnlyFailures: true,
  mayCreateBoard: (c) => {
    const env = c.env as Env;
    if (env.ALLOW_PUBLIC_SIGNUP === "true") return true;
    const given = c.req.header("x-admin-key");
    return !!env.ADMIN_KEY && !!given && given === env.ADMIN_KEY;
  },
});

export default app;
