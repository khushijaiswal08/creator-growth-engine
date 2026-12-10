"use client";

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { addInfluencerByUrl, previewCreatorLink } from "@/actions/influencers";
import { FormError } from "@/components/form-error";
import { NativeSelect } from "@/components/native-select";
import { SubmitButton } from "@/components/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { usePreservedForm } from "@/components/use-preserved-form";
import type { LinkPreview } from "@/lib/creator-preview";
import { formatCount } from "@/lib/format";
import { followersAfterPreview, nameAfterPreview } from "@/lib/name-fill";

/**
 * Reads the pasted link and shows its name and followers (9 Dec 2026). Both are put into the Name and Followers boxes,
 * so the figure is sent with the form and kept even if Instagram cannot be reached again when Add is clicked.
 */
function useLinkPreview(nameRef: React.RefObject<HTMLInputElement | null>, followersRef: React.RefObject<HTMLInputElement | null>) {
  const [preview, setPreview] = useState<LinkPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const lastUrl = useRef("");
  const lastFilledName = useRef<string | null>(null);
  const lastFilledFollowers = useRef<string | null>(null);
  const request = useRef(0);

  /** Setu's own earlier fill is replaced or cleared; whatever the person typed is never touched. */
  const fillBoxes = useCallback(
    (result: LinkPreview | null) => {
      const nameBox = nameRef.current;
      if (nameBox) {
        const next = nameAfterPreview(nameBox.value, lastFilledName.current, result?.ok ? result.name : null);
        if (next !== nameBox.value) {
          nameBox.value = next;
          lastFilledName.current = next || null;
        }
      }
      const followersBox = followersRef.current;
      if (followersBox) {
        const next = followersAfterPreview(followersBox.value, lastFilledFollowers.current, result?.ok ? result.followers : null);
        if (next !== followersBox.value) {
          followersBox.value = next;
          lastFilledFollowers.current = next || null;
        }
      }
    },
    [nameRef, followersRef],
  );

  const read = useCallback(
    async (raw: string) => {
      const url = raw.trim();
      if (url === lastUrl.current) return;
      lastUrl.current = url;
      const id = ++request.current;
      if (!url) {
        setPreview(null);
        setLoading(false);
        fillBoxes(null);
        return;
      }
      setLoading(true);
      let result: LinkPreview;
      try {
        result = await previewCreatorLink(url);
      } catch {
        result = { ok: false, error: "The link could not be read just now. You can still add the creator." };
      }
      if (id !== request.current) return;
      setLoading(false);
      setPreview(result);
      fillBoxes(result);
    },
    [fillBoxes],
  );

  return { preview, loading, read };
}

function LinkPreviewLine({ preview, loading }: { preview: LinkPreview | null; loading: boolean }) {
  if (loading) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
        Reading the profile…
      </p>
    );
  }
  if (!preview) return null;
  if (!preview.ok) return <p className="text-xs text-danger-text" aria-live="polite">{preview.error}</p>;
  return (
    <div className="grid gap-0.5 rounded-md bg-surface-2 px-2.5 py-1.5 text-xs" aria-live="polite">
      <p>
        <span className="font-semibold">{preview.name ?? preview.label}</span>
        {preview.followers !== null ? (
          <>
            {" · "}
            <span className="font-semibold">{formatCount(preview.followers)} followers</span>
            <span className="text-muted-foreground">{preview.known?.kind === "mine" ? " · saved in Setu" : " · from Instagram"}</span>
          </>
        ) : null}
      </p>
      {preview.bio ? <p className="truncate text-muted-foreground">{preview.bio}</p> : null}
      {preview.note ? <p className="text-muted-foreground">{preview.note}</p> : null}
      {preview.known?.kind === "mine" ? (
        <p>
          Already in Setu as{" "}
          <Link href={`/influencers/${preview.known.id}`} className="link">
            {preview.known.name}
          </Link>
          .
        </p>
      ) : null}
    </div>
  );
}

