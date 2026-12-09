// Signing in with an account, from the sign-in page's code to the app's session.
//   node scripts/test-accounts.ts
// Runs the real routes in-process on an in-memory database. Firebase tokens are
// made here in the Auth emulator's unsigned format, which the server accepts
// only when it is told an emulator is in use; the last check proves a server
// without one rejects them.
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { Store } from "../src/db.ts";
import { challengeFor, verifyIdToken, type FirebaseConfig } from "../src/identity.ts";
import { nodeSql } from "../src/sql-node.ts";

const firebase: FirebaseConfig = { projectId: "demo-agentboard", apiKey: "emulator", authDomain: "localhost", providers: ["google", "password"], emulatorUrl: "http://127.0.0.1:9099" };
const store = await Store.open(nodeSql(":memory:"));
const app = createApp({ store: async () => store, publicUrl: () => undefined, mayCreateBoard: () => false, firebase: () => firebase });
const step = (s: string) => console.log(`  ✓ ${s}`);

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const idToken = (claims: Record<string, unknown>) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    iss: "https://securetoken.google.com/demo-agentboard",
    aud: "demo-agentboard",
    sub: "uid-ada",
    email: "Ada@Example.com",
    email_verified: true,
    name: "Ada",
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  })}.`;
const post = (path: string, body: unknown, key?: string) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
const get = (path: string, key: string) => app.request(path, { headers: { authorization: `Bearer ${key}` } });
const pkce = async () => {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  return { verifier, challenge: await challengeFor(verifier) };
};

// The page's settings are public and say what to show.
const config = await (await app.request("/auth/config")).json();
assert.equal(config.projectId, "demo-agentboard");
assert.deepEqual(config.providers, ["google", "password"]);
step("the sign-in page gets its public settings");

// First sign-in: an account and a board appear, and the app gets a session.
const first = await pkce();
const codeRes = await post("/auth/codes", { id_token: idToken({}), challenge: first.challenge });
assert.equal(codeRes.status, 201);
const { code } = await codeRes.json();
const tokenRes = await post("/auth/token", { code, verifier: first.verifier, device: "Ada's MacBook" });
assert.equal(tokenRes.status, 201);
const signedIn = await tokenRes.json();
assert.match(signedIn.session_token, /^session_/);
assert.equal(signedIn.user.email, "ada@example.com");
assert.equal(signedIn.workspace.name, "My board");
step("first sign-in makes an account and a board, and the app gets a session");

const me = await (await get("/api/me", signedIn.session_token)).json();
assert.deepEqual(me.user, { email: "ada@example.com", name: "Ada" });
assert.equal((await get("/api/board", signedIn.session_token)).status, 200);
step("the session opens the board like an owner key");

// A code works once, and only with the verifier that made its challenge.
assert.equal((await post("/auth/token", { code, verifier: first.verifier })).status, 400);
const second = await pkce();
const { code: code2 } = await (await post("/auth/codes", { id_token: idToken({}), challenge: second.challenge })).json();
assert.equal((await post("/auth/token", { code: code2, verifier: first.verifier })).status, 400);
assert.equal((await post("/auth/token", { code: code2, verifier: second.verifier })).status, 400, "a wrong try spends the code");
step("a code works once, and only for the app that started the sign-in");

// Signing in again, on another device, reaches the same board.
const third = await pkce();
const { code: code3 } = await (await post("/auth/codes", { id_token: idToken({}), challenge: third.challenge })).json();
const other = await (await post("/auth/token", { code: code3, verifier: third.verifier, device: "Ada's PC" })).json();
assert.equal(other.workspace.id, signedIn.workspace.id);
step("signing in again reaches the same board");

// Refused: unverified email, another project, expired, and nonsense.
const refused = async (claims: Record<string, unknown>) => {
  const { challenge } = await pkce();
  return (await post("/auth/codes", { id_token: idToken(claims), challenge })).status;
};
assert.equal(await refused({ email_verified: false }), 401);
assert.equal(await refused({ aud: "someone-else" }), 401);
assert.equal(await refused({ exp: Math.floor(Date.now() / 1000) - 10 }), 401);
assert.equal((await post("/auth/codes", { id_token: "nonsense", challenge: (await pkce()).challenge })).status, 401);
assert.equal((await post("/auth/codes", { id_token: idToken({}), challenge: "short" })).status, 400);
step("unverified email, wrong project, expired and malformed tokens are refused");

// Signing out ends this device only.
assert.equal((await post("/api/sign-out", {}, signedIn.session_token)).status, 204);
assert.equal((await get("/api/board", signedIn.session_token)).status, 401);
assert.equal((await get("/api/board", other.session_token)).status, 200);
step("signing out ends this device's session and leaves the other");

// Another person gets their own board and can't see Ada's.
const bob = await pkce();
const { code: bobCode } = await (await post("/auth/codes", { id_token: idToken({ sub: "uid-bob", email: "bob@example.com", name: "Bob" }), challenge: bob.challenge })).json();
const bobSession = await (await post("/auth/token", { code: bobCode, verifier: bob.verifier })).json();
assert.notEqual(bobSession.workspace.id, signedIn.workspace.id);
step("each account has its own board");

// Without an emulator, an unsigned token is never accepted.
assert.equal(await verifyIdToken(idToken({}), { ...firebase, emulatorUrl: undefined }), undefined);
const off = createApp({ store: async () => store, publicUrl: () => undefined, mayCreateBoard: () => false });
assert.equal((await off.request("/auth/config")).status, 404);
step("a server without an emulator rejects unsigned tokens; accounts off means 404");

console.log("\naccounts: all checks passed");
