"use client";

import type { CreatorStatus } from "@prisma/client";
import { Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { saveStatusNoteAction } from "@/actions/campaign-creators";
import { CreatorStatusPill } from "@/components/status-pill";
import { Input } from "@/components/ui/input";
import { CREATOR_STATUS_LABELS } from "@/lib/status";

type Props = {
  campaignCreatorId: string;
  creatorName: string;
  campaignName: string;
  /** The journey status, kept up to date by the app. */
  status: CreatorStatus;
  /** The team's own note, shown instead while there is one. */
  note: string | null;
  /** "by Yahika on Dec 9", for the tooltip. */
  noteWho: string | null;
  max: number;
};

/**
 * The Status cell on the Creators list. Shows the team's own note when there is one (with a small "edited"),
 * otherwise the journey status as a soft chip. Clicking it opens a small box: Enter or leaving the box saves,
 * Escape cancels, and an empty box brings back the automatic status. The journey status always stays in view.
 */
export function StatusNoteCell({ campaignCreatorId, creatorName, campaignName, status, note, noteWho, max }: Props) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note ?? "");
  const [shown, setShown] = useState(note);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  // Enter saves and the box then loses focus: this keeps that from saving twice.
  const saving = useRef(false);
  const auto = CREATOR_STATUS_LABELS[status];
  const tooltip = `Journey status: ${auto} (${campaignName})${shown && noteWho ? `. Note ${noteWho}` : ""}`;

  function open() {
    setDraft(shown ?? "");
    setError(null);
    setEditing(true);
  }

  function save() {
    if (saving.current) return;
    const next = draft.replace(/\s+/g, " ").trim();
    if (next === (shown ?? "")) {
      setEditing(false);
      return;
    }
    saving.current = true;
    startTransition(async () => {
      const result = await saveStatusNoteAction(campaignCreatorId, next);
      saving.current = false;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setShown(result.note);
      setEditing(false);
      router.refresh();
    });
  }

  if (editing) {
    return (
      <div className="grid w-48 gap-1">
        <Input
          autoFocus
          value={draft}
          maxLength={max}
          disabled={pending}
          placeholder={auto}
          aria-label={`Status note for ${creatorName}`}
          className="h-9 rounded-lg px-2.5 text-sm max-md:h-11"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              save();
            } else if (event.key === "Escape") {
              event.preventDefault();
              setEditing(false);
            }
          }}
        />
        <span className="text-[11px] text-muted-foreground">{error ?? "Enter to save. Empty shows the automatic status."}</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={open}
      title={tooltip}
      aria-label={`Status of ${creatorName}: ${shown ?? auto}. Click to write your own note.`}
      data-status-note={shown ? "note" : "auto"}
      className="group/status grid w-48 justify-items-start gap-0.5 rounded-lg px-1 py-0.5 text-left hover:bg-surface-2"
    >
      {shown ? (
        <>
          <span className="flex max-w-full items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-foreground">{shown}</span>
            <span className="shrink-0 text-[10px] font-semibold tracking-wide text-faint uppercase">edited</span>
          </span>
          <span className="truncate text-[11px] text-muted-foreground">Journey: {auto}</span>
        </>
      ) : (
        <span className="flex items-center gap-1.5">
          <CreatorStatusPill status={status} />
          <Pencil className="size-3 text-faint opacity-0 group-hover/status:opacity-100" strokeWidth={2.4} />
        </span>
      )}
    </button>
  );
}