export function AddInfluencerForm({
  campaigns,
  defaultCampaignId,
  campaignRequired,
  defaultUrl = "",
  instagramOnly = false,
}: {
  campaigns: { id: string; name: string }[];
  defaultCampaignId: string;
  campaignRequired: boolean;
  /** Filled in when the page was opened from a profile (the bookmark, or the check box above). */
  defaultUrl?: string;
  /**
   * Ridhi's view (10 Dec 2026, Khushi): only the Instagram link, name and followers, plus the campaign. No Amazon
   * handle, email or location; the link is then required, since there is no Amazon handle to add by instead.
   */
  instagramOnly?: boolean;
}) {
  const { state, onSubmit, pending } = usePreservedForm(addInfluencerByUrl);
  const nameRef = useRef<HTMLInputElement>(null);
  const followersRef = useRef<HTMLInputElement>(null);
  const { preview, loading, read } = useLinkPreview(nameRef, followersRef);
  const fetchedFollowers = preview?.ok ? preview.followers : null;

  // Opened with a link (the bookmark, "Check a profile" on Home, or the check box above): read it straight away.
  useEffect(() => {
    if (defaultUrl) void read(defaultUrl);
  }, [defaultUrl, read]);

  return (
    <form onSubmit={onSubmit} className="grid gap-4 p-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="url">{instagramOnly ? "Instagram URL" : "Profile URL"}</Label>
          <Input
            id="url"
            name="url"
            required={instagramOnly}
            autoFocus={!defaultUrl}
            defaultValue={defaultUrl}
            inputMode="url"
            placeholder="https://www.instagram.com/handle/"
            onPaste={(event) => {
              const box = event.currentTarget;
              // The pasted text is in the box on the next tick.
              setTimeout(() => void read(box.value), 0);
            }}
            onBlur={(event) => void read(event.currentTarget.value)}
          />
          <LinkPreviewLine preview={preview} loading={loading} />
          <p className="text-xs text-muted-foreground">
            {instagramOnly
              ? "Paste the creator's Instagram link: the name and followers fill in by themselves. If they are already in Setu you are taken to them."
              : "Instagram, TikTok or YouTube. The platform and handle are read from the URL. If the profile is already in the system you are taken to the existing influencer."}
          </p>
        </div>
        {instagramOnly ? null : (
          <div className="grid gap-1.5">
            <Label htmlFor="amazonHandle">Amazon handle</Label>
            <Input id="amazonHandle" name="amazonHandle" maxLength={200} placeholder="@handle or amazon.com/shop/handle" />
            <p className="text-xs text-muted-foreground">
              For Amazon Creator Connections creators. Fill in the profile URL, the Amazon handle, or both.
            </p>
          </div>
        )}
      </div>

      <div className={instagramOnly ? "grid gap-4 sm:grid-cols-2" : "grid gap-4 sm:grid-cols-2 lg:grid-cols-4"}>
        <div className="grid gap-1.5">
          <Label htmlFor="name">Name (optional)</Label>
          <Input id="name" name="name" maxLength={120} ref={nameRef} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="followers">Followers (optional)</Label>
          <Input
            id="followers"
            name="followers"
            inputMode="numeric"
            maxLength={20}
            ref={followersRef}
            placeholder="e.g. 12400"
          />
          <p className="text-xs text-muted-foreground">
            {fetchedFollowers !== null ? "Filled from Instagram. Change it if it is wrong." : "Only needed when Instagram cannot share it."}
          </p>
        </div>
        {instagramOnly ? null : (
          <>
            <div className="grid gap-1.5">
              <Label htmlFor="email">Email (optional)</Label>
              <Input id="email" name="email" type="email" />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="location">Location (optional)</Label>
              <Input id="location" name="location" placeholder="City, ST" />
            </div>
          </>
        )}
      </div>

      <div className="grid gap-1.5 sm:max-w-sm">
        <Label htmlFor="campaignId">{campaignRequired ? "Add to campaign" : "Add to campaign (optional)"}</Label>
        <NativeSelect id="campaignId" name="campaignId" defaultValue={defaultCampaignId} required={campaignRequired}>
          <option value="">{campaignRequired ? "Choose a campaign" : "No campaign"}</option>
          {campaigns.map((campaign) => (
            <option key={campaign.id} value={campaign.id}>
              {campaign.name}
            </option>
          ))}
        </NativeSelect>
        {campaignRequired && campaigns.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            There is no campaign yet.{" "}
            <Link href="/campaigns/new" className="link">
              Create one first
            </Link>
            .
          </p>
        ) : null}
      </div>

      <FormError state={state} />

      <div className="flex justify-end gap-2">
        <Button asChild variant="outline">
          <Link href="/influencers">Cancel</Link>
        </Button>
        <SubmitButton variant="action" pending={pending} pendingLabel="Adding...">
          Add creator
        </SubmitButton>
      </div>
    </form>
  );
}
