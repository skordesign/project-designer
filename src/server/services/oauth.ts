/**
 * A minimal OAuth 2.1 authorization server for the MCP endpoint, as the MCP authorization spec
 * expects: protected resource metadata (RFC 9728), authorization server metadata (RFC 8414),
 * dynamic client registration (RFC 7591) for public clients, and the authorization code grant
 * with PKCE S256 plus rotating refresh tokens. Access tokens are api_tokens rows, so they verify,
 * scope and revoke like `pd_` tokens.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { and, eq, gt, isNull, lt, notExists, sql } from "drizzle-orm";
import { z } from "zod";

import type { Db } from "@/server/db/client";
import { apiTokens, oauthClients, oauthCodes, oauthGrants } from "@/server/db/schema";
import { env } from "@/server/env";
import { getProject } from "@/server/services/projects";
import { hashToken, type Principal } from "@/server/services/tokens";

export const ACCESS_TOKEN_TTL_S = 60 * 60;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
/** Registrations that never led to a grant are deleted after this long. */
const UNUSED_CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** An OAuth error response (`{ error, error_description }`). */
export class OAuthFailure extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
    this.name = "OAuthFailure";
  }
}

const random = (bytes = 32) => randomBytes(bytes).toString("base64url");

// ---------------------------------------------------------------------------------------------
// Metadata

/** The issuer: APP_URL without a trailing slash. Endpoints hang off it. */
export const issuer = () => env().APP_URL.replace(/\/+$/, "");
/** The protected resource the tokens are for. */
export const mcpResourceUrl = () => `${issuer()}/api/mcp`;
export const resourceMetadataUrl = () => `${issuer()}/.well-known/oauth-protected-resource`;

export function protectedResourceMetadata() {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [issuer()],
    bearer_methods_supported: ["header"],
    resource_name: "Project Designer",
  };
}

export function authorizationServerMetadata() {
  const base = issuer();
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [],
  };
}

/** A `resource` parameter is fine when absent or naming this server's MCP endpoint (or origin). */
function allowedResource(resource: string | null | undefined): boolean {
  if (!resource) return true;
  const normalized = resource.replace(/\/+$/, "");
  return normalized === mcpResourceUrl() || normalized === issuer();
}

// ---------------------------------------------------------------------------------------------
// Dynamic client registration (RFC 7591)

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:"]);

/**
 * https anywhere, http only on loopback (RFC 8252 §7.3), or a private-use scheme of a native
 * app (`cursor://…`, `com.example.app:/…`, RFC 8252 §7.1). Never a fragment.
 */
export function isAllowedRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || value.includes("#")) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return !FORBIDDEN_SCHEMES.has(url.protocol);
}

const RegistrationSchema = z.object({
  redirect_uris: z.array(z.string()).min(1).max(10),
  client_name: z.string().max(200).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
});

export interface RegisteredClient {
  client_id: string;
  client_id_issued_at: number;
  client_name?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
}

/** Registers a public client. Every client is public: a requested secret method gets "none". */
export async function registerClient(db: Db, body: unknown): Promise<RegisteredClient> {
  const parsed = RegistrationSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new OAuthFailure(
      issue.path[0] === "redirect_uris" ? "invalid_redirect_uri" : "invalid_client_metadata",
      `${issue.path.join(".") || "body"}: ${issue.message}`,
    );
  }
  const input = parsed.data;
  const badUri = input.redirect_uris.find((uri) => !isAllowedRedirectUri(uri));
  if (badUri !== undefined) {
    throw new OAuthFailure(
      "invalid_redirect_uri",
      `Redirect URI not allowed: ${badUri}. Use https, http on localhost/127.0.0.1, or an app scheme.`,
    );
  }
  const grantTypes = input.grant_types ?? ["authorization_code", "refresh_token"];
  if (grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    throw new OAuthFailure(
      "invalid_client_metadata",
      "Only the authorization_code and refresh_token grant types are supported",
    );
  }
  const responseTypes = input.response_types ?? ["code"];
  if (responseTypes.some((r) => r !== "code")) {
    throw new OAuthFailure("invalid_client_metadata", 'Only the "code" response type is supported');
  }

  await pruneStale(db);
  const id = `pdc_${random(18)}`;
  const [row] = await db
    .insert(oauthClients)
    .values({
      id,
      name: input.client_name?.trim() ?? "",
      redirectUris: input.redirect_uris,
      metadata: body as Record<string, unknown>,
    })
    .returning({ createdAt: oauthClients.createdAt });
  return {
    client_id: id,
    client_id_issued_at: Math.floor(row!.createdAt.getTime() / 1000),
    ...(input.client_name ? { client_name: input.client_name } : {}),
    redirect_uris: input.redirect_uris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: "none",
  };
}

