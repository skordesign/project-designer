import {
  Client,
  StreamableHTTPClientTransport,
  auth,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET as asMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as prMetadata } from "@/app/.well-known/oauth-protected-resource/[[...path]]/route";
import { DELETE, GET, POST } from "@/app/api/mcp/route";
import { POST as register } from "@/app/oauth/register/route";
import { POST as token } from "@/app/oauth/token/route";
import { TEAM_TASKS_EXAMPLE } from "@/lib/design/examples/team-tasks";
import { getDb } from "@/server/db/client";
import { approveAuthorization, denyAuthorization } from "@/server/services/oauth";
import { createProject } from "@/server/services/projects";
import { listTokens, revokeToken, type Principal } from "@/server/services/tokens";
import { resetDb, testUser } from "./helpers/db";

// connection() only works inside a Next request; handlers are called directly here.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));

const BASE = "http://localhost:3000";
const MCP_URL = new URL(`${BASE}/api/mcp`);
const REDIRECT = "http://127.0.0.1:33418/callback";

/** Routes the SDK client's HTTP calls straight into the Next route handlers. */
const routeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/.well-known/oauth-protected-resource")) return prMetadata();
  if (pathname === "/.well-known/oauth-authorization-server") return asMetadata();
  if (pathname === "/oauth/register" && request.method === "POST") return register(request);
  if (pathname === "/oauth/token" && request.method === "POST") return token(request);
  if (pathname === "/api/mcp") {
    const handler = { GET, POST, DELETE }[request.method as "GET" | "POST" | "DELETE"];
    if (handler) return handler(request);
  }
  return new Response(null, { status: 404 });
};

/** An in-memory OAuth client, like the one an agent keeps in its config. */
class MemoryProvider implements OAuthClientProvider {
  client?: StoredOAuthClientInformation;
  saved?: StoredOAuthTokens;
  verifier = "";
  authorizationUrl?: URL;
  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Test Agent",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return this.client;
  }
  saveClientInformation(info: StoredOAuthClientInformation) {
    this.client = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: StoredOAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

const principalOf = (userId: string): Principal => ({ userId, tokenId: null, projectId: null });

const form = (values: Record<string, string>) =>
  new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
  });

const mcpStatus = async (accessToken: string) =>
  (
    await POST(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    )
  ).status;

/** Runs discovery, registration and authorization; returns the provider and callback URL. */
async function authorize(userId: string, projectSlug: string | null) {
  const provider = new MemoryProvider();
  expect(await auth(provider, { serverUrl: MCP_URL, fetchFn: routeFetch })).toBe("REDIRECT");
  const params = provider.authorizationUrl!.searchParams;
  const callback = new URL(
    await approveAuthorization(getDb(), params, principalOf(userId), projectSlug),
  );
  return { provider, params, callback };
}

