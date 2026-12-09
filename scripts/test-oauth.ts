// An agent product connecting with the user's account (OAuth), end to end.
//   node scripts/test-oauth.ts
// Runs the real routes in-process on an in-memory database, playing both the
// app (Claude, ChatGPT, ...) and the sign-in page. Firebase tokens are made in
// the Auth emulator's unsigned format, as in test-accounts.ts.
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { Store } from "../src/db.ts";
import { challengeFor, type FirebaseConfig } from "../src/identity.ts";
import { nodeSql } from "../src/sql-node.ts";

const BASE = "http://localhost";
const firebase: FirebaseConfig = { projectId: "demo-agentboard", apiKey: "emulator", authDomain: "localhost", providers: ["google"], emulatorUrl: "http://127.0.0.1:9099" };
const store = await Store.open(nodeSql(":memory:"));
const app = createApp({ store: async () => store, publicUrl: () => undefined, mayCreateBoard: () => false, firebase: () => firebase });
const step = (s: string) => console.log(`  ✓ ${s}`);

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const idToken = (sub = "uid-ada", email = "ada@example.com") =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    iss: "https://securetoken.google.com/demo-agentboard", aud: "demo-agentboard", sub, email, email_verified: true, name: "Ada",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.`;
const postJson = (path: string, body: unknown, key?: string) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
const postForm = (path: string, body: Record<string, string>) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
const pkce = async () => {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  return { verifier, challenge: await challengeFor(verifier) };
};
const mcp = async (token: string, method: string, params: object = {}) => {
  const r = await app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: r.status, body: r.status === 200 ? await r.json() : null, auth: r.headers.get("www-authenticate") };
};
const whoami = async (token: string) => {
  const { body } = await mcp(token, "tools/call", { name: "whoami", arguments: {} });
  return JSON.parse(body.result.content[0].text).data.you as string;
};

/** The app's side up to the Allow screen: authorize, and land on the sign-in page. */
async function startConnecting(clientId: string, redirectUri: string, extra: Record<string, string> = {}) {
  const { verifier, challenge } = await pkce();
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "st-123", scope: "board", resource: `${BASE}/mcp`, ...extra });
  const r = await app.request(`/oauth/authorize?${q}`);
  return { r, verifier, request: new URL(r.headers.get("location") ?? "/", BASE).searchParams.get("request") ?? "" };
}
/** The sign-in page's side: sign in, read the request, Allow. Returns where the browser goes. */
async function allow(request: string, choice: { name?: string; agent_id?: string }, who = idToken()) {
  const r = await postJson("/oauth/approve", { id_token: who, request, ...choice });
  return { status: r.status, redirect: r.status === 200 ? new URL((await r.json()).redirect) : undefined };
}
const exchange = (code: string, verifier: string, clientId: string, redirectUri: string) =>
  postForm("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri });

// ---- Discovery ------------------------------------------------------------
const bare = await mcp("", "tools/list");
assert.equal(bare.status, 401);
assert.equal(bare.auth, `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
assert.match((await mcp("oat_nonsense", "tools/list")).auth ?? "", /error="invalid_token"/);
const prm = await (await app.request("/.well-known/oauth-protected-resource/mcp")).json();
assert.equal(prm.resource, `${BASE}/mcp`);
assert.deepEqual(prm.authorization_servers, [BASE]);
const asm = await (await app.request("/.well-known/oauth-authorization-server")).json();
assert.equal(asm.issuer, BASE);
assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);
assert.equal(asm.client_id_metadata_document_supported, true);
assert.equal((await app.request("/.well-known/oauth-authorization-server", { headers: { origin: "https://claude.ai" } })).headers.get("access-control-allow-origin"), "*");
step("a 401 from /mcp points to the metadata, which names this server as the authorization server");

const offApp = createApp({ store: async () => store, publicUrl: () => undefined, mayCreateBoard: () => false });
assert.equal((await offApp.request("/mcp", { method: "POST" })).headers.get("www-authenticate"), null);
assert.equal((await offApp.request("/.well-known/oauth-authorization-server")).status, 404);
step("with accounts off there is no OAuth at all");

