"use client";

import { KeyRound } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { decideAuthorizationAction } from "@/app/actions/oauth";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const ALL = "__all__";

export function ConsentForm({
  query,
  clientName,
  redirectHost,
  userLogin,
  projects,
}: {
  query: string;
  clientName: string;
  redirectHost: string;
  userLogin: string;
  projects: { slug: string; name: string }[];
}) {
  const [scope, setScope] = useState(ALL);
  const [pending, startTransition] = useTransition();

  const decide = (approve: boolean) =>
    startTransition(async () => {
      const result = await decideAuthorizationAction({
        query,
        approve,
        projectSlug: scope === ALL ? null : scope,
      });
      if (result.ok) window.location.assign(result.redirectUrl);
      else toast.error(result.error.message);
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4" /> Authorize {clientName}
        </CardTitle>
        <CardDescription>
          <span className="font-medium text-foreground">{clientName}</span> wants to read and edit
          your designs over MCP as <span className="font-medium text-foreground">{userLogin}</span>.
          You&apos;ll return to <span className="font-mono text-xs">{redirectHost}</span>.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-1.5">
        <Label htmlFor="oauth-scope">Access</Label>
        <Select value={scope} onValueChange={setScope}>
          <SelectTrigger id="oauth-scope" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All projects</SelectItem>
            {projects.map((p) => (
              <SelectItem key={p.slug} value={p.slug}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          Revoke access any time under Settings → MCP tokens.
        </p>
      </CardContent>
      <CardFooter className="justify-end gap-2">
        <Button variant="ghost" disabled={pending} onClick={() => decide(false)}>
          Deny
        </Button>
        <Button disabled={pending} onClick={() => decide(true)}>
          Approve
        </Button>
      </CardFooter>
    </Card>
  );
}
