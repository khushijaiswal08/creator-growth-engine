import type { ContentKind, ContentStatus, CreatorStatus, Platform, Prisma, UsageRights } from "@prisma/client";
import { createId } from "@paralleldrive/cuid2";
import { randomBytes } from "node:crypto";
import { appBaseUrl } from "@/lib/app-url";
import { automationUserId, refreshNextAction } from "@/lib/automation";
import { classifyFile, MAX_FILE_BYTES, MAX_FILES_PER_UPLOAD, presignUpload, storageKeyFor, storageMode, storedSize } from "@/lib/content-storage";
import { recordHealth } from "@/lib/connection-health";
import { db } from "@/lib/db";
import { brandName } from "@/lib/brands";
import { closeFileRequest, createFileRequest, dropboxConfigured, type DropboxFile, dropboxIdOf, dropboxKey, DropboxOutOfTime, dropboxRoot, ensureFolder, folderName, listFiles, moveFile, SORTED_FOLDERS } from "@/lib/dropbox";
import { DAY_MS } from "@/lib/format";
import { statusChangeText } from "@/lib/status";
import { firstName } from "@/lib/template";

/** An upload link works for this many days after it is made or last sent, for as many files as the creator likes. */
export const UPLOAD_LINK_DAYS = 60;

/** What one creator may keep in storage, so a forwarded link cannot fill the bucket. */
export const CREATOR_LIMITS = { files: 200, bytes: 20_000_000_000, pending: 20 };
/** An upload nobody finished within this long is settled by the daily run. */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

export const USAGE_LABELS: Record<UsageRights, string> = {
  organic: "Our posts only",
  paid: "Our posts and paid ads",
  none: "Not to be reposted",
};

export const CONTENT_STATUS_LABELS: Record<ContentStatus, string> = {
  uploading: "Uploading",
  received: "To review",
  approved: "Approved",
  changes_requested: "Changes asked",
};

/** Statuses where a creator may no longer send files: the relationship was closed out. Finished collaborations (completed, no content) still may. */
const UPLOAD_BLOCKED: ReadonlySet<CreatorStatus> = new Set(["rejected", "not_interested", "blacklisted", "unsubscribed", "bounced", "invalid_contact", "duplicate"]);

/**
 * Statuses that move to "Content received" once files arrive (never on a mere
 * visit to the link): the content came in, so someone should look. A completed
 * collaboration reopens there too, so new files never sit unseen.
 */
const MOVES_TO_RECEIVED: ReadonlySet<CreatorStatus> = new Set(["product_shipped", "content_expected", "no_content", "completed"]);

export const UPLOAD_LINK_INACTIVE = "This link is no longer active. Please reply to our message and we will send a new one.";

function uploadLinkExpired(creator: { uploadExpiresAt: Date | null }, now = new Date()): boolean {
  return !creator.uploadExpiresAt || creator.uploadExpiresAt.getTime() <= now.getTime();
}

/** The expiry an upload link gets when it is made, and again each time it is sent. */
export const uploadLinkExpiry = (now = new Date()) => new Date(now.getTime() + UPLOAD_LINK_DAYS * DAY_MS);

/**
 * The creator's private upload link. Like the selection link the token is 192
 * random bits, but it is not spent on use: creators often send files in more
 * than one go, so it stays valid until it expires and is then replaced.
 * A caller that has just loaded the creator row passes its link fields as
 * `known`, which saves re-reading them.
 */
export async function ensureUploadUrl(
  campaignCreatorId: string,
  now = new Date(),
  known?: { uploadToken: string | null; uploadExpiresAt: Date | null },
): Promise<string> {
  const existing = known ?? (await db.campaignCreator.findUnique({ where: { id: campaignCreatorId }, select: { uploadToken: true, uploadExpiresAt: true } }));
  let token = existing?.uploadToken ?? null;
  if (!token || !existing || uploadLinkExpired(existing, now)) {
    token = randomBytes(24).toString("base64url");
    await db.campaignCreator.update({ where: { id: campaignCreatorId }, data: { uploadToken: token, uploadExpiresAt: uploadLinkExpiry(now) } });
  }
  return `${await appBaseUrl()}/upload/${token}`;
}

