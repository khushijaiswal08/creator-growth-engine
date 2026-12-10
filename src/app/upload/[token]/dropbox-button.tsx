"use client";

import { useEffect, useState } from "react";
import { markUploadOpened, openDropboxUpload } from "@/actions/content-upload";
import { Button } from "@/components/ui/button";

/**
 * Tells the portal the creator opened their link. It runs in the creator's browser only, so the link
 * previews that chat apps and mail scanners make (they fetch the page but run no scripts) never count.
 */
export function OpenedBeacon({ token }: { token: string }) {
  useEffect(() => {
    void markUploadOpened(token).catch(() => undefined);
  }, [token]);
  return null;
}

/** "Upload raw content": opens the creator's own Dropbox upload page, made on the first press. */
export function DropboxButton({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = async () => {
    setError(null);
    setBusy(true);
    // Opened now, inside the click, so the browser allows the new tab; it is sent on once the address is ready.
    const tab = window.open("", "_blank");
    try {
      const result = await openDropboxUpload(token);
      if (result.ok) {
        if (tab) tab.location.href = result.url;
        else window.location.href = result.url;
      } else {
        tab?.close();
        setError(result.error);
      }
    } catch {
      tab?.close();
      setError("Something went wrong. Please try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-2">
      <Button type="button" variant="action" size="lg" className="w-fit" onClick={open} disabled={busy}>
        {busy ? "Opening..." : "Upload raw content"}
      </Button>
      <p className="text-xs text-muted-foreground">Opens Dropbox&apos;s upload page for your own folder. You don&apos;t need a Dropbox account, and big video files are fine.</p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The brand's own two Dropbox upload links (src/lib/shared-upload-links.ts): photos and videos, the same for every
 * creator of the brand. Plain links, so they work even if the page's scripts do not load.
 */
export function SharedUploadButtons({ photos, videos }: { photos: string; videos: string }) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-3">
        <Button asChild variant="action" size="lg" className="w-fit">
          <a href={photos} target="_blank" rel="noopener noreferrer">
            Upload photos
          </a>
        </Button>
        <Button asChild variant="action" size="lg" className="w-fit">
          <a href={videos} target="_blank" rel="noopener noreferrer">
            Upload videos
          </a>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Each opens Dropbox&apos;s upload page. You don&apos;t need a Dropbox account, and big video files are fine. When Dropbox asks for your name, please
        type your Instagram name so we know the files are yours.
      </p>
    </div>
  );
}
