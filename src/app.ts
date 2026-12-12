// HTTP surface: the MCP endpoint for agents, a REST API for the owner and the
// iOS app, and health. Built on Hono so the same code runs under Node (local
// development, CI) and on Cloudflare Workers (production). It keeps nothing in
// memory between requests except a best-effort rate limiter.
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Context, Next } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Session, Store, User, Workspace } from "./db.ts";
import { challengeFor, verifyIdToken, type FirebaseConfig } from "./identity.ts";
import { buildMcpServer } from "./mcp.ts";
import { oauthRoutes, resourceMetadataUrl } from "./oauth.ts";

export interface Runtime {
  /** The store for this request. Workers bind the database per request, so this is a function. */
  store(c: Context): Promise<Store>;
  /** Public base URL for connector links; falls back to the request's own origin. */
  publicUrl(c: Context): string | undefined;
  /** Who may create a board: a request from this machine, the admin key, or anyone if public sign-up is on. */
  mayCreateBoard(c: Context): boolean;
  /** Sign-in with accounts, when this deployment has a Firebase project. */
  firebase?(c: Context): FirebaseConfig | undefined;
  /** Optional request log, one line per request, with agent tokens masked. */
  log?: (line: string) => void;
  /** Log only failed requests (status 400 and up). Production logs are metered, and successes are the noise. */
  logOnlyFailures?: boolean;
}

type Vars = { workspace: Workspace; store: Store; session?: Session; user?: User };

