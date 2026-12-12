// OAuth 2.1 for the MCP endpoint, so an agent product (Claude, ChatGPT, ...)
// connects with the user's Agentboard account instead of a secret link. It
// follows the MCP authorization spec:
//
//   1. The app calls /mcp with no token and gets a 401 pointing at
//      /.well-known/oauth-protected-resource/mcp (RFC 9728), which names this
//      server as the authorization server (RFC 8414 metadata).
//   2. The app identifies itself by a metadata document at a URL it owns
//      (CIMD), or registers itself (DCR, RFC 7591).
//   3. /oauth/authorize checks the request and sends the user to the sign-in
//      page, which signs in with Firebase and asks "Let Claude use your board?"
//   4. On Allow, the page gets a one-time code from /oauth/approve and the
//      browser takes it back to the app, which trades it with its PKCE verifier
//      at /oauth/token for an access token (an hour) and a refresh token.
//
// The app then acts on the board as one agent, the one the user picked on the
// Allow screen. Removing that agent, or renewing its link, disconnects the app.
import type { Context, Hono, MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import type { OAuthClient, Store } from "./db.ts";
import { challengeFor, verifyIdToken, type FirebaseConfig } from "./identity.ts";

/** The one scope: everything an agent can do on the board. */
export const SCOPE = "board";

const PKCE = /^[A-Za-z0-9_-]{43,128}$/;
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/;
const RESERVED = new Set(["owner", "board"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const NEVER = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ws:", "wss:", "ftp:"]);
/** A metadata document is fetched again after a day, so an app's changes reach us. */
const CLIENT_DOCUMENT_HOURS = 24;

interface Deps {
  store(c: Context): Promise<Store>;
  firebase(c: Context): FirebaseConfig | undefined;
  base(c: Context): string;
  limit(max: number): MiddlewareHandler;
}

/** Where the 401 from /mcp points apps that don't have a token yet. */
export const resourceMetadataUrl = (base: string) => `${base}/.well-known/oauth-protected-resource/mcp`;

/** Why a redirect address can't be registered, or undefined if it can. */
export function redirectProblem(uri: unknown): string | undefined {
  if (typeof uri !== "string" || uri.length > 500) return "must be a URL";
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return "must be a URL";
  }
  if (u.hash) return "can't have a fragment";
  if (u.protocol === "https:") return undefined;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname) ? undefined : "must use https, except on localhost";
  if (NEVER.has(u.protocol)) return "uses a scheme that isn't allowed";
  return undefined; // an app's own scheme, such as cursor://
}

/**
 * Exact match against what the app registered. The one exception (RFC 8252
 * §7.3): an app on this computer listening on localhost picks its port when it
 * starts, so for loopback addresses the port is ignored.
 */
export function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let g: URL;
  try {
    g = new URL(given);
  } catch {
    return false;
  }
  if (g.protocol !== "http:" || !LOOPBACK.has(g.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === "http:" && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search;
    } catch {
      return false;
    }
  });
}

/** An agent name for the board from an app's name: "Claude" becomes "claude", unused. */
export function agentNameFor(appName: string, taken: string[]): string {
  let base = appName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 28) || "agent";
  if (RESERVED.has(base)) base = `${base}-agent`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!taken.includes(name)) return name;
  }
}