/** The creator behind an upload token, when the link may be used. Everything the public page and actions need. */
export async function loadUploadTarget(token: string, now = new Date()) {
  if (token.length < 20 || token.length > 64) return null;
  const creator = await db.campaignCreator.findUnique({
    where: { uploadToken: token },
    select: {
      id: true,
      status: true,
      uploadExpiresAt: true,
      uploadOpenedAt: true,
      dropboxRequestUrl: true,
      campaign: { select: { brandId: true, status: true, name: true } },
      influencer: { select: { name: true, archived: true, profiles: { where: { platform: "instagram" }, select: { handle: true }, take: 1 } } },
      posts: { orderBy: { createdAt: "desc" }, take: 5, select: { url: true } },
      giftOrders: { where: { status: { not: "cancelled" } }, orderBy: { createdAt: "desc" }, take: 1, select: { product: { select: { id: true, title: true, color: true, size: true } } } },
      contentAssets: {
        where: { archived: false, status: { not: "uploading" } },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: { id: true, fileName: true, status: true },
      },
    },
  });
  if (!creator || creator.influencer.archived || creator.campaign.status === "archived" || UPLOAD_BLOCKED.has(creator.status) || uploadLinkExpired(creator, now)) return null;
  return creator;
}

export type UploadRequest = {
  files: { name: string; type: string; size: number }[];
  usage: string;
  postUrl: string;
  postedOn: string;
  note: string;
};

/** "2026-10-28" from a date field, as midnight UTC; null when empty or not a real date. */
function dayFromField(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The platform a post link is on, or null for any other address. */
export function postPlatform(url: string): Platform | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^(www|m|web)\./, "");
  } catch {
    return null;
  }
  if (host === "instagram.com") return "instagram";
  if (host === "tiktok.com" || host === "vm.tiktok.com" || host === "vt.tiktok.com") return "tiktok";
  if (host === "youtube.com" || host === "youtu.be") return "youtube";
  if (host === "facebook.com" || host === "fb.watch" || host === "fb.com") return "facebook";
  return null;
}

// Facebook paths that are never a page or person name.
const FACEBOOK_NOT_A_NAME = new Set(["share", "watch", "reel", "reels", "story.php", "permalink.php", "photo", "photo.php", "photos", "videos", "groups", "events", "p", "posts", "profile.php", "stories", "login", "l.php"]);

/** The page or person name in a Facebook post link (facebook.com/<name>/posts/...), when it has one. */
export function facebookNameFrom(url: string): string | null {
  try {
    const parsed = new URL(url);
    const first = parsed.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
    return first && !FACEBOOK_NOT_A_NAME.has(first) && /^[a-z0-9._-]{2,60}$/.test(first) ? first : null;
  } catch {
    return null;
  }
}

/**
 * The creator's Facebook profile for a post link they sent, made on their first Facebook post. Named from the link
 * when it carries a name, otherwise after the creator's other handle; a name already used by another creator gets
 * a short suffix, so two people are never joined.
 */
async function facebookProfileFor(influencerId: string, url: string): Promise<string | null> {
  const other = await db.socialProfile.findFirst({ where: { influencerId, platform: { not: "facebook" } }, orderBy: { createdAt: "asc" }, select: { handle: true } });
  const base = facebookNameFrom(url) ?? other?.handle.replace(/[^a-z0-9._-]/g, "") ?? null;
  if (!base) return null;
  for (const handle of [base, `${base}-${influencerId.slice(-4)}`]) {
    const taken = await db.socialProfile.findUnique({ where: { platform_handle: { platform: "facebook", handle } }, select: { id: true, influencerId: true } });
    if (taken) {
      if (taken.influencerId === influencerId) return taken.id;
      continue;
    }
    const made = await db.socialProfile.create({ data: { influencerId, platform: "facebook", handle }, select: { id: true } }).catch(() => null);
    if (made) return made.id;
  }
  return null;
}

function cleanPostUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString().slice(0, 500) : null;
  } catch {
    return null;
  }
}

/**
 * The same post, however it was copied: no tracking query (?igsh=..., ?utm_...)
 * or fragment, no "www.", no trailing slash, lower-case host. Used to tell
 * whether a pasted link is a post the team already recorded.
 */