/** Deletes expired codes and registrations that never led to a grant. Open registration stays bounded. */
async function pruneStale(db: Db) {
  const now = new Date();
  await db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, now));
  await db.delete(oauthClients).where(
    and(
      lt(oauthClients.createdAt, new Date(now.getTime() - UNUSED_CLIENT_TTL_MS)),
      notExists(
        db
          .select({ one: sql`1` })
          .from(oauthGrants)
          .where(eq(oauthGrants.clientId, oauthClients.id)),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Authorization endpoint

export interface AuthorizeRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
}

export type AuthorizeCheck =
  | { ok: true; request: AuthorizeRequest }
  /** The client or redirect URI can't be trusted: show the error, never redirect. */
  | { ok: false; message: string };

/** Validates the query of /oauth/authorize. */
export async function checkAuthorizeRequest(
  db: Db,
  params: URLSearchParams,
): Promise<AuthorizeCheck> {
  const clientId = params.get("client_id") ?? "";
  const [client] = clientId
    ? await db.select().from(oauthClients).where(eq(oauthClients.id, clientId)).limit(1)
    : [];
  if (!client) return { ok: false, message: "Unknown client. Reconnect from your agent." };

  const redirectUri = params.get("redirect_uri") ?? client.redirectUris[0] ?? "";
  if (!client.redirectUris.includes(redirectUri)) {
    return { ok: false, message: "This redirect URI isn't registered for the client." };
  }
  if (params.get("response_type") !== "code") {
    return { ok: false, message: 'Unsupported response_type; only "code" is supported.' };
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  if (
    !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) ||
    params.get("code_challenge_method") !== "S256"
  ) {
    return { ok: false, message: "PKCE with code_challenge_method=S256 is required." };
  }
  const resource = params.get("resource") ?? "";
  if (!allowedResource(resource)) {
    return { ok: false, message: `This server can't issue tokens for ${resource}.` };
  }
  return {
    ok: true,
    request: {
      clientId,
      clientName: client.name || new URL(redirectUri).host || clientId,
      redirectUri,
      state: params.get("state"),
      codeChallenge,
      resource,
    },
  };
}

function callbackUrl(request: AuthorizeRequest, values: Record<string, string>): string {
  const url = new URL(request.redirectUri);
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  if (request.state !== null) url.searchParams.set("state", request.state);
  url.searchParams.set("iss", issuer());
  return url.toString();
}

/**
 * The user approved: issues a single-use code, scoped to `projectSlug` (one of the principal's
 * projects) or to all their projects, and returns the client's callback URL carrying it.
 */
export async function approveAuthorization(
  db: Db,
  params: URLSearchParams,
  principal: Principal,
  projectSlug: string | null,
): Promise<string> {
  const check = await checkAuthorizeRequest(db, params);
  if (!check.ok) throw new OAuthFailure("invalid_request", check.message);
  const project = projectSlug ? await getProject(db, projectSlug, principal) : null;
  const code = random();
  await db.insert(oauthCodes).values({
    codeHash: hashToken(code),
    clientId: check.request.clientId,
    userId: principal.userId,
    projectId: project?.id ?? null,
    redirectUri: check.request.redirectUri,
    codeChallenge: check.request.codeChallenge,
    resource: check.request.resource,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  return callbackUrl(check.request, { code });
}

/** The user declined: the client's callback URL with error=access_denied. */
export async function denyAuthorization(db: Db, params: URLSearchParams): Promise<string> {
  const check = await checkAuthorizeRequest(db, params);
  if (!check.ok) throw new OAuthFailure("invalid_request", check.message);
  return callbackUrl(check.request, {
    error: "access_denied",
    error_description: "The user declined access",
  });
}

// ---------------------------------------------------------------------------------------------
// Token endpoint

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function issueAccessToken(
  tx: Tx,
  grant: { id: string; userId: string; projectId: string | null; clientName: string },
): Promise<string> {
  const token = `pd_oat_${random()}`;
  await tx.insert(apiTokens).values({
    name: grant.clientName || "OAuth client",
    tokenHash: hashToken(token),
    tokenPrefix: token.slice(0, 13),
    userId: grant.userId,
    projectId: grant.projectId,
    grantId: grant.id,
    expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_S * 1000),
  });
  return token;
}

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Handles a token request (form fields of POST /oauth/token). */
export async function exchangeToken(db: Db, form: URLSearchParams): Promise<TokenResponse> {
  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") return redeemCode(db, form);
  if (grantType === "refresh_token") return refreshGrant(db, form);
  throw new OAuthFailure("unsupported_grant_type", "Use authorization_code or refresh_token");
}

async function clientName(db: Db | Tx, clientId: string): Promise<string> {
  const [client] = await db
    .select({ name: oauthClients.name })
    .from(oauthClients)
    .where(eq(oauthClients.id, clientId))
    .limit(1);
  if (!client) throw new OAuthFailure("invalid_client", "Unknown client", 401);
  return client.name;
}

async function redeemCode(db: Db, form: URLSearchParams): Promise<TokenResponse> {
  const code = form.get("code") ?? "";
  const clientId = form.get("client_id") ?? "";
  const verifier = form.get("code_verifier") ?? "";
  if (!code || !clientId || !verifier) {
    throw new OAuthFailure("invalid_request", "code, client_id and code_verifier are required");
  }
  const name = await clientName(db, clientId);
  // Deleting while reading makes the code single-use, even under concurrent requests. It runs
  // outside the transaction so a failed check below still uses the code up.
  const [row] = await db
    .delete(oauthCodes)
    .where(eq(oauthCodes.codeHash, hashToken(code)))
    .returning();
  const invalid = (why: string) => new OAuthFailure("invalid_grant", why);
  if (!row || row.expiresAt.getTime() < Date.now()) throw invalid("Invalid or expired code");
  if (row.clientId !== clientId) throw invalid("The code was issued to another client");
  if (row.redirectUri !== (form.get("redirect_uri") ?? row.redirectUri)) {
    throw invalid("redirect_uri doesn't match the authorization request");
  }
  if (!sameString(s256(verifier), row.codeChallenge)) throw invalid("PKCE verification failed");
  const resource = form.get("resource");
  if (!allowedResource(resource) || (resource && row.resource && resource !== row.resource)) {
    throw new OAuthFailure("invalid_target", "resource doesn't match the authorization request");
  }

  return db.transaction(async (tx) => {
    const refreshToken = `pd_ort_${random()}`;
    const [grant] = await tx
      .insert(oauthGrants)
      .values({
        clientId,
        userId: row.userId,
        projectId: row.projectId,
        refreshTokenHash: hashToken(refreshToken),
        refreshExpiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
        lastUsedAt: new Date(),
      })
      .returning({ id: oauthGrants.id });
    const accessToken = await issueAccessToken(tx, {
      id: grant!.id,
      userId: row.userId,
      projectId: row.projectId,
      clientName: name,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
    };
  });
}

/** Rotates the refresh token and replaces the grant's access tokens with a fresh one. */
async function refreshGrant(db: Db, form: URLSearchParams): Promise<TokenResponse> {
  const presented = form.get("refresh_token") ?? "";
  const clientId = form.get("client_id") ?? "";
  if (!presented || !clientId) {
    throw new OAuthFailure("invalid_request", "refresh_token and client_id are required");
  }
  if (!allowedResource(form.get("resource"))) {
    throw new OAuthFailure("invalid_target", "Unknown resource");
  }
  const name = await clientName(db, clientId);
  return db.transaction(async (tx) => {
    const refreshToken = `pd_ort_${random()}`;
    const now = new Date();
    // The conditional update both checks and rotates, so a refresh token works exactly once.
    const [grant] = await tx
      .update(oauthGrants)
      .set({
        refreshTokenHash: hashToken(refreshToken),
        refreshExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
        lastUsedAt: now,
      })
      .where(
        and(
          eq(oauthGrants.refreshTokenHash, hashToken(presented)),
          eq(oauthGrants.clientId, clientId),
          isNull(oauthGrants.revokedAt),
          gt(oauthGrants.refreshExpiresAt, now),
        ),
      )
      .returning({
        id: oauthGrants.id,
        userId: oauthGrants.userId,
        projectId: oauthGrants.projectId,
      });
    if (!grant)
      throw new OAuthFailure("invalid_grant", "Invalid, expired or revoked refresh token");
    await tx.delete(apiTokens).where(eq(apiTokens.grantId, grant.id));
    const accessToken = await issueAccessToken(tx, { ...grant, clientName: name });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
    };
  });
}
