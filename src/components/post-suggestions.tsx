"use client";

import { withBase } from "@/lib/base-path";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { confirmSuggestedPost, dismissSuggestedPost } from "@/actions/post-finder";
import { Button } from "@/components/ui/button";

export type PostSuggestion = {
  id: string;
  url: string;
  creatorId: string;
  creatorName: string;
  handle: string;
  campaign: string;
  postedOn: string;
  matchedOn: string;
  caption: string | null;
  numbers: string;
};

/**
 * "Posts Setu found" on the Content page: public posts the post finder thinks are about a gift.
 * Nothing is recorded until a person says yes; "Not ours" makes sure it is never suggested again.
 */
export function PostSuggestions({ suggestions }: { suggestions: PostSuggestion[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decide = (id: string, confirm: boolean) => {
    setError(null);
    setBusyId(id);
    startTransition(async () => {
      const result = confirm ? await confirmSuggestedPost(id) : await dismissSuggestedPost(id);
      if (!result.ok) setError(result.error);
      setBusyId(null);
      router.refresh();
    });
  };

  return (
    <section aria-labelledby="found-title" className="card mb-5 grid gap-3 p-5">
      <div>
        <h2 id="found-title" className="text-lg font-bold">
          Posts Setu found <span className="count-pill">{suggestions.length}</span>
        </h2>
        <p className="text-sm text-muted-foreground">These public posts look like they are about our gift. Check each one: nothing is recorded until you say yes.</p>
      </div>
      <ul className="grid gap-3">
        {suggestions.map((item) => (
          <li key={item.id} className="grid gap-2 rounded-xl border p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
            <div className="min-w-0">
              <p className="font-semibold">
                <a className="hover:text-primary-text" href={withBase(`/influencers/${item.creatorId}`)}>
                  {item.creatorName}
                </a>{" "}
                <span className="text-sm font-medium text-muted-foreground">
                  @{item.handle} · {item.campaign} · posted {item.postedOn}
                </span>
              </p>
              <p className="text-xs font-semibold text-primary-text">Why: {item.matchedOn}</p>
              {item.caption ? <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{item.caption}</p> : null}
              <p className="mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
                <span>{item.numbers}</span>
                <a className="link" href={item.url} target="_blank" rel="noopener noreferrer">
                  Open on Instagram
                </a>
              </p>
            </div>
            <div className="flex gap-2">
              <Button type="button" variant="action" size="sm" disabled={pending} onClick={() => decide(item.id, true)}>
                {busyId === item.id && pending ? "Saving..." : "Yes, that's it"}
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => decide(item.id, false)}>
                Not ours
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