export function createApp(rt: Runtime) {
  const app = new Hono<{ Variables: Vars }>();
  // Agent tokens can travel in the path, so no log line ever contains one.
  const safePath = (c: Context) => c.req.path.replace(/\/mcp\/[^/]+/, "/mcp/…");
  if (rt.log) {
    const log = rt.log;
    app.use("*", async (c, next) => { // first, so it sees every route
      const started = Date.now();
      await next();
      if (rt.logOnlyFailures && c.res.status < 400) return;
      log(`${c.req.method} ${safePath(c)} ${c.res.status} ${Date.now() - started}ms`);
    });
  }
  app.onError((err, c) => {
    console.error(`${c.req.method} ${safePath(c)} threw: ${err.stack ?? err}`);
    return c.json({ error: "Something went wrong on the board. Try again." }, 500);
  });

  // Fixed-window limit per client address. In memory, so per instance (per
  // isolate on Workers): a brake on runaway clients, not a security boundary.
  const hits = new Map<string, { n: number; reset: number }>();
  const limit = (max: number) => async (c: Context, next: Next) => {
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0].trim() ?? "local";
    const key = `${max}:${ip}`;
    const t = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < t) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, (h = { n: 0, reset: t + 60_000 }));
    }
    if (++h.n > max) return c.json({ error: "Too many requests, slow down" }, 429);
    await next();
  };

  const bearer = (c: Context) => /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  const baseUrl = (c: Context) => (rt.publicUrl(c) ?? new URL(c.req.url).origin).replace(/\/$/, "");

  app.get("/healthz", (c) => c.json({ ok: true }));

  // ---- MCP endpoint for agents ------------------------------------------
  // Three ways in: an OAuth access token from an app connected with the user's
  // account (src/oauth.ts), or the agent's own token, as a Bearer header or in
  // the path for agent products whose connector form only accepts a URL.
  const handleMcp = async (c: Context) => {
    const store = await rt.store(c);
    const token = c.req.param("token") ?? bearer(c);
    const agent = !token ? undefined : token.startsWith("oat_") ? await store.agentByAccessToken(token) : await store.agentByToken(token);
    if (!agent) {
      // Tells an OAuth-capable app where to start (RFC 9728), when accounts are on.
      if (rt.firebase?.(c)) {
        c.header("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl(baseUrl(c))}"${token ? ', error="invalid_token"' : ""}`);
      }
      return c.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unknown or missing agent token" }, id: null }, 401);
    }
    if (c.req.method !== "POST") return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }, 405);
    const server = buildMcpServer(store, agent);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  };
  // Browser-based MCP clients (the MCP Inspector, web apps) need to read the 401's header.
  const mcpCors = cors({ origin: "*", allowHeaders: ["content-type", "authorization", "mcp-protocol-version", "mcp-session-id"], exposeHeaders: ["WWW-Authenticate", "Mcp-Session-Id"] });
  app.use("/mcp", mcpCors);
  app.use("/mcp/*", mcpCors);
  app.all("/mcp", limit(300), handleMcp);
  app.all("/mcp/:token", limit(300), handleMcp);

  // ---- OAuth for agent products -------------------------------------------
  oauthRoutes(app, { store: rt.store, firebase: (c) => rt.firebase?.(c), base: baseUrl, limit });

  // ---- Owner API ---------------------------------------------------------
  // New boards can only be created from this machine, with the admin key, or
  // when public sign-up is on, so a public deployment isn't open to strangers.
  app.post("/api/workspaces", limit(10), async (c) => {
    if (!rt.mayCreateBoard(c)) return c.json({ error: "Creating boards is not open on this server" }, 403);
    const body = await c.req.json().catch(() => ({}));
    const name = String(body?.name ?? "").trim().slice(0, 80);
    if (!name) return c.json({ error: "name is required" }, 400);
    const { workspace, ownerKey } = await (await rt.store(c)).createWorkspace(name);
    return c.json({ workspace, owner_key: ownerKey }, 201);
  });

  // ---- Accounts ----------------------------------------------------------
  // The sign-in page (public/signin/) signs in with Firebase, then trades the
  // Firebase token for a one-time code bound to the app's PKCE challenge. The
  // app trades that code, with its verifier, for a session of its own. So the
  // code in the agentboard:// link is useless to anything but the app that
  // started the sign-in, and no Firebase token ever reaches the app.

  /** The sign-in page's Firebase settings. All public; 404 when accounts are off. */
  app.get("/auth/config", (c) => {
    const fb = rt.firebase?.(c);
    if (!fb) return c.json({ error: "Accounts are not set up on this server" }, 404);
    return c.json({ apiKey: fb.apiKey, authDomain: fb.authDomain, projectId: fb.projectId, providers: fb.providers, emulatorUrl: fb.emulatorUrl ?? null });
  });

  const PKCE = /^[A-Za-z0-9_-]{43,128}$/;

  app.post("/auth/codes", limit(20), async (c) => {
    const fb = rt.firebase?.(c);
    if (!fb) return c.json({ error: "Accounts are not set up on this server" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const challenge = String(body?.challenge ?? "");
    if (!PKCE.test(challenge)) return c.json({ error: "Start signing in from the app" }, 400);
    const identity = await verifyIdToken(String(body?.id_token ?? ""), fb);
    if (!identity) return c.json({ error: "Sign-in didn't go through, or the email isn't verified yet" }, 401);
    const store = await rt.store(c);
    const { user } = await store.userForIdentity(identity);
    return c.json({ code: await store.createSignInCode(user.id, challenge) }, 201);
  });

  app.post("/auth/token", limit(20), async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const verifier = String(body?.verifier ?? "");
    const device = String(body?.device ?? "").trim().slice(0, 80) || "Agentboard app";
    const store = await rt.store(c);
    const code = await store.takeSignInCode(String(body?.code ?? ""));
    // One answer for every failure, so a guesser learns nothing.
    if (!code || !PKCE.test(verifier) || (await challengeFor(verifier)) !== code.challenge) {
      return c.json({ error: "This sign-in link has expired or was already used. Sign in again." }, 400);
    }
    const { token, user, workspace } = await store.createSession(code.user_id, device);
    return c.json({ session_token: token, user: { email: user.email, name: user.name }, workspace }, 201);
  });

  const api = new Hono<{ Variables: Vars }>();
  api.use("*", limit(300), async (c, next) => {
    const store = await rt.store(c);
    const key = bearer(c);
    // Signed-in apps send a session; people running their own board, its owner key.
    if (key?.startsWith("session_")) {
      const found = await store.workspaceBySession(key);
      if (!found) return c.json({ error: "You've been signed out. Sign in again." }, 401);
      c.set("workspace", found.workspace);
      c.set("session", found.session);
      c.set("user", found.user);
    } else {
      const workspace = key ? await store.workspaceByOwnerKey(key) : undefined;
      if (!workspace) return c.json({ error: "Invalid owner key" }, 401);
      c.set("workspace", workspace);
    }
    c.set("store", store);
    await next();
  });
  const ws = (c: Context<{ Variables: Vars }>) => c.get("workspace").id;
  const st = (c: Context<{ Variables: Vars }>) => c.get("store");
  const json = async (c: Context) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
  const name = (v: unknown) => (v ? String(v).trim().toLowerCase() : undefined);
  /** Store methods throw plain Errors with a reason the user can read; 404 when nothing matched. */
  const fail = (c: Context, e: unknown) => {
    const message = (e as Error).message;
    return c.json({ error: message }, /not found/.test(message) ? 404 : 400);
  };

  /** Who is signed in: the account for a session, or just the board for an owner key. */
  api.get("/me", (c) => {
    const user = c.get("user");
    return c.json({ workspace: c.get("workspace"), user: user ? { email: user.email, name: user.name } : null });
  });

  /** Ends this device's session. Other devices, agents and the board are untouched. */
  api.post("/sign-out", async (c) => {
    const session = c.get("session");
    if (session) await st(c).endSession(session.id);
    return c.body(null, 204);
  });

  /** One row read: the app polls this and downloads the board only when it changes. */
  api.get("/version", async (c) => c.json({ version: await st(c).version(ws(c)) }));

  api.get("/board", async (c) => {
    const s = st(c);
    const id = ws(c);
    const [agents, tasks, memories, events, version] = await Promise.all([
      s.agentPresence(id),
      s.listTasks(id, { limit: 100 }),
      s.recall(id, c.req.query("q") ?? "", 50),
      s.recentEvents(id, 50),
      s.version(id),
    ]);
    return c.json({ workspace: c.get("workspace"), agents, tasks, memories, events, version });
  });

  const connectorLinks = (c: Context, agent: { id: string; name: string }, token: string) => {
    const base = baseUrl(c);
    return { agent, token, mcp_url: `${base}/mcp`, mcp_url_with_token: `${base}/mcp/${token}` };
  };

  api.post("/agents", async (c) => {
    const n = text((await json(c)).name, 31).toLowerCase();
    // "owner" is the user and "board" is the board's own notices; an agent can't pose as either.
    if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(n) || n === "owner" || n === "board") {
      return c.json({ error: "name must be letters, digits, - or _ (max 31), and not 'owner' or 'board'" }, 400);
    }
    try {
      const { agent, token } = await st(c).createAgent(ws(c), n);
      return c.json(connectorLinks(c, { id: agent.id, name: n }, token), 201);
    } catch {
      return c.json({ error: `an agent named "${n}" already exists` }, 409);
    }
  });

  // For a lost link: the agent keeps its name and history, and the old link stops working.
  api.post("/agents/:id/token", async (c) => {
    const rotated = await st(c).rotateAgentToken(ws(c), c.req.param("id"));
    if (!rotated) return c.json({ error: "agent not found" }, 404);
    return c.json(connectorLinks(c, { id: rotated.agent.id, name: rotated.agent.name }, rotated.token));
  });

  api.delete("/agents/:id", async (c) => c.body(null, (await st(c).revokeAgent(ws(c), c.req.param("id"))) ? 204 : 404));

  api.post("/tasks", async (c) => {
    const b = await json(c);
    const title = text(b.title, 200);
    if (!title) return c.json({ error: "title is required" }, 400);
    try {
      return c.json(
        await st(c).postTask(ws(c), "owner", {
          title,
          details: b.details ? text(b.details, 8000) : undefined,
          assigned_to: b.assigned_to ? String(b.assigned_to) : undefined,
          depends_on: b.depends_on ? String(b.depends_on) : undefined,
        }),
        201,
      );
    } catch (e) {
      return fail(c, e);
    }
  });

  api.post("/memories", async (c) => {
    const content = text((await json(c)).content, 4000);
    if (!content) return c.json({ error: "content is required" }, 400);
    return c.json(await st(c).remember(ws(c), "owner", content, []), 201);
  });

  api.delete("/memories/:id", async (c) => c.body(null, (await st(c).forget(ws(c), c.req.param("id"))) ? 204 : 404));

  // ---- Conversations -----------------------------------------------------
  // The app's chat. Each message the user sends is a task; the agent's result
  // is the reply. Agents find the work the same way they always do.

  api.get("/agents", async (c) => c.json(await st(c).agentPresence(ws(c))));
  api.get("/threads", async (c) => c.json(await st(c).listThreads(ws(c))));

  api.post("/threads", async (c) => {
    const b = await json(c);
    const body = text(b.body, 8000);
    if (!body) return c.json({ error: "body is required" }, 400);
    try {
      return c.json(await st(c).startThread(ws(c), body, name(b.to)), 201);
    } catch (e) {
      return fail(c, e);
    }
  });

  api.get("/threads/:id", async (c) => {
    const thread = await st(c).getThread(ws(c), c.req.param("id"));
    return thread ? c.json(thread) : c.json({ error: "thread not found" }, 404);
  });

  api.post("/threads/:id/messages", async (c) => {
    const b = await json(c);
    const body = text(b.body, 8000);
    if (!body) return c.json({ error: "body is required" }, 400);
    try {
      return c.json(await st(c).addToThread(ws(c), c.req.param("id"), body, name(b.to), b.depends_on ? String(b.depends_on) : undefined), 201);
    } catch (e) {
      return fail(c, e);
    }
  });

  api.post("/threads/:id/read", async (c) => c.body(null, (await st(c).markRead(ws(c), c.req.param("id"))) ? 204 : 404));

  api.post("/tasks/:id/reply", async (c) => {
    const body = text((await json(c)).body, 8000);
    if (!body) return c.json({ error: "body is required" }, 400);
    try {
      return c.json(await st(c).replyToTask(ws(c), c.req.param("id"), body));
    } catch (e) {
      return fail(c, e);
    }
  });

  api.post("/tasks/:id/reassign", async (c) => {
    try {
      return c.json(await st(c).reassignTask(ws(c), c.req.param("id"), name((await json(c)).to) ?? null));
    } catch (e) {
      return fail(c, e);
    }
  });

  api.post("/tasks/:id/cancel", async (c) => {
    try {
      return c.json(await st(c).cancelTask(ws(c), c.req.param("id")));
    } catch (e) {
      return fail(c, e);
    }
  });

  app.route("/api", api);
  return app;
}
