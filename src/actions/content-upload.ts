"use server";

import { headers } from "next/headers";
import { ensureDropboxRequest, finishUpload, loadUploadTarget, recordUploadOpened, signUpload, startUpload, submitPostLink, type UploadRequest } from "@/lib/content-upload";
import { recordHealth } from "@/lib/connection-health";
import { callerIp, hitRateLimit, RATE_LIMITS } from "@/lib/rate-limit";

/** Most post links one press of "Send links" takes. */
const MAX_POST_LINKS = 10;

const TOO_MANY_UPLOADS ="Too many uploads in a short time. Please try again in an hour.";

/**
 * PUBLIC: called from the creator's content-upload page, with no sign-in.
 * Every check lives in src/lib/content-upload.ts; this only slows down
 * anyone hammering it, per connection and per link.
 */
export async function startContentUpload(token: string, request: UploadRequest): Promise<{ ok: true; assetIds: string[] } | { ok: false; error: string }> {
  const link = String(token ?? "");
  if ((await hitRateLimit(RATE_LIMITS.uploadStart, callerIp(await headers()))) || (await hitRateLimit(RATE_LIMITS.uploadStartLink, link))) {
    return { ok: false, error: TOO_MANY_UPLOADS };
  }
  return startUpload(link, {
    files: Array.isArray(request?.files) ? request.files : [],
    usage: String(request?.usage ?? ""),
    postUrl: String(request?.postUrl ?? ""),
    postedOn: String(request?.postedOn ?? ""),
    note: String(request?.note ?? ""),
  });
}

/** PUBLIC: the address to send one file to, asked for just before that file goes up. */
export async function signContentUpload(token: string, assetId: string): Promise<{ ok: true; url: string; headers: Record<string, string> } | { ok: false; error: string }> {
  if (await hitRateLimit(RATE_LIMITS.uploadFile, callerIp(await headers()))) return { ok: false, error: TOO_MANY_UPLOADS };
  return signUpload(String(token ?? ""), String(assetId ?? ""));
}

/** PUBLIC: the browser reports a file it finished sending; it is checked in storage before it counts. */
export async function finishContentUpload(token: string, assetIds: string[]): Promise<{ ok: true; received: number; missing: number } | { ok: false; error: string }> {
  if (await hitRateLimit(RATE_LIMITS.uploadFile, callerIp(await headers()))) return { ok: false, error: TOO_MANY_UPLOADS };
  // No revalidatePath here: from a Server Action it re-renders the caller's page, /upload/<token>, once per
  // file, and every render counts against the page's view limit (60 in 10 minutes), so a creator sending a
  // few batches was told "Too many requests" mid-upload. The form refreshes the page once per batch instead;
  // the team's pages are rendered fresh for every signed-in request.
  return finishUpload(String(token ?? ""), Array.isArray(assetIds) ? assetIds.map(String) : []);
}

/** PUBLIC: the creator pastes the link to their post or reel on their upload page. Limited like starting an upload. */
export async function submitContentPostLink(_prev: { error?: string; message?: string } | null, formData: FormData): Promise<{ error?: string; message?: string } | null> {
  const link = String(formData.get("token") ?? "");
  if ((await hitRateLimit(RATE_LIMITS.uploadStart, callerIp(await headers()))) || (await hitRateLimit(RATE_LIMITS.uploadStartLink, link))) {
    return { error: TOO_MANY_UPLOADS };
  }
  // Several links at once (10 Dec 2026): a reel, a story, a Facebook post... each is checked on its own.
  const urls = [...new Set(formData.getAll("postUrl").map((value) => String(value ?? "").trim()).filter(Boolean))].slice(0, MAX_POST_LINKS);
  if (urls.length === 0) return { error: "Paste the link to your post or reel." };
  const problems: string[] = [];
  let saved = 0;
  for (const url of urls) {
    const result = await submitPostLink(link, url);
    if (result.ok) saved += 1;
    else problems.push(urls.length > 1 ? `${url.slice(0, 60)}: ${result.error}` : result.error);
  }
  if (problems.length === 0) return { message: saved === 1 ? "Thank you! We have your post." : `Thank you! We have your ${saved} links.` };
  return { error: `${saved > 0 ? `We have ${saved} of your links. ` : ""}${problems.join(" ")}` };
}

/**
 * PUBLIC: the creator's own browser says the page was opened. A script on the page sends it, so the
 * link previews of chat apps and mail scanners (which fetch the address but run no scripts) never count.
 */
export async function markUploadOpened(token: string): Promise<void> {
  if (await hitRateLimit(RATE_LIMITS.uploadView, callerIp(await headers()))) return;
  const creator = await loadUploadTarget(String(token ?? ""));
  if (creator) await recordUploadOpened(creator.id);
}

/** PUBLIC: "Upload raw content" was pressed: the creator's Dropbox upload link, made on this first press and reused after. */
export async function openDropboxUpload(token: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const link = String(token ?? "");
  if ((await hitRateLimit(RATE_LIMITS.uploadStart, callerIp(await headers()))) || (await hitRateLimit(RATE_LIMITS.uploadStartLink, link))) {
    return { ok: false, error: TOO_MANY_UPLOADS };
  }
  const creator = await loadUploadTarget(link);
  if (!creator) return { ok: false, error: "This link is no longer active. Please reply to our message and we will send a new one." };
  await recordUploadOpened(creator.id);
  // Inside the hosting's ~10-second limit, so the creator always gets an answer.
  const url = await ensureDropboxRequest(creator, Date.now() + 7_000).catch(async (error: unknown) => {
    // A creator could not get their upload page: the team must hear of it, not only the creator.
    await recordHealth("dropbox_pages", false, `A creator could not open the upload page: ${error instanceof Error ? error.message.slice(0, 200) : "Dropbox error"}`);
    return null;
  });
  if (url) await recordHealth("dropbox_pages", true);
  return url ? { ok: true, url } : { ok: false, error: "The upload page is not available right now. Please try again in a few minutes, or reply to our message with a link to your files." };
}
