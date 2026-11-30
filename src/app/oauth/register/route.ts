import { getDb } from "@/server/db/client";
import { AppError } from "@/server/errors";
import { oauthJson, oauthPreflight, readJson } from "@/server/http";
import { OAuthFailure, registerClient } from "@/server/services/oauth";

/** Dynamic client registration (RFC 7591). Open, as MCP clients register before anyone signs in. */
export async function POST(request: Request) {
  try {
    const body = await readJson(request, 16 * 1024);
    return oauthJson(await registerClient(getDb(), body), 201);
  } catch (error) {
    if (error instanceof OAuthFailure) {
      return oauthJson({ error: error.error, error_description: error.description }, error.status);
    }
    if (error instanceof AppError) {
      return oauthJson({ error: "invalid_client_metadata", error_description: error.message }, 400);
    }
    throw error;
  }
}

export const OPTIONS = oauthPreflight;
