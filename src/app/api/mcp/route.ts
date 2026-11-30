import { createMcpHandler } from "@modelcontextprotocol/server";

import { getDb } from "@/server/db/client";
import { createDesignMcpServer } from "@/server/mcp/server";
import { resourceMetadataUrl } from "@/server/services/oauth";
import { verifyToken, type Principal } from "@/server/services/tokens";

// One handler per process. The factory builds a fresh McpServer per request
// (stateless), bound to the principal resolved from the bearer token.
const handler = createMcpHandler(
  (ctx) => {
    const principal = ctx.authInfo?.extra?.principal as Principal | undefined;
    if (!principal) throw new Error("unauthenticated MCP request reached the factory");
    return createDesignMcpServer({ db: getDb(), principal });
  },
  { onerror: (error) => console.error("[mcp]", error) },
);

/** 401 whose challenge points OAuth clients at the protected resource metadata (RFC 9728). */
function unauthorized(message: string, tokenSent: boolean): Response {
  const challenge = [
    `resource_metadata="${resourceMetadataUrl()}"`,
    ...(tokenSent ? [`error="invalid_token"`] : []),
  ].join(", ");
  return Response.json(
    { error: tokenSent ? "invalid_token" : "unauthorized", error_description: message },
    { status: 401, headers: { "WWW-Authenticate": `Bearer ${challenge}` } },
  );
}

async function serve(request: Request): Promise<Response> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match)
    return unauthorized(
      "Missing bearer token. Sign in with OAuth, or create one under Settings → MCP tokens.",
      false,
    );
  const principal = await verifyToken(getDb(), match[1]);
  if (!principal) return unauthorized("Unknown, expired or revoked token.", true);
  return handler.fetch(request, {
    authInfo: {
      token: match[1],
      clientId: principal.tokenId ?? principal.userId,
      scopes: [],
      extra: { principal },
    },
  });
}

export const GET = serve;
export const POST = serve;
export const DELETE = serve;
