"use client";

import { Link2 } from "lucide-react";
import { useState } from "react";
import { AddPostForm } from "@/components/journey-forms";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/**
 * "Add post link" on the Content page (10 Dec 2026): when a creator posted but never sent the link, a teammate finds
 * the reel or post on Instagram and pastes it here. The same form as on the creator's own page, in a pop-up.
 */
export function AddPostDialog({ campaignCreatorId, creatorName }: { campaignCreatorId: string; creatorName: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Link2 className="size-3.5" strokeWidth={2.4} />
        Add post link
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{creatorName}&apos;s post</DialogTitle>
            <DialogDescription>Open the reel or post on Instagram, copy its link (Share, then Copy link) and paste it here.</DialogDescription>
          </DialogHeader>
          {open ? <AddPostForm campaignCreatorId={campaignCreatorId} /> : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
