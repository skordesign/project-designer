import { getDb } from "@/server/db/client";
import { oauthJson, oauthPreflight } from "@/server/http";
import { OAuthFailure, exchangeToken } from "@/server/services/oauth";

const MAX_FORM_BYTES = 16 * 1024;

/** Token endpoint: authorization_code (with PKCE) and refresh_token grants, form-encoded. */
export async function POST(request: Request) {
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) {
    return oauthJson({ error: "invalid_request", error_description: "Request too large" }, 413);
  }
  try {
    return oauthJson(await exchangeToken(getDb(), new URLSearchParams(text)));
  } catch (error) {
    if (error instanceof OAuthFailure) {
      return oauthJson({ error: error.error, error_description: error.description }, error.status);
    }
    throw error;
  }
}

export const OPTIONS = oauthPreflight;