export function samePostKey(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^(www|m)\./, "");
    // YouTube keeps the video in the query (?v=...); everything else is the path.
    const video = host.endsWith("youtube.com") ? parsed.searchParams.get("v") : null;
    // Instagram shows one post under several addresses: /p/CODE, /reel/CODE, /reels/CODE, /tv/CODE and the
    // newer share form /username/reel/CODE. The CODE is the post (24 Nov 2026).
    if (host === "instagram.com") {
      // Not /share/... (a share token, not the post's code) and not /reels/audio/... (a sound page).
      const code = /^(?:\/(?!share\/|p\/|reels?\/|tv\/)[A-Za-z0-9._]+)?\/(?:p|reels?|tv)\/(?!audio\/)([A-Za-z0-9_-]+)/.exec(parsed.pathname)?.[1];
      if (code) return `instagram.com/p/${code}`;
    }
    return `${host}${parsed.pathname.replace(/\/+$/, "")}${video ? `?v=${video}` : ""}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

/**
 * The post already on record under this address, however it was copied (see samePostKey), or null.
 * The address column is unique only as written, so the search goes by the post's own code and the
 * matches are compared the forgiving way.
 */
export async function findRecordedPost(client: Pick<Prisma.TransactionClient, "post">, url: string): Promise<{ id: string; campaignCreatorId: string } | null> {
  // The address exactly as written first: it can never be missed, so a second row never hits the unique index.
  const exact = await client.post.findUnique({ where: { url }, select: { id: true, campaignCreatorId: true } });
  if (exact) return exact;
  const key = samePostKey(url);
  const code = key.split(/[/=]/).pop() ?? "";
  if (code.length < 5) return null;
  const found = await client.post.findMany({ where: { url: { contains: code } }, select: { id: true, campaignCreatorId: true, url: true }, orderBy: { createdAt: "asc" }, take: 200 });
  const same = found.find((post) => samePostKey(post.url) === key);
  return same ? { id: same.id, campaignCreatorId: same.campaignCreatorId } : null;
}

/**
 * Step 1 of an upload: checks what the creator wants to send and records one
 * row per file. Nothing from the caller is trusted beyond the token: sizes
 * and types are checked here, the creator's own limits too, and again when
 * the files land. The addresses to send each file to come one at a time
 * (signUpload), just before that file goes up.
 */
export async function startUpload(token: string, request: UploadRequest, now = new Date()): Promise<{ ok: true; assetIds: string[] } | { ok: false; error: string }> {
  if (!storageMode()) return { ok: false, error: "Uploads are not switched on yet. Please reply to our message with a link to your files instead." };
  const creator = await loadUploadTarget(token, now);
  if (!creator) return { ok: false, error: UPLOAD_LINK_INACTIVE };

  // No longer asked on the link (23 Nov 2026): usage is agreed with the creator. A value sent anyway is kept.
  const usage = (["organic", "paid", "none"] as const).find((value) => value === request.usage) ?? null;
  if (request.files.length === 0) return { ok: false, error: "Please choose at least one video or photo." };
  if (request.files.length > MAX_FILES_PER_UPLOAD) return { ok: false, error: `Please send up to ${MAX_FILES_PER_UPLOAD} files at a time.` };
  const postUrl = cleanPostUrl(request.postUrl);
  if (request.postUrl.trim() && !postUrl) return { ok: false, error: "The post link does not look right. Paste the full address, starting with https://" };

  const files: { name: string; size: number; kind: ContentKind; contentType: string }[] = [];
  for (const file of request.files) {
    const name = String(file.name ?? "").slice(0, 200) || "file";
    const size = Number(file.size);
    const classified = classifyFile(name, String(file.type ?? ""));
    if (!classified) return { ok: false, error: `"${name}" is not a video or photo. Please send video or photo files only.` };
    if (!Number.isInteger(size) || size <= 0) return { ok: false, error: `"${name}" looks empty.` };
    if (size > MAX_FILE_BYTES) return { ok: false, error: `"${name}" is larger than 2 GB. Please send a smaller export, or reply with a link to it.` };
    files.push({ name, size, ...classified });
  }

  // The creator's own limits, counting files still on their way.
  const [kept, pending] = await Promise.all([
    db.contentAsset.aggregate({ where: { campaignCreatorId: creator.id, archived: false }, _count: { _all: true }, _sum: { sizeBytes: true } }),
    db.contentAsset.count({ where: { campaignCreatorId: creator.id, archived: false, status: "uploading" } }),
  ]);
  const adding = files.reduce((sum, file) => sum + file.size, 0);
  if (pending + files.length > CREATOR_LIMITS.pending) return { ok: false, error: "Some of your earlier files are still on their way. Please wait for them to finish, then send the rest." };
  if (kept._count._all + files.length > CREATOR_LIMITS.files || (kept._sum.sizeBytes ?? 0) + adding > CREATOR_LIMITS.bytes) {
    return { ok: false, error: "That is more than this link can take. Please reply to our message with a link to the rest of your files." };
  }

  const productId = creator.giftOrders[0]?.product?.id ?? null;
  const rows = files.map((file) => {
    const id = createId();
    return {
      id,
      campaignCreatorId: creator.id,
      kind: file.kind,
      fileName: file.name,
      contentType: file.contentType,
      sizeBytes: file.size,
      storageKey: storageKeyFor(creator.campaign.brandId, creator.id, id, file.name),
      usageRights: usage,
      productId,
      postUrl,
      postedAt: dayFromField(request.postedOn),
      creatorNote: request.note.trim().slice(0, 1000) || null,
    };
  });
  await db.contentAsset.createMany({ data: rows });
  return { ok: true, assetIds: rows.map((row) => row.id) };
}

/** Step 2, once per file: a short-lived address to send this one file to, with the headers it must carry. */
export async function signUpload(token: string, assetId: string, now = new Date()): Promise<{ ok: true; url: string; headers: Record<string, string> } | { ok: false; error: string }> {
  const creator = await loadUploadTarget(token, now);
  if (!creator) return { ok: false, error: UPLOAD_LINK_INACTIVE };
  const asset = await db.contentAsset.findFirst({
    where: { id: assetId, campaignCreatorId: creator.id, status: "uploading", archived: false },
    select: { storageKey: true, contentType: true, sizeBytes: true },
  });
  if (!asset) return { ok: false, error: "That file is no longer waiting to be sent. Please choose it again." };
  return { ok: true, ...(await presignUpload(asset.storageKey, asset.contentType, asset.sizeBytes)) };
}

/** The creator's profile a post link belongs to, judged by the address; the first profile when it cannot be told. */
function profileForPost(url: string, profiles: { id: string; platform: Platform }[]): string | null {
  const host = new URL(url).hostname.replace(/^www\./, "");
  let platform: Platform | null = null;
  if (host.endsWith("instagram.com")) platform = "instagram";
  else if (host.endsWith("tiktok.com")) platform = "tiktok";
  else if (host.endsWith("youtube.com") || host === "youtu.be") platform = "youtube";
  return profiles.find((profile) => profile.platform === platform)?.id ?? profiles[0]?.id ?? null;
}

type Arrived = { id: string; kind: ContentKind; postUrl: string | null; postedAt: Date | null; usageRights: UsageRights | null };

/**
 * Marks files as received and moves the collaboration on: a post link is
 * recorded once, and a creator still owing content (or finished) goes to
 * "Posts to check" so someone on the team reviews the files. Nothing is
 * approved automatically. Shared by the upload page and the daily run.
 */
async function receive(creatorId: string, arrived: Arrived[], now: Date, how: string): Promise<void> {
  const creator = await db.campaignCreator.findUnique({
    where: { id: creatorId },
    select: { id: true, status: true, influencerId: true, influencer: { select: { profiles: { select: { id: true, platform: true } } } }, posts: { select: { url: true } } },
  });
  if (!creator || arrived.length === 0) return;
  const actor = await automationUserId();
  const postUrl = arrived.find((asset) => asset.postUrl)?.postUrl ?? null;
  const postedAt = arrived.find((asset) => asset.postedAt)?.postedAt ?? null;
  const videos = arrived.filter((asset) => asset.kind === "video").length;
  const photos = arrived.length - videos;
  const what = [videos ? `${videos} ${videos === 1 ? "video" : "videos"}` : null, photos ? `${photos} ${photos === 1 ? "photo" : "photos"}` : null].filter(Boolean).join(" and ");
  const moves = MOVES_TO_RECEIVED.has(creator.status);
  const knownPosts = new Set(creator.posts.map((post) => samePostKey(post.url)));

  await db.$transaction(async (tx) => {
    // Only rows still uploading change, so two calls for the same file cannot count it twice.
    const marked = await tx.contentAsset.updateMany({ where: { id: { in: arrived.map((asset) => asset.id) }, status: "uploading" }, data: { status: "received", receivedAt: now } });
    if (marked.count === 0) return;
    if (postUrl && !knownPosts.has(samePostKey(postUrl))) {
      const socialProfileId = profileForPost(postUrl, creator.influencer.profiles);
      const taken = await findRecordedPost(tx, postUrl);
      if (socialProfileId && !taken) await tx.post.create({ data: { campaignCreatorId: creator.id, socialProfileId, url: postUrl, postedAt } });
    }
    if (moves) {
      await tx.campaignCreator.update({ where: { id: creator.id }, data: { status: "content_received" } });
      await tx.activity.create({
        data: { userId: actor, automated: true, campaignCreatorId: creator.id, influencerId: creator.influencerId, kind: "status_change", body: `${statusChangeText(creator.status, "content_received")}: the creator sent their files.` },
      });
    }
    await tx.activity.create({
      data: {
        userId: actor,
        automated: true,
        campaignCreatorId: creator.id,
        influencerId: creator.influencerId,
        kind: "content_received",
        body: `The creator sent ${what} ${how}${arrived[0].usageRights ? ` (usage: ${USAGE_LABELS[arrived[0].usageRights].toLowerCase()})` : ""}${postUrl ? `, with the post link ${postUrl}` : ""}.`,
      },
    });
  });
  await refreshNextAction(creator.id, now);
}

/**
 * Step 3, once per file as soon as it is sent: the file is checked in storage
 * (it must be there, at the size the creator declared) before it counts.
 * Called file by file, so closing the page halfway loses nothing that arrived.
 */
export async function finishUpload(token: string, assetIds: string[], now = new Date()): Promise<{ ok: true; received: number; missing: number } | { ok: false; error: string }> {
  const creator = await loadUploadTarget(token, now);
  if (!creator) return { ok: false, error: UPLOAD_LINK_INACTIVE };
  const assets = await db.contentAsset.findMany({
    where: { id: { in: assetIds.slice(0, MAX_FILES_PER_UPLOAD) }, campaignCreatorId: creator.id, status: "uploading", archived: false },
    select: { id: true, storageKey: true, sizeBytes: true, kind: true, postUrl: true, postedAt: true, usageRights: true },
  });
  const arrived: Arrived[] = [];
  for (const asset of assets) {
    if ((await storedSize(asset.storageKey)) === asset.sizeBytes) arrived.push(asset);
  }
  if (arrived.length === 0) return { ok: false, error: "We could not find your files. Please try sending them again." };
  await receive(creator.id, arrived, now, "through their upload link");
  return { ok: true, received: arrived.length, missing: assets.length - arrived.length };
}

/**
 * The daily run's tidy-up. A file whose upload was never reported (the page
 * closed, the connection dropped) is checked in storage: if it arrived in
 * full it is received after all; if not, it is archived so it stops counting
 * against the creator's limits. Nothing is deleted.
 */
export async function settleStaleUploads(now = new Date()): Promise<{ received: number; archived: number }> {
  if (!storageMode()) return { received: 0, archived: 0 };
  const stale = await db.contentAsset.findMany({
    // Dropbox files are not in this storage: their folder check finishes them, so this tidy-up never archives them.
    where: { status: "uploading", archived: false, createdAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) }, NOT: { storageKey: { startsWith: "dropbox:" } } },
    take: 500,
    select: { id: true, campaignCreatorId: true, storageKey: true, sizeBytes: true, kind: true, postUrl: true, postedAt: true, usageRights: true },
  });
  const byCreator = new Map<string, Arrived[]>();
  const missing: string[] = [];
  for (const asset of stale) {
    if ((await storedSize(asset.storageKey)) === asset.sizeBytes) byCreator.set(asset.campaignCreatorId, [...(byCreator.get(asset.campaignCreatorId) ?? []), asset]);
    else missing.push(asset.id);
  }
  for (const [creatorId, arrived] of byCreator) await receive(creatorId, arrived, now, "through their upload link (the page closed before it reported back)");
  if (missing.length > 0) await db.contentAsset.updateMany({ where: { id: { in: missing }, status: "uploading" }, data: { archived: true } });
  return { received: stale.length - missing.length, archived: missing.length };
}

/**
 * The first time a creator opens their upload link. Only the first visit is kept: "opened on
 * 24 Nov, nothing sent" is what the team needs, and a reload never moves the date.
 * Opening the link never changes the creator's status; only files arriving do.
 */
export async function recordUploadOpened(creatorId: string, now = new Date()): Promise<void> {
  const { count } = await db.campaignCreator.updateMany({ where: { id: creatorId, uploadOpenedAt: null }, data: { uploadOpenedAt: now } });
  if (count > 0) await refreshNextAction(creatorId, now);
}

/**
 * The creator's Dropbox upload link (a Dropbox file request into their own folder), made the
 * first time they open their Setu link and reused after that. Null when Dropbox is not connected.
 */
export async function ensureDropboxRequest(creator: {
  id: string;
  dropboxRequestUrl: string | null;
  campaign: { name: string; brandId: string };
  influencer: { name: string; profiles: { handle: string }[] };
}, deadline?: number): Promise<string | null> {
  if (!dropboxConfigured()) return null;
  if (creator.dropboxRequestUrl) return creator.dropboxRequestUrl;
  const handle = creator.influencer.profiles[0]?.handle;
  const who = folderName(handle ? `@${handle}` : creator.influencer.name);
  // The id's tail keeps two creators with the same name apart.
  const folder = `${dropboxRoot()}/${folderName(creator.campaign.name)}/${who} ${creator.id.slice(-6)}`;
  await ensureFolder(folder, deadline);
  const request = await createFileRequest(`${brandName(creator.campaign.brandId)}: ${firstName(creator.influencer.name)}'s clips`, folder, deadline);
  // Only the first writer's request is kept, so two visits at once cannot leave two links behind.
  await db.campaignCreator.updateMany({ where: { id: creator.id, dropboxRequestUrl: null }, data: { dropboxRequestId: request.id, dropboxRequestUrl: request.url, dropboxFolder: folder } });
  const saved = await db.campaignCreator.findUnique({ where: { id: creator.id }, select: { dropboxRequestUrl: true } });
  return saved?.dropboxRequestUrl ?? request.url;
}

