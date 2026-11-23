"use client";

import { useActionState } from "react";
import { submitContentPostLink } from "@/actions/content-upload";
import { SubmitButton } from "@/components/submit-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** "Your posted content": the creator pastes the link to their post or reel. */
export function PostLinkForm({ token }: { token: string }) {
  const [state, action, pending] = useActionState(submitContentPostLink, null);
  if (state?.message) {
    return (
      <p role="status" className="rounded-xl bg-success-soft px-4 py-3 text-success-text">
        {state.message}
      </p>
    );
  }
  return (
    <form action={action} className="grid gap-2">
      <input type="hidden" name="token" value={token} />
      <Label htmlFor="post-link">Link to your post or reel</Label>
      <div className="flex flex-wrap gap-2">
        <Input id="post-link" name="postUrl" type="url" inputMode="url" required placeholder="https://www.instagram.com/reel/..." className="min-w-0 flex-1" />
        <SubmitButton pending={pending} pendingLabel="Sending...">
          Send link
        </SubmitButton>
      </div>
      {state?.error ? (
        <p role="alert" className="text-sm text-destructive">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