// ---- Registration -----------------------------------------------------------
const CALLBACK = "https://claude.example/api/mcp/auth_callback";
const reg = await postJson("/oauth/register", { client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_post" });
assert.equal(reg.status, 201);
const client = await reg.json();
assert.match(client.client_id, /^app_/);
assert.equal(client.token_endpoint_auth_method, "none", "only public clients");
for (const bad of [["http://evil.example/cb"], ["javascript:alert(1)"], ["https://x.example/cb#frag"], []]) {
  assert.equal((await postJson("/oauth/register", { client_name: "x", redirect_uris: bad })).status, 400, JSON.stringify(bad));
}
step("apps can register themselves, only with safe redirect addresses, and only as public clients");

// ---- Authorize: what is shown, what is sent back ---------------------------------
assert.equal((await startConnecting("app_nobody", CALLBACK)).r.status, 400);
const wrongPlace = await startConnecting(client.client_id, "https://evil.example/steal");
assert.equal(wrongPlace.r.status, 400, "an unregistered redirect is shown an error page, never redirected to");
assert.equal(wrongPlace.r.headers.get("location"), null);
const noPkce = await app.request(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: CALLBACK, state: "s" })}`);
assert.equal(noPkce.status, 302);
const noPkceBack = new URL(noPkce.headers.get("location")!);
assert.equal(noPkceBack.searchParams.get("error"), "invalid_request");
assert.equal(noPkceBack.searchParams.get("state"), "s");
const wrongResource = await startConnecting(client.client_id, CALLBACK, { resource: "https://other.example/mcp" });
assert.equal(new URL(wrongResource.r.headers.get("location")!).searchParams.get("error"), "invalid_target");
step("bad apps and redirects stop at an error page; other mistakes go back to the app");

const first = await startConnecting(client.client_id, CALLBACK);
assert.equal(first.r.status, 302);
assert.match(first.r.headers.get("location")!, /^\/signin\/\?request=req_/);
assert.equal((await postJson("/oauth/request", { id_token: "nonsense", request: first.request })).status, 401);
const shown = await (await postJson("/oauth/request", { id_token: idToken(), request: first.request })).json();
assert.equal(shown.app, "Claude");
assert.equal(shown.verified_by, null, "a self-registered name is not vouched for");
assert.equal(shown.returns_to, "claude.example");
assert.equal(shown.board, "My board");
assert.equal(shown.suggested_name, "claude");
step("the Allow screen shows who is asking, where the user goes next, and a name for the agent");

assert.equal((await allow(first.request, { name: "owner" })).status, 400);
const yes = await allow(first.request, { name: shown.suggested_name });
assert.equal(yes.status, 200);
assert.equal(yes.redirect!.origin + yes.redirect!.pathname, CALLBACK);
assert.equal(yes.redirect!.searchParams.get("state"), "st-123");
assert.equal(yes.redirect!.searchParams.get("iss"), BASE);
const code = yes.redirect!.searchParams.get("code")!;
assert.equal((await allow(first.request, { name: "claude" })).status, 400, "a request is answered once");
step("Allow sends the browser back with a code, the state and the issuer, once");

// ---- Tokens -------------------------------------------------------------------
const stranger = await pkce();
assert.equal((await exchange(code, stranger.verifier, client.client_id, CALLBACK)).status, 400);
assert.equal((await exchange(code, first.verifier, client.client_id, CALLBACK)).status, 400, "a wrong verifier spends the code");
step("a code is useless without the app's own verifier, and a wrong try spends it");

const second = await startConnecting(client.client_id, CALLBACK);
const code2 = (await allow(second.request, { name: "claude" })).redirect!.searchParams.get("code")!;
const tokRes = await exchange(code2, second.verifier, client.client_id, CALLBACK);
assert.equal(tokRes.status, 200);
assert.equal(tokRes.headers.get("cache-control"), "no-store");
const tokens = await tokRes.json();
assert.match(tokens.access_token, /^oat_/);
assert.match(tokens.refresh_token, /^ort_/);
assert.equal(tokens.token_type, "Bearer");
assert.equal(tokens.expires_in, 3600);
assert.equal((await exchange(code2, second.verifier, client.client_id, CALLBACK)).status, 400, "a code works once");
assert.equal(await whoami(tokens.access_token), "claude");
step("the app trades the code for tokens and is on the board as the agent \"claude\"");

const tools = (await mcp(tokens.access_token, "tools/list")).body.result.tools as { name: string; annotations?: Record<string, boolean> }[];
assert.ok(tools.length >= 10);
for (const t of tools) assert.equal(typeof t.annotations?.readOnlyHint, "boolean", `${t.name} has a readOnlyHint`);
assert.equal(tools.find((t) => t.name === "check_inbox")!.annotations!.readOnlyHint, true);
assert.equal(tools.find((t) => t.name === "complete_task")!.annotations!.destructiveHint, false);
step("every tool says whether it only reads");

// ---- Refresh and rotation ------------------------------------------------------------
const refreshed = await (await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })).json();
assert.match(refreshed.access_token, /^oat_/);
assert.notEqual(refreshed.refresh_token, tokens.refresh_token);
assert.equal(await whoami(refreshed.access_token), "claude");
step("a refresh gives a new pair for the same agent");

const replay = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
assert.equal(replay.status, 400);
assert.equal((await replay.json()).error, "invalid_grant");
assert.equal((await mcp(refreshed.access_token, "tools/list")).status, 401, "replaying a used refresh token disconnects the app");
assert.equal((await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: refreshed.refresh_token })).status, 400);
step("a refresh token used twice ends the connection, newer tokens included");

// ---- A metadata document (CIMD), a loopback redirect, an existing agent ------------
const DOC = "https://claude.example/oauth/client-metadata.json";
const realFetch = globalThis.fetch;
let fetched = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input) !== DOC) return realFetch(input, init);
  fetched++;
  return new Response(JSON.stringify({ client_id: DOC, client_name: "Claude Code", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"], token_endpoint_auth_method: "none" }), {
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;
const loopback = "http://localhost:53682/callback";
const viaDoc = await startConnecting(DOC, loopback);
assert.equal(viaDoc.r.status, 302, "a loopback redirect matches on any port");
const docShown = await (await postJson("/oauth/request", { id_token: idToken(), request: viaDoc.request })).json();
assert.equal(docShown.app, "Claude Code");
assert.equal(docShown.verified_by, "claude.example");
assert.equal(docShown.returns_to, "localhost:53682");
const claudeAgent = docShown.agents.find((a: { name: string }) => a.name === "claude");
const docCode = (await allow(viaDoc.request, { agent_id: claudeAgent.id })).redirect!.searchParams.get("code")!;
const docTokens = await (await exchange(docCode, viaDoc.verifier, DOC, loopback)).json();
assert.equal(await whoami(docTokens.access_token), "claude", "connected as the agent already on the board");
await startConnecting(DOC, loopback);
assert.equal(fetched, 1, "the document is cached");
assert.equal((await startConnecting(DOC, "http://evil.example:53682/callback")).r.status, 400);
const lying = "https://claude.example/oauth/other.json";
globalThis.fetch = (async () => new Response(JSON.stringify({ client_id: DOC, redirect_uris: ["https://claude.example/cb"] }))) as unknown as typeof fetch;
assert.equal((await startConnecting(lying, "https://claude.example/cb")).r.status, 400, "a document must name itself");
globalThis.fetch = realFetch;
step("an app's metadata document vouches for its name; loopback ports are free; existing agents can be reused");

// ---- Saying no, and disconnecting ---------------------------------------------------
const declined = await startConnecting(client.client_id, CALLBACK);
const no = new URL((await (await postJson("/oauth/deny", { request: declined.request })).json()).redirect);
assert.equal(no.searchParams.get("error"), "access_denied");
assert.equal(no.searchParams.get("state"), "st-123");
step("Cancel goes back to the app with access_denied");

const bobReq = await startConnecting(client.client_id, CALLBACK);
const bobCode = (await allow(bobReq.request, { name: "claude" }, idToken("uid-bob", "bob@example.com"))).redirect!.searchParams.get("code")!;
const bobTokens = await (await exchange(bobCode, bobReq.verifier, client.client_id, CALLBACK)).json();
const bobAgents = (await mcp(bobTokens.access_token, "tools/call", { name: "whoami", arguments: {} })).body;
assert.deepEqual(JSON.parse(bobAgents.result.content[0].text).data.agents, ["claude"], "Bob's board is his own");
assert.equal((await allow(bobReq.request, { agent_id: claudeAgent.id }, idToken("uid-bob", "bob@example.com"))).status, 400);
step("each account connects to its own board, and can't pick another board's agent");

const { session_token } = await (async () => {
  const p = await pkce();
  const { code: c } = await (await postJson("/auth/codes", { id_token: idToken(), challenge: p.challenge })).json();
  return (await postJson("/auth/token", { code: c, verifier: p.verifier })).json();
})();
assert.equal((await mcp(docTokens.access_token, "tools/list")).status, 200);
assert.equal((await app.request(`/api/agents/${claudeAgent.id}/token`, { method: "POST", headers: { authorization: `Bearer ${session_token}` } })).status, 200);
assert.equal((await mcp(docTokens.access_token, "tools/list")).status, 401, "a new link cuts off connected apps too");
assert.equal((await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: docTokens.refresh_token })).status, 400);
step("renewing an agent's link in the app disconnects apps signed in as it");

console.log("\noauth: all checks passed");