describe("MCP OAuth", () => {
  beforeEach(resetDb);

  it("serves discovery metadata and points 401s at it", async () => {
    const pr = await (await prMetadata()).json();
    expect(pr).toMatchObject({ resource: `${BASE}/api/mcp`, authorization_servers: [BASE] });
    const as = await (await asMetadata()).json();
    expect(as).toMatchObject({
      issuer: BASE,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
    });
    const res = await POST(new Request(MCP_URL, { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource"`,
    );
  });

  it("validates client registrations", async () => {
    const post = (body: unknown) =>
      register(
        new Request(`${BASE}/oauth/register`, { method: "POST", body: JSON.stringify(body) }),
      );
    for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "https://a.example/#x"]) {
      const res = await post({ redirect_uris: [uri] });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid_redirect_uri");
    }
    const badGrant = await post({ redirect_uris: [REDIRECT], grant_types: ["password"] });
    expect((await badGrant.json()).error).toBe("invalid_client_metadata");

    const ok = await post({
      redirect_uris: ["cursor://anysphere.cursor/oauth/callback", REDIRECT],
      client_name: "Cursor",
      token_endpoint_auth_method: "client_secret_post",
    });
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body.client_id).toMatch(/^pdc_/);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.client_secret).toBeUndefined();
  });

  it("runs the full flow with the SDK client, scoped to the approved project", async () => {
    const alice = await testUser();
    await createProject(getDb(), { ...TEAM_TASKS_EXAMPLE, ownerId: alice.id });
    await createProject(getDb(), { name: "Other", slug: "other", ownerId: alice.id });

    const { provider, callback } = await authorize(alice.id, TEAM_TASKS_EXAMPLE.slug);
    expect(callback.searchParams.get("iss")).toBe(BASE);
    expect(callback.searchParams.get("state")).toBe(
      provider.authorizationUrl!.searchParams.get("state"),
    );

    const result = await auth(provider, {
      serverUrl: MCP_URL,
      fetchFn: routeFetch,
      authorizationCode: callback.searchParams.get("code")!,
      iss: callback.searchParams.get("iss")!,
    });
    expect(result).toBe("AUTHORIZED");
    expect(provider.saved?.access_token).toMatch(/^pd_oat_/);
    expect(provider.saved?.expires_in).toBe(3600);

    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(MCP_URL, { fetch: routeFetch, authProvider: provider }),
    );
    const listed = await client.callTool({ name: "list_projects", arguments: {} });
    const projects = JSON.parse((listed.content as { text: string }[])[0].text);
    expect(projects.map((p: { slug: string }) => p.slug)).toEqual([TEAM_TASKS_EXAMPLE.slug]);
    await client.close();

    // Settings lists the grant once, under the client's name.
    const tokens = await listTokens(getDb(), alice.id);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ name: "Test Agent", oauth: true, revokedAt: null });
    expect(tokens[0].lastUsedAt).not.toBeNull();
  });

  it("refuses reused codes and wrong verifiers, and rotates refresh tokens", async () => {
    const alice = await testUser();
    const { provider, callback, params } = await authorize(alice.id, null);
    const code = callback.searchParams.get("code")!;
    const clientId = params.get("client_id")!;
    const exchange = (verifier: string) =>
      token(
        form({
          grant_type: "authorization_code",
          code,
          client_id: clientId,
          code_verifier: verifier,
          redirect_uri: REDIRECT,
        }),
      );

    const wrong = await exchange("x".repeat(43));
    expect((await wrong.json()).error).toBe("invalid_grant");
    // The failed attempt used the code up, as a single-use code should.
    const again = await exchange(provider.verifier);
    expect((await again.json()).error).toBe("invalid_grant");

    const second = await authorize(alice.id, null);
    const issued = await (
      await token(
        form({
          grant_type: "authorization_code",
          code: second.callback.searchParams.get("code")!,
          client_id: second.params.get("client_id")!,
          code_verifier: second.provider.verifier,
          redirect_uri: REDIRECT,
        }),
      )
    ).json();
    expect(await mcpStatus(issued.access_token)).toBe(200);

    const refresh = (refreshToken: string) =>
      token(
        form({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: second.params.get("client_id")!,
        }),
      );
    const rotated = await (await refresh(issued.refresh_token)).json();
    expect(rotated.refresh_token).not.toBe(issued.refresh_token);
    expect(await mcpStatus(issued.access_token)).toBe(401);
    expect(await mcpStatus(rotated.access_token)).toBe(200);
    expect((await (await refresh(issued.refresh_token)).json()).error).toBe("invalid_grant");

    // Revoking the grant from Settings kills the access and refresh tokens.
    const grant = (await listTokens(getDb(), alice.id)).find((t) => t.oauth)!;
    await revokeToken(getDb(), grant.id, alice.id);
    expect(await mcpStatus(rotated.access_token)).toBe(401);
    expect((await (await refresh(rotated.refresh_token)).json()).error).toBe("invalid_grant");
  });

  it("sends access_denied back when the user declines", async () => {
    const provider = new MemoryProvider();
    await auth(provider, { serverUrl: MCP_URL, fetchFn: routeFetch });
    const url = new URL(await denyAuthorization(getDb(), provider.authorizationUrl!.searchParams));
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(url.searchParams.get("error")).toBe("access_denied");
  });
});