/** Folders are checked again only after this long, so a tick never lists the same folder twice in a row. */
const DROPBOX_RECHECK_MS = 10 * 60 * 1000;

/**
 * The jobs' look at each creator's Dropbox folder. New files become ContentAsset rows and go
 * through the same `receive` as files sent on the page: the creator moves to "Content received",
 * the team is told, nothing is approved by itself. Files are only listed, never moved or deleted.
 * Folders are watched while the creator's upload link is valid, and for UPLOAD_LINK_DAYS after.
 */
export async function checkDropboxUploads(now = new Date(), budgetMs = 20_000): Promise<{ checked: number; newFiles: number; errors: number }> {
  if (!dropboxConfigured()) return { checked: 0, newFiles: 0, errors: 0 };
  const started = Date.now();
  // A Dropbox call in progress may run a little past the budget, never past the hosting's limit.
  const deadline = started + budgetMs + 1_500;
  await closeStaleDropboxRequests(now, deadline);
  const creators = await db.campaignCreator.findMany({
    where: {
      dropboxFolder: { not: null },
      status: { notIn: [...UPLOAD_BLOCKED] },
      OR: [{ dropboxCheckedAt: null }, { dropboxCheckedAt: { lt: new Date(now.getTime() - DROPBOX_RECHECK_MS) } }],
      AND: [{ OR: [{ uploadExpiresAt: null }, { uploadExpiresAt: { gt: new Date(now.getTime() - UPLOAD_LINK_DAYS * DAY_MS) } }] }],
    },
    orderBy: { dropboxCheckedAt: { sort: "asc", nulls: "first" } },
    take: 25,
    select: { id: true, dropboxFolder: true, giftOrders: { where: { status: { not: "cancelled" } }, orderBy: { createdAt: "desc" }, take: 1, select: { productId: true } } },
  });
  let checked = 0;
  let newFiles = 0;
  let errors = 0;
  for (const creator of creators) {
    if (Date.now() - started > budgetMs) break;
    try {
      const files = await listFiles(creator.dropboxFolder!, 500, deadline);
      const stored = await db.contentAsset.findMany({ where: { campaignCreatorId: creator.id, storageKey: { startsWith: "dropbox:" } }, select: { id: true, kind: true, status: true, storageKey: true } });
      // A file is known by its Dropbox id, so renaming or moving it inside the folder never counts it twice.
      const known = new Set(stored.map((row) => dropboxIdOf(row.storageKey)));
      const fresh = files.filter((file) => !known.has(dropboxIdOf(dropboxKey(file))));
      // Rows a previous check wrote but never finished (the run stopped between the two steps) are finished now.
      const unfinished = stored.filter((row) => row.status === "uploading").map((row) => ({ id: row.id, kind: row.kind, postUrl: null, postedAt: null, usageRights: null }));
      if (fresh.length === 0 && unfinished.length > 0) await receive(creator.id, unfinished, now, "to their Dropbox folder");
      if (fresh.length > 0) {
        const rows = fresh.map((file) => {
          const classified = classifyFile(file.name, "") ?? { kind: "other" as const, contentType: "application/octet-stream" };
          return {
            id: createId(),
            campaignCreatorId: creator.id,
            kind: classified.kind,
            fileName: file.name.slice(0, 200),
            contentType: classified.contentType,
            // The column holds up to about 2 GB; a bigger file is recorded at that size (the file itself is untouched in Dropbox).
            sizeBytes: Math.min(file.size, 2_147_483_647),
            storageKey: dropboxKey(file),
            usageRights: null,
            productId: creator.giftOrders[0]?.productId ?? null,
          };
        });
        await db.contentAsset.createMany({ data: rows, skipDuplicates: true });
        await receive(
          creator.id,
          [...rows.map((row) => ({ id: row.id, kind: row.kind, postUrl: null, postedAt: null, usageRights: null })), ...unfinished],
          now,
          "to their Dropbox folder",
        );
        newFiles += fresh.length;
      }
      // Photos and videos are sorted into the creator's own Photos and Videos folders (10 Dec 2026), after they are
      // counted, so a failed move never loses a file: it simply stays where it landed and is tried again next time.
      await sortDropboxFiles(creator.id, creator.dropboxFolder!, files, deadline);
      await db.campaignCreator.update({ where: { id: creator.id }, data: { dropboxCheckedAt: now } });
      checked += 1;
    } catch (error) {
      // Out of time is this run's limit, not a Dropbox problem: the rest are checked next time.
      if (error instanceof DropboxOutOfTime) break;
      // One folder failing (a renamed folder, Dropbox busy) never stops the others; it is tried again next time.
      errors += 1;
    }
  }
  // Every folder failing means Dropbox itself refused (a revoked sign-in, a removed app): admins are told.
  if (errors > 0 && checked === 0) await recordHealth("dropbox", false, `Dropbox refused all ${errors} folder ${errors === 1 ? "check" : "checks"} in this run.`);
  else if (checked > 0) await recordHealth("dropbox", true);
  return { checked, newFiles, errors };
}

