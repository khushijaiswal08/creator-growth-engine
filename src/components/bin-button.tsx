"use client";

import { ArchiveRestore, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { previewCampaignBinAction, previewCreatorBinAction, setCreatorBinnedAction } from "@/actions/bin";
import { setCampaignArchived } from "@/actions/campaigns";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { BinPreview } from "@/lib/bin";

type Props = {
  kind: "creator" | "campaign";
  id: string;
  name: string;
  /** In the Bin already: the button restores instead. */
  binned: boolean;
};

/**
 * The last cell of a row on the Creators and Campaigns lists: a bin that moves the row to the Bin, or, in the Bin
 * view, Restore. It always asks first, showing what is linked to the row; nothing is deleted for good.
 */
export function BinButton({ kind, id, name, binned }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<BinPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const noun = kind === "creator" ? "creator" : "campaign";

  function ask() {
    setError(null);
    setPreview(null);
    setOpen(true);
    startTransition(async () => {
      setPreview(kind === "creator" ? await previewCreatorBinAction(id) : await previewCampaignBinAction(id));
    });
  }

  function confirm() {
    setError(null);
    startTransition(async () => {
      const result = kind === "creator" ? await setCreatorBinnedAction(id, !binned) : await setCampaignArchived(id, !binned);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setOpen(false);
      router.refresh();
    });
  }

  const label = binned ? `Restore ${name}` : `Move ${name} to the Bin`;
  const kept = kind === "creator" ? "Their campaigns, gifts, Amazon and ERP orders, messages and history are all kept." : "Its creators, gifts, Amazon and ERP orders, messages and history are all kept.";
  const away =
    kind === "creator"
      ? "They leave the Creators list and no new messages or gifts can be started for them."
      : "It leaves the Campaigns page and its follow-up timers stop.";
  const back = kind === "creator" ? "They come back to the Creators list as they were." : "It comes back to the Campaigns page as Paused, so nothing restarts by itself.";
  const ready = preview?.ok ? preview : null;
  const refused = preview && !preview.ok ? preview.error : null;

  return (
    <>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className={binned ? "text-muted-foreground hover:text-foreground" : "text-muted-foreground hover:bg-destructive/10 hover:text-destructive"}
        aria-label={label}
        title={binned ? "Restore" : "Move to Bin"}
        data-bin={kind}
        onClick={ask}
      >
        {binned ? <ArchiveRestore className="size-4" strokeWidth={2.2} /> : <Trash2 className="size-4" strokeWidth={2.2} />}
      </Button>
      <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{binned ? `Restore "${name}"?` : `Move "${name}" to the Bin?`}</DialogTitle>
            <DialogDescription>{binned ? back : `${away} Nothing is deleted. ${kept} You can restore the ${noun} from the Bin any time.`}</DialogDescription>
          </DialogHeader>
          {!binned && ready ? (
            <div className="rounded-md border bg-surface-2 px-3 py-2 text-sm">
              <p className="font-semibold">Linked to this {noun} (all kept):</p>
              <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                {ready.lines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              {ready.openGifts > 0 ? (
                <p className="mt-2 text-sm font-medium text-destructive">
                  {ready.openGifts === 1 ? "1 gift is" : `${ready.openGifts} gifts are`} still open. Moving to the Bin does not cancel {ready.openGifts === 1 ? "it" : "them"}: finish or cancel on the gift first if needed.
                </p>
              ) : null}
            </div>
          ) : null}
          {!binned && !preview ? <p className="text-sm text-muted-foreground">Checking what is linked...</p> : null}
          {refused || error ? (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {error ?? refused}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="button" variant={binned ? "action" : "destructive"} disabled={pending || Boolean(refused) || (!binned && !ready)} onClick={confirm}>
              {pending && preview ? "Working..." : binned ? "Restore" : "Move to Bin"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
