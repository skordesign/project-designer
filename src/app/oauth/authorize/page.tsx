import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense } from "react";

import { ConsentForm } from "@/components/oauth/consent-form";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getCurrentUser } from "@/server/auth/current";
import { getDb } from "@/server/db/client";
import { checkAuthorizeRequest } from "@/server/services/oauth";
import { listProjects } from "@/server/services/projects";

export const metadata: Metadata = { title: "Authorize agent · Project Designer" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function toQuery(raw: Record<string, string | string[] | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") params.set(key, value);
    else if (Array.isArray(value) && value[0] !== undefined) params.set(key, value[0]);
  }
  return params;
}

async function Consent({ searchParams }: { searchParams: SearchParams }) {
  const params = toQuery(await searchParams);
  const query = params.toString();
  const user = await getCurrentUser();
  if (!user) {
    redirect(`/api/auth/github?next=${encodeURIComponent(`/oauth/authorize?${query}`)}`);
  }
  const db = getDb();
  const check = await checkAuthorizeRequest(db, params);
  if (!check.ok) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Can&apos;t authorize this agent</CardTitle>
          <CardDescription>{check.message}</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const projects = await listProjects(db, { userId: user.id, tokenId: null, projectId: null });
  return (
    <ConsentForm
      query={query}
      clientName={check.request.clientName}
      redirectHost={new URL(check.request.redirectUri).host || check.request.redirectUri}
      userLogin={user.login}
      projects={projects.map((p) => ({ slug: p.slug, name: p.name }))}
    />
  );
}

/** OAuth consent: an MCP client asks to act for the signed-in user. */
export default function AuthorizePage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main className="mx-auto grid w-full max-w-md grid-cols-[minmax(0,1fr)] gap-6 p-4 pt-16 sm:p-6 sm:pt-24">
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <Consent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
