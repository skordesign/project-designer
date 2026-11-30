import { connection } from "next/server";

import { oauthJson, oauthPreflight } from "@/server/http";
import { authorizationServerMetadata } from "@/server/services/oauth";

/** Authorization server metadata (RFC 8414). */
export async function GET() {
  await connection();
  return oauthJson(authorizationServerMetadata());
}

export const OPTIONS = oauthPreflight;
