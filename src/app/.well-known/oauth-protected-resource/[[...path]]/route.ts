import { connection } from "next/server";

import { oauthJson, oauthPreflight } from "@/server/http";
import { protectedResourceMetadata } from "@/server/services/oauth";

/**
 * Protected resource metadata (RFC 9728) for /api/mcp. Served at the root and at the
 * path-suffixed form clients try first (/.well-known/oauth-protected-resource/api/mcp).
 */
export async function GET() {
  await connection();
  return oauthJson(protectedResourceMetadata());
}

export const OPTIONS = oauthPreflight;
