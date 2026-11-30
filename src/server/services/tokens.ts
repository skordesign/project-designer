import { createHash, randomBytes } from "node:crypto";

import { and, eq, gt, isNotNull, isNull, lt, max, or } from "drizzle-orm";

import type { Db } from "@/server/db/client";
import { apiTokens, oauthClients, oauthGrants } from "@/server/db/schema";

const TOKEN_PREFIX = "pd_";
// last_used_at is informational; don't write it on every MCP request.
const TOUCH_INTERVAL_MS = 60_000;

/** Who a request acts as: a signed-in user, or an MCP token acting for its user. */
export interface Principal {
  userId: string;
  /** null for browser sessions. */
  tokenId: string | null;
  /** null = may see every project of the user. */
  projectId: string | null;
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Creates a token and returns the plaintext once; only its hash is stored. */
export async function createToken(
  db: Db,
  input: { name: string; userId: string; projectId?: string | null },
): Promise<{ token: string; id: string }> {
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const [row] = await db
    .insert(apiTokens)
    .values({
      name: input.name,
      tokenHash: hashToken(token),
      tokenPrefix: token.slice(0, TOKEN_PREFIX.length + 6),
      userId: input.userId,
      projectId: input.projectId ?? null,
    })
    .returning({ id: apiTokens.id });
  return { token, id: row.id };
}

export async function verifyToken(db: Db, token: string): Promise<Principal | null> {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const [row] = await db
    .select({ id: apiTokens.id, userId: apiTokens.userId, projectId: apiTokens.projectId })
    .from(apiTokens)
    .where(
      and(
        eq(apiTokens.tokenHash, hashToken(token)),
        isNull(apiTokens.revokedAt),
        // Tokens from before sign-in existed act for nobody until the first user claims them.
        isNotNull(apiTokens.userId),
        // OAuth access tokens expire; `pd_` tokens don't.
        or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, new Date())),
      ),
    )
    .limit(1);
  if (!row?.userId) return null;
  await db
    .update(apiTokens)
    .set({ lastUsedAt: new Date() })
    .where(
      and(
        eq(apiTokens.id, row.id),
        or(
          isNull(apiTokens.lastUsedAt),
          lt(apiTokens.lastUsedAt, new Date(Date.now() - TOUCH_INTERVAL_MS)),
        ),
      ),
    );
  return { userId: row.userId, tokenId: row.id, projectId: row.projectId };
}

export interface TokenListing {
  id: string;
  name: string;
  tokenPrefix: string;
  projectId: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  /** true for an OAuth grant (one row however many access tokens it has issued). */
  oauth: boolean;
}

/** The user's `pd_` tokens and OAuth grants, newest first. */
export async function listTokens(db: Db, userId: string): Promise<TokenListing[]> {
  const [tokens, grants, grantUse] = await Promise.all([
    db
      .select({
        id: apiTokens.id,
        name: apiTokens.name,
        tokenPrefix: apiTokens.tokenPrefix,
        projectId: apiTokens.projectId,
        createdAt: apiTokens.createdAt,
        lastUsedAt: apiTokens.lastUsedAt,
        revokedAt: apiTokens.revokedAt,
      })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, userId), isNull(apiTokens.grantId))),
    db
      .select({
        id: oauthGrants.id,
        name: oauthClients.name,
        projectId: oauthGrants.projectId,
        createdAt: oauthGrants.createdAt,
        lastUsedAt: oauthGrants.lastUsedAt,
        revokedAt: oauthGrants.revokedAt,
      })
      .from(oauthGrants)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
      .where(eq(oauthGrants.userId, userId)),
    db
      .select({ grantId: apiTokens.grantId, lastUsedAt: max(apiTokens.lastUsedAt) })
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, userId), isNotNull(apiTokens.grantId)))
      .groupBy(apiTokens.grantId),
  ]);
  const used = new Map(grantUse.map((g) => [g.grantId, g.lastUsedAt]));
  const latest = (a: Date | null, b: Date | null | undefined) =>
    a && b ? (a > b ? a : b) : (a ?? b ?? null);
  return [
    ...tokens.map((t) => ({ ...t, oauth: false })),
    ...grants.map((g) => ({
      ...g,
      name: g.name || "OAuth client",
      tokenPrefix: "",
      lastUsedAt: latest(g.lastUsedAt, used.get(g.id)),
      oauth: true,
    })),
  ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/** Revokes a `pd_` token, or an OAuth grant with its refresh token and every access token it issued. */
export async function revokeToken(db: Db, id: string, userId: string): Promise<void> {
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(apiTokens)
      .set({ revokedAt: now })
      .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)));
    const [grant] = await tx
      .update(oauthGrants)
      .set({ revokedAt: now })
      .where(
        and(eq(oauthGrants.id, id), eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)),
      )
      .returning({ id: oauthGrants.id });
    if (grant) {
      await tx
        .update(apiTokens)
        .set({ revokedAt: now })
        .where(and(eq(apiTokens.grantId, grant.id), isNull(apiTokens.revokedAt)));
    }
  });
}
