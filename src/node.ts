// Node entry point: local development and CI. Serves the dashboard from
// public/ and the database from a SQLite file.
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { IncomingMessage } from "node:http";
import { createApp } from "./app.ts";
import { Store } from "./db.ts";
import { nodeSql } from "./sql-node.ts";

const PORT = Number(process.env.PORT ?? 8787);
const PUBLIC_URL = process.env.PUBLIC_URL?.replace(/\/$/, "");
// Accounts: a real Firebase project, or for development the Auth emulator
// (FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 with a demo-* project id).
const projectId = process.env.FIREBASE_PROJECT_ID;
const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const firebase = projectId
  ? {
      projectId,
      apiKey: process.env.FIREBASE_API_KEY ?? (emulatorHost ? "emulator" : ""),
      authDomain: process.env.FIREBASE_AUTH_DOMAIN ?? `${projectId}.firebaseapp.com`,
      providers: (process.env.AUTH_PROVIDERS ?? "google,password").split(",").map((p) => p.trim()).filter(Boolean),
      emulatorUrl: emulatorHost ? `http://${emulatorHost}` : undefined,
    }
  : undefined;
if (firebase && !firebase.apiKey) throw new Error("FIREBASE_API_KEY is required with FIREBASE_PROJECT_ID");

const store = await Store.open(nodeSql(process.env.DB_PATH ?? "data/agentboard.db"));

const app = createApp({
  store: async () => store,
  publicUrl: () => PUBLIC_URL,
  firebase: () => firebase,
  // One line per request, for seeing what a client actually calls. Off unless asked for.
  log: process.env.LOG_REQUESTS === "1" ? (line) => console.log(line) : undefined,
  // Local only if it came straight from this machine, not through a tunnel or proxy.
  mayCreateBoard: (c) => {
    const incoming = (c.env as { incoming?: IncomingMessage })?.incoming;
    const local = !c.req.header("x-forwarded-for") && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(incoming?.socket.remoteAddress ?? "");
    return local || process.env.ALLOW_PUBLIC_SIGNUP === "true";
  },
});
app.use("/*", serveStatic({ root: "./public" }));
serve({ fetch: app.fetch, port: PORT }, () => console.log(`agentboard listening on ${PUBLIC_URL ?? `http://localhost:${PORT}`}`));
