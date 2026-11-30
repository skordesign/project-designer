"use server";

import { z } from "zod";

import { fail, type ActionResult } from "@/app/actions/types";
import { requirePrincipal } from "@/server/auth/current";
import { getDb } from "@/server/db/client";
import { OAuthFailure, approveAuthorization, denyAuthorization } from "@/server/services/oauth";

const Input = z.object({
  /** The /oauth/authorize query string, re-validated here. */
  query: z.string().max(8192),
  /** A project slug, or null for every project. */
  projectSlug: z.string().nullable(),
  approve: z.boolean(),
});

/** Approves or declines an OAuth authorization request; returns the client's callback URL. */
export async function decideAuthorizationAction(
  input: unknown,
): Promise<ActionResult<{ redirectUrl: string }>> {
  const parsed = Input.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: { code: "VALIDATION", message: "Invalid request" } };
  }
  const { query, projectSlug, approve } = parsed.data;
  try {
    const principal = await requirePrincipal();
    const params = new URLSearchParams(query);
    const redirectUrl = approve
      ? await approveAuthorization(getDb(), params, principal, projectSlug)
      : await denyAuthorization(getDb(), params);
    return { ok: true, redirectUrl };
  } catch (error) {
    if (error instanceof OAuthFailure) {
      return { ok: false, error: { code: "VALIDATION", message: error.description } };
    }
    return fail(error);
  }
}