/**
 * Moves each photo into "<creator folder>/Photos" and each video into "<creator folder>/Videos", and points the
 * file's ContentAsset row at its new place (the Dropbox id, which the row is known by, stays the same). Only files
 * still at the top of the folder are listed, so a sorted file is never moved twice. Other files stay put.
 */
export async function sortDropboxFiles(campaignCreatorId: string, folder: string, files: DropboxFile[], deadline?: number): Promise<number> {
  let moved = 0;
  for (const file of files) {
    const kind = classifyFile(file.name, "")?.kind;
    const sub = kind === "photo" || kind === "video" ? SORTED_FOLDERS[kind] : null;
    if (!sub) continue;
    try {
      const path = await moveFile(file.path, `${folder}/${sub}/${file.name}`, deadline);
      const id = dropboxIdOf(dropboxKey(file));
      await db.contentAsset.updateMany({
        where: { campaignCreatorId, storageKey: { startsWith: `dropbox:${id}:` } },
        data: { storageKey: dropboxKey({ id: file.id, path }) },
      });
      moved += 1;
    } catch (error) {
      if (error instanceof DropboxOutOfTime) throw error;
      // One file that will not move (Dropbox busy, a name clash) is left for the next check.
    }
  }
  return moved;
}

/**
 * Closes the Dropbox upload links that should no longer take files: the creator is now blocked
 * (rejected, unsubscribed...), or their Setu link ran out long enough ago that the folder is no
 * longer watched. Files already uploaded stay in the folder; a new link is made if they are sent one
 * again. A few per run; any Dropbox trouble is left for the next run.
 */
