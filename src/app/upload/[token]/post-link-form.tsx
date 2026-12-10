"use client";

import { Plus, X } from "lucide-react";
import { useActionState, useState } from "react";
import { submitContentPostLink } from "@/actions/content-upload";
import { SubmitButton } from "@/components/submit-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Most link boxes on the page; the server takes the same number. */
const MAX_LINKS = 10;

/**
 * "Your posted content": the creator pastes the links to their posts. One box to start, and "+ Add another link"
 * for each reel, story or Facebook post (10 Dec 2026: Yahika's creators post in several places).
 */
export function PostLinkForm({ token }: { token: string }) {
  const [state, action, pending] = useActionState(submitContentPostLink, null);
  // Each box keeps its own key, so removing one never moves the text of another.
  const [boxes, setBoxes] = useState<number[]>([0]);
  const [next, setNext] = useState(1);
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
      <Label htmlFor="post-link-0">Links to your posts</Label>
      <p className="text-sm text-muted-foreground">Reel, post, story or video: Instagram, Facebook, TikTok or YouTube. Add one box per link.</p>
      {boxes.map((key, index) => (
        <div key={key} className="flex gap-2">
          <Input
            id={`post-link-${index}`}
            name="postUrl"
            type="url"
            inputMode="url"
            required={index === 0}
            aria-label={`Link ${index + 1}`}
            placeholder={index === 0 ? "https://www.instagram.com/reel/..." : "https://www.facebook.com/..."}
            className="min-w-0 flex-1"
          />
          {boxes.length > 1 ? (
            <button
              type="button"
              onClick={() => setBoxes((list) => list.filter((item) => item !== key))}
              aria-label={`Remove link ${index + 1}`}
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-md border border-border-strong text-muted-foreground hover:bg-surface-2"
            >
              <X className="size-4" />
            </button>
          ) : null}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        {boxes.length < MAX_LINKS ? (
          <button
            type="button"
            onClick={() => {
              setBoxes((list) => [...list, next]);
              setNext((value) => value + 1);
            }}
            className="inline-flex h-10 items-center gap-1.5 rounded-md border border-dashed border-border-strong px-3 text-sm font-semibold hover:bg-surface-2"
          >
            <Plus className="size-4" />
            Add another link
          </button>
        ) : null}
        <span className="flex-1" />
        <SubmitButton pending={pending} pendingLabel="Sending...">
          {boxes.length > 1 ? "Send links" : "Send link"}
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
