import type { Metadata } from "next";
import { headers } from "next/headers";
import { brandName } from "@/lib/brands";
import { CONTENT_STATUS_LABELS, loadUploadTarget, UPLOAD_LINK_DAYS } from "@/lib/content-upload";
import { dropboxConfigured } from "@/lib/dropbox";
import { sharedUploadLinks } from "@/lib/shared-upload-links";
import { DropboxButton, OpenedBeacon, SharedUploadButtons } from "./dropbox-button";
import { storageMode } from "@/lib/content-storage";
import { describeProduct } from "@/lib/product-list";
import { callerIp, hitRateLimit, isRateLimited, RATE_LIMITS, recordHit } from "@/lib/rate-limit";
import { PostLinkForm } from "./post-link-form";
import { UploadForm } from "./upload-form";

export const metadata: Metadata = { title: "Send your content", robots: { index: false, follow: false } };

function Shell({ brand, children }: { brand: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl px-4 py-10">
      <p className="eyebrow mb-2">{brand}</p>
      <div className="card grid gap-7 p-7">{children}</div>
    </main>
  );
}

/**
 * PUBLIC page: the creator's own content link. As with the selection link, the
 * token is the only key, the page shows nothing beyond the creator's first name
 * and what they were sent, and visits are rate limited per caller, misses more
 * tightly.
 *
 * Two parts (23 Nov 2026): the raw content (photos, videos) and story recording, which go to the
 * creator's own folder in the company Dropbox (or, without Dropbox, through the
 * portal's own upload), and the link to the post or reel. The first visit is
 * recorded so the team can tell "opened, nothing sent" from "never opened";
 * only files arriving move the creator on.
 */
export default async function UploadPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const ip = callerIp(await headers());

  if ((await isRateLimited(RATE_LIMITS.uploadMiss, ip)) || (await hitRateLimit(RATE_LIMITS.uploadView, ip))) {
    return (
      <Shell brand="Send your content">
        <h1 className="text-2xl">Please try again later</h1>
        <p className="mt-2 text-muted-foreground">Too many requests from this connection. The link will work again in a little while.</p>
      </Shell>
    );
  }

  const creator = await loadUploadTarget(token);
  if (!creator) {
    await recordHit(RATE_LIMITS.uploadMiss, ip);
    return (
      <Shell brand="Send your content">
        <h1 className="text-2xl">This link is no longer active</h1>
        <p className="mt-2 text-muted-foreground">Links work for {UPLOAD_LINK_DAYS} days. Please reply to our message and we will send you a new one.</p>
      </Shell>
    );
  }

  // The visit is noted by the creator's browser (OpenedBeacon), and the Dropbox upload page is made when they
  // press the button: a link preview fetching this page records nothing and creates nothing.
  const useDropbox = dropboxConfigured();

  const brand = brandName(creator.campaign.brandId);
  // A brand with its own photo and video links (Ridhi, 10 Dec 2026) uses those instead of Setu's per-creator folder.
  const shared = sharedUploadLinks(creator.campaign.brandId);
  const product = creator.giftOrders[0]?.product ?? null;
  const productLabel = product ? describeProduct(product) : null;
  const hasPost = creator.posts.length > 0;

  return (
    <Shell brand={brand}>
      <OpenedBeacon token={token} />
      <header>
        <h1 className="text-[28px] leading-tight">Send us your content</h1>
        <p className="mt-2 text-muted-foreground">Two quick parts{productLabel ? ` for your ${productLabel}` : ""}. You can come back to this link to send more.</p>
      </header>

      <section aria-labelledby="clips-title" className="grid gap-3">
        <h2 id="clips-title" className="text-lg font-bold">
          1. Your raw content
        </h2>
        <ul className="grid gap-1 text-sm text-muted-foreground">
          <li>
            Your raw video clips, as you filmed them, before adding text or music, and a few aesthetic photos of the product.{" "}
            {shared ? "Photos go through the photos button, videos through the videos button." : "Send them all together: we sort the photos and videos for you."}
          </li>
          <li>A screen recording of your story, if you posted one (story links stop working after 24 hours).</li>
          <li>Full quality, please: send the files themselves, not a screenshot.</li>
        </ul>
        {/* Aditi's promise to creators (10 Dec 2026, her tablecloth templates). */}
        <p className="text-sm text-muted-foreground">We always credit your work when we share it, and we ask your permission before using it in any paid ad.</p>
        {shared ? (
          <SharedUploadButtons photos={shared.photos} videos={shared.videos} />
        ) : useDropbox ? (
          <DropboxButton token={token} />
        ) : storageMode() ? (
          <UploadForm token={token} />
        ) : (
          <p className="rounded-xl bg-warning-soft p-4 text-warning-text">Uploads are not switched on yet. Please reply to our message with a link to your files (Google Drive, Dropbox or WeTransfer all work).</p>
        )}
      </section>

      <section aria-labelledby="post-title" className="grid gap-3">
        <h2 id="post-title" className="text-lg font-bold">
          2. Your posted content
        </h2>
        {hasPost ? <p className="rounded-xl bg-success-soft px-4 py-3 text-sm text-success-text">We have the link to your post. Thank you! Posted another one? Add it below.</p> : null}
        <PostLinkForm token={token} />
      </section>

      {creator.contentAssets.length > 0 ? (
        <section className="rounded-xl bg-surface-2 p-4" aria-label="Already received">
          <p className="text-sm font-bold text-foreground">Already received</p>
          <ul className="mt-2 grid gap-1 text-sm">
            {creator.contentAssets.map((asset) => (
              <li key={asset.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate">{asset.fileName}</span>
                <span className="shrink-0 font-semibold text-muted-foreground">{asset.status === "received" ? "Received" : CONTENT_STATUS_LABELS[asset.status]}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Shell>
  );
}