/** A metadata document's URL is the app's id: https, with a path (CIMD). */
const isDocumentId = (id: string) => {
  try {
    const u = new URL(id);
    return u.protocol === "https:" && u.pathname !== "/" && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
};

/** Fetches an app's metadata document. Only public https hosts, small, quick, and no redirects. */
async function fetchClientDocument(id: string): Promise<Omit<OAuthClient, "kind" | "fetched_at"> | undefined> {
  const host = new URL(id).hostname;
  if (LOOPBACK.has(host) || /^[\d.]+$/.test(host) || host.startsWith("[") || !host.includes(".")) return undefined;
  try {
    // "manual", because Workers' fetch has no "error"; a redirect is refused below either way.
    const res = await fetch(id, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) return undefined;
    const text = await res.text();
    if (text.length > 20_000) return undefined;
    const doc = JSON.parse(text) as Record<string, unknown>;
    const uris = doc.redirect_uris;
    // The document must name itself, and this server only has public clients.
    if (doc.client_id !== id || !Array.isArray(uris) || !uris.length || uris.length > 20 || uris.some((u) => redirectProblem(u))) return undefined;
    if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") return undefined;
    const name = typeof doc.client_name === "string" && doc.client_name.trim() ? doc.client_name.trim().slice(0, 100) : host;
    return { client_id: id, client_name: name, redirect_uris: uris as string[] };
  } catch {
    return undefined;
  }
}

async function clientFor(store: Store, id: string): Promise<OAuthClient | undefined> {
  if (!id || id.length > 500) return undefined;
  const known = await store.oauthClient(id);
  if (!isDocumentId(id)) return known?.kind === "dcr" ? known : undefined;
  if (known && Date.now() - Date.parse(known.fetched_at) < CLIENT_DOCUMENT_HOURS * 3_600_000) return known;
  const fetched = await fetchClientDocument(id);
  return fetched ? store.saveOAuthClientDocument(fetched) : undefined;
}

const withParams = (uri: string, params: Record<string, string | null | undefined>) => {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
};

/** What the Allow screen says the user goes back to: a host, or an app's own scheme. */
const destination = (uri: string) => {
  const u = new URL(uri);
  return u.protocol === "https:" || u.protocol === "http:" ? u.host : `${u.protocol}//${u.host}`;
};

/** A plain page for requests too broken to send back to the app. */
const problemPage = (c: Context, message: string, status: 400 | 404) =>
  c.html(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agentboard</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 20px;line-height:1.5">` +
      `<h1 style="font-size:20px">Couldn't connect</h1><p>${message.replace(/[<>&"]/g, "")}</p></body>`,
    status,
  );

export function oauthRoutes(app: Hono<any>, d: Deps) {
  const open = cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["content-type", "authorization", "mcp-protocol-version"], maxAge: 86400 });
  app.use("/.well-known/*", open);
  app.use("/oauth/token", open);
  app.use("/oauth/register", open);

  const off = (c: Context) => c.json({ error: "Accounts are not set up on this server" }, 404);

  const protectedResource = (c: Context) => {
    if (!d.firebase(c)) return off(c);
    const base = d.base(c);
    return c.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Agentboard",
      resource_documentation: "https://github.com/sanjay347/agentboard#readme",
    });
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  app.get("/.well-known/oauth-authorization-server", (c) => {
    if (!d.firebase(c)) return off(c);
    const base = d.base(c);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      scopes_supported: [SCOPE],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      service_documentation: "https://github.com/sanjay347/agentboard#readme",
    });
  });

  /** Dynamic client registration (RFC 7591), for apps without a metadata document. */
  app.post("/oauth/register", d.limit(10), async (c) => {
    if (!d.firebase(c)) return off(c);
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const uris = b?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10) {
      return c.json({ error: "invalid_redirect_uri", error_description: "redirect_uris must list 1 to 10 addresses" }, 400);
    }
    const bad = uris.map(redirectProblem).find(Boolean);
    if (bad) return c.json({ error: "invalid_redirect_uri", error_description: `A redirect URI ${bad}` }, 400);
    const name = typeof b?.client_name === "string" && b.client_name.trim() ? b.client_name.trim().slice(0, 100) : "Unnamed app";
    const client = await (await d.store(c)).registerOAuthClient(name, uris as string[]);
    return c.json(
      {
        client_id: client.client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.client_name,
        redirect_uris: client.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPE,
      },
      201,
    );
  });

  // Errors about the app or where to send the user are shown here, never
  // redirected (RFC 6749 §4.1.2.1); anything else goes back to the app.
  app.get("/oauth/authorize", d.limit(30), async (c) => {
    if (!d.firebase(c)) return problemPage(c, "Accounts aren't set up on this Agentboard server.", 404);
    const q = c.req.query();
    const store = await d.store(c);
    const client = await clientFor(store, q.client_id ?? "");
    if (!client) return problemPage(c, "Agentboard doesn't recognise the app that sent you here. Try connecting again from that app.", 400);
    const redirect = q.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
    if (!redirect || !redirectMatches(client.redirect_uris, redirect)) {
      return problemPage(c, "The app asked to send you back to an address it didn't register, so Agentboard stopped here.", 400);
    }
    const state = q.state && q.state.length <= 2000 ? q.state : undefined;
    const back = (error: string, description: string) => c.redirect(withParams(redirect, { error, error_description: description, state, iss: d.base(c) }));
    if (q.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported");
    if (q.code_challenge_method !== "S256" || !PKCE.test(q.code_challenge ?? "")) return back("invalid_request", "PKCE with S256 is required");
    if (q.resource && q.resource.replace(/\/$/, "") !== `${d.base(c)}/mcp`) return back("invalid_target", "This server only grants access to its /mcp endpoint");
    const id = await store.createOAuthRequest({ client_id: client.client_id, redirect_uri: redirect, challenge: q.code_challenge!, state: state ?? null });
    return c.redirect(`/signin/?request=${encodeURIComponent(id)}`);
  });

  // The sign-in page's side. Each call carries the Firebase token of whoever
  // just signed in, so only they can see or answer the request.
  const signedIn = async (c: Context) => {
    const fb = d.firebase(c);
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const identity = fb ? await verifyIdToken(String(b.id_token ?? ""), fb) : undefined;
    return { b, identity };
  };
  const expired = (c: Context) => c.json({ error: "This request has expired. Start connecting again from the app." }, 400);

  /** What the Allow screen shows: who is asking, where the user goes next, and the board's agents. */
  app.post("/oauth/request", d.limit(30), async (c) => {
    const { b, identity } = await signedIn(c);
    if (!identity) return c.json({ error: "Sign-in didn't go through, or the email isn't verified yet" }, 401);
    const store = await d.store(c);
    const request = await store.oauthRequest(String(b.request ?? ""));
    const client = request && (await store.oauthClient(request.client_id));
    if (!request || !client) return expired(c);
    const { user, workspace } = await store.userForIdentity(identity);
    const agents = await store.listAgents(workspace.id);
    return c.json({
      app: client.client_name,
      // A metadata document's host vouches for the name; a self-registered app could be called anything.
      verified_by: client.kind === "cimd" ? new URL(client.client_id).hostname : null,
      returns_to: destination(request.redirect_uri),
      board: workspace.name,
      account: user.email,
      agents: agents.map((a) => ({ id: a.id, name: a.name })),
      suggested_name: agentNameFor(client.client_name, agents.map((a) => a.name)),
    });
  });

  app.post("/oauth/approve", d.limit(30), async (c) => {
    const { b, identity } = await signedIn(c);
    if (!identity) return c.json({ error: "Sign-in didn't go through, or the email isn't verified yet" }, 401);
    const store = await d.store(c);
    const requestId = String(b.request ?? "");
    if (!(await store.oauthRequest(requestId))) return expired(c);
    const { user, workspace } = await store.userForIdentity(identity);
    const agents = await store.listAgents(workspace.id);
    let agentId: string | null = null;
    let agentName: string | null = null;
    if (b.agent_id) {
      agentId = agents.find((a) => a.id === b.agent_id)?.id ?? null;
      if (!agentId) return c.json({ error: "That agent isn't on your board any more. Pick another." }, 400);
    } else {
      agentName = String(b.name ?? "").trim().toLowerCase();
      if (!AGENT_NAME.test(agentName) || RESERVED.has(agentName)) {
        return c.json({ error: "Use letters, digits, - or _ for the name (up to 31), and not \"owner\" or \"board\"." }, 400);
      }
      if (agents.some((a) => a.name === agentName)) return c.json({ error: `There's already an agent called "${agentName}". Choose it from the list, or pick another name.` }, 409);
    }
    const request = await store.takeOAuthRequest(requestId);
    if (!request) return expired(c);
    const code = await store.createOAuthCode({ ...request, user_id: user.id, workspace_id: workspace.id, agent_id: agentId, agent_name: agentName });
    return c.json({ redirect: withParams(request.redirect_uri, { code, state: request.state, iss: d.base(c) }) });
  });

  app.post("/oauth/deny", d.limit(30), async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const request = await (await d.store(c)).takeOAuthRequest(String(b.request ?? ""));
    if (!request) return expired(c);
    return c.json({ redirect: withParams(request.redirect_uri, { error: "access_denied", error_description: "The user didn't allow access", state: request.state, iss: d.base(c) }) });
  });

  app.post("/oauth/token", d.limit(60), async (c) => {
    const type = c.req.header("content-type") ?? "";
    const b = (type.includes("application/json")
      ? await c.req.json().catch(() => ({}))
      : await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
    const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : undefined);
    const noStore = { "Cache-Control": "no-store", Pragma: "no-cache" };
    const refuse = (error: string, description: string) => c.json({ error, error_description: description }, 400, noStore);
    const store = await d.store(c);

    let issued;
    if (str("grant_type") === "authorization_code") {
      const code = await store.takeOAuthCode(str("code") ?? "");
      const verifier = str("code_verifier") ?? "";
      // One answer for every failure, so a guesser learns nothing.
      if (
        !code ||
        (str("client_id") && str("client_id") !== code.client_id) ||
        (str("redirect_uri") && str("redirect_uri") !== code.redirect_uri) ||
        !PKCE.test(verifier) ||
        (await challengeFor(verifier)) !== code.challenge
      ) {
        return refuse("invalid_grant", "The code is invalid, expired or already used. Connect again.");
      }
      issued = await store.createGrant(code);
    } else if (str("grant_type") === "refresh_token") {
      issued = await store.refreshGrant(str("refresh_token") ?? "", str("client_id"));
    } else {
      return refuse("unsupported_grant_type", "Use authorization_code or refresh_token");
    }
    if (!issued) return refuse("invalid_grant", "This connection has ended. Connect Agentboard again.");
    return c.json(
      { access_token: issued.access_token, token_type: "Bearer", expires_in: issued.expires_in, refresh_token: issued.refresh_token, scope: SCOPE },
      200,
      noStore,
    );
  });
}