async function closeStaleDropboxRequests(now: Date, deadline: number): Promise<number> {
  const stale = await db.campaignCreator.findMany({
    where: {
      dropboxRequestId: { not: null },
      OR: [{ status: { in: [...UPLOAD_BLOCKED] } }, { uploadExpiresAt: { lt: new Date(now.getTime() - UPLOAD_LINK_DAYS * DAY_MS) } }],
    },
    take: 5,
    select: { id: true, dropboxRequestId: true },
  });
  let closed = 0;
  for (const creator of stale) {
    try {
      await closeFileRequest(creator.dropboxRequestId!, deadline);
    } catch {
      break;
    }
    await db.campaignCreator.update({ where: { id: creator.id }, data: { dropboxRequestId: null, dropboxRequestUrl: null } });
    closed += 1;
  }
  return closed;
}

/** Statuses a post link from the creator moves on to "Content posted". */
const POSTED_FROM: ReadonlySet<CreatorStatus> = new Set(["product_shipped", "content_expected", "content_received", "no_content"]);

/**
 * The creator pastes the link to their post or reel on their upload page. It is recorded
 * once as their post; a creator still owing content moves to "Content posted".
 */
export async function submitPostLink(token: string, rawUrl: string, now = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  const creator = await loadUploadTarget(token, now);
  if (!creator) return { ok: false, error: UPLOAD_LINK_INACTIVE };
  const url = cleanPostUrl(rawUrl);
  if (!url) return { ok: false, error: "The link does not look right. Paste the full address of your post or reel, starting with https://" };
  if (creator.posts.some((post) => samePostKey(post.url) === samePostKey(url))) return { ok: true };
  // An older post of this same collaboration (only the newest few are loaded above) is fine too, never "someone else's".
  const onRecord = await findRecordedPost(db, url);
  if (onRecord?.campaignCreatorId === creator.id) return { ok: true };
  const full = await db.campaignCreator.findUnique({
    where: { id: creator.id },
    select: { status: true, influencerId: true, influencer: { select: { profiles: { select: { id: true, platform: true } } } } },
  });
  if (!full) return { ok: false, error: UPLOAD_LINK_INACTIVE };
  // Only a post on one of the supported platforms counts: any other web address is refused, not guessed.
  const platform = postPlatform(url);
  if (!platform) return { ok: false, error: "Please paste the link to your Instagram, Facebook, TikTok or YouTube post." };
  let socialProfileId = full.influencer.profiles.find((profile) => profile.platform === platform)?.id ?? null;
  // Facebook (10 Dec 2026): creators rarely have a Facebook profile on record, so the first Facebook post makes one.
  if (!socialProfileId && platform === "facebook") socialProfileId = await facebookProfileFor(full.influencerId, url);
  if (!socialProfileId) return { ok: false, error: "We could not match that link to your profile. Please reply to our message with it instead." };
  const actor = await automationUserId();
  const moves = POSTED_FROM.has(full.status);
  const saved = await db.$transaction(async (tx) => {
    // A post address is unique: one already recorded (for another collaboration) is not recorded again, and the creator is told.
    if (await findRecordedPost(tx, url)) return false;
    await tx.post.create({ data: { campaignCreatorId: creator.id, socialProfileId, url, postedAt: now } });
    if (moves) await tx.campaignCreator.update({ where: { id: creator.id }, data: { status: "content_posted" } });
    await tx.activity.create({
      data: {
        userId: actor,
        automated: true,
        campaignCreatorId: creator.id,
        influencerId: full.influencerId,
        kind: moves ? "status_change" : "note",
        body: `${moves ? `${statusChangeText(full.status, "content_posted")}: ` : ""}the creator added the link to their post on their upload page: ${url}`,
      },
    });
    return true;
  });
  if (!saved) return { ok: false, error: "We already have this post on record. If it is yours, reply to our message and we will sort it out." };
  await refreshNextAction(creator.id, now);
  return { ok: true };
}
