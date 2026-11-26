import type { CreatorStatus } from "@prisma/client";
import { automationUserId, refreshNextAction } from "@/lib/automation";
import { BRANDS } from "@/lib/brands";
import { recordHealth } from "@/lib/connection-health";
import { findRecordedPost, samePostKey } from "@/lib/content-upload";
import { db } from "@/lib/db";
import { MetaOutOfTime, RateLimited, recentPublicPosts, TokenInvalid } from "@/lib/fetching/adapters/meta-free";
import type { PublicPost } from "@/lib/fetching/types";
import { DAY_MS } from "@/lib/format";
import { statusChangeText } from "@/lib/status";

/**
 * The post finder (23 Nov 2026). Once a day, for every creator whose gift has shipped, it reads
 * their recent public Instagram posts (Business Discovery: professional accounts only) and
 * suggests the ones that look like they are about our gift. It never decides: a person confirms
 * a suggestion (it then becomes the creator's Post, with its numbers) or dismisses it. For posts
 * already confirmed, the same read stores fresh likes, comments and reel views each day for a month.
 *
 * Instagram does not let anyone but the creator see reach, saves or stories, so those are not here.
 */

/** Creators watched: their gift has shipped and the collaboration is still about content. */
// "No content" stays watched: a creator who posts late is still found, and confirming moves them to Content posted.
const WATCHED: CreatorStatus[] = ["product_shipped", "content_expected", "content_received", "content_posted", "completed", "no_content"];
/** Statuses a confirmed post moves on to "Content posted". */
const POSTED_FROM: ReadonlySet<CreatorStatus> = new Set(["product_shipped", "content_expected", "content_received", "no_content"]);
/** A creator is read again only after this long. */
const RECHECK_MS = 20 * 60 * 60 * 1000;
/** Gifts shipped longer ago than this are no longer watched. */
const WATCH_DAYS = 120;
/** Numbers of a confirmed post are refreshed for this many days after it was posted. */
const NUMBERS_DAYS = 30;

/** Words that mean "this is about us", per brand: the brand's own names, written the ways creators tag them. */
export function brandWords(brandId: string): string[] {
  const brand = BRANDS.find((item) => item.id === brandId);
  if (!brand) return [];
  const names = [brand.name, ...brand.amazonNames].map((name) => name.toLowerCase());
  const words = new Set<string>();
  for (const name of names) {
    const joined = name.replace(/[^a-z0-9]/g, "");
    // Very short names ("cpc") are left out: too many unrelated captions contain them.
    if (joined.length >= 5) {
      words.add(joined);
      words.add(name);
    }
  }
  return [...words];
}

/**
 * Why a caption looks like our gift, or null. The brand's name or handle is a strong sign; the
 * gift's product type ("tablecloth") alone is a weaker one, still shown, because a person decides.
 */
export function whyOurs(caption: string | null | undefined, brandId: string, productWords: string[]): string | null {
  const text = (caption ?? "").toLowerCase();
  if (!text) return null;
  const squashed = text.replace(/[^a-z0-9]/g, "");
  const brand = brandWords(brandId).find((word) => (word.includes(" ") ? text.includes(word) : squashed.includes(word)));
  if (brand) return `mentions ${brand}`;
  // "place-mat", "table_runner" and a line break between words read as "place mat", "table runner".
  const spaced = text.replace(/[-_\s]+/g, " ");
  const product = productWords
    .map((word) => word.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim())
    .find((word) => word.length >= 3 && new RegExp(`\\b${word.replace(/ +/g, " ?")}(?:s|es)?\\b`).test(spaced));
  return product ? `mentions ${product} (product word)` : null;
}

/** Other ways creators write a product type than the portal's own name for it (Product.title). */
const PRODUCT_SYNONYMS: Record<string, string[]> = {
  "table runner": ["runner"],
  "pillow cover": ["cushion cover", "pillowcase", "pillow"],
  "pillow insert": ["pillow"],
  "chair cushion": ["cushion"],
  "bath towel": ["towel"],
  "kitchen towel": ["tea towel", "towel"],
  tablecloth: ["table cloth"],
  placemats: ["place mat"],
  "christmas tree skirt": ["tree skirt"],
  "christmas stocking": ["stocking"],
  "tote bag": ["tote"],
  "cosmetic bag": ["makeup bag", "pouch"],
  "picture frame": ["frame"],
  "desk organizer": ["desk organiser", "organizer", "organiser"],
  "tissue box cover": ["tissue cover", "tissue box"],
  "water bottle holder": ["bottle holder"],
  "sticky note holder": ["sticky note"],
};

/** A product type in the singular: napkins→napkin, dishes→dish, doilies→doily; dress, canvas and glass stay. */
function singular(word: string): string {
  if (/[a-z]{2}ies$/.test(word)) return word.replace(/ies$/, "y");
  if (/[a-z]{2}(?:ss|x|z|ch|sh)es$/.test(word)) return word.replace(/es$/, "");
  return word.replace(/(?<=[a-z]{3})(?<![suia])s$/, "");
}

/**
 * The words that point to the gifted product in a caption (24 Nov 2026). Product.title is the portal's
 * short type ("Napkins", "Table Runner", "Pillow Cover"); creators write "napkin", "runner" or "cushion
 * cover", so the singular form and the usual other names are looked for too.
 */
export function productWords(title: string): string[] {
  const name = title.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  if (!name) return [];
  const words = new Set([name, singular(name), ...(PRODUCT_SYNONYMS[name] ?? []), ...(PRODUCT_SYNONYMS[singular(name)] ?? [])]);
  return [...words].filter((word) => word.length >= 3);
}

export type FinderSummary = { checked: number; suggested: number; refreshed: number; skipped: number; stoppedBy: string | null };

/** The daily read. Stops early on Meta's rate limit or a bad token; whoever was not reached is read next time. */
export async function findCreatorPosts(now = new Date(), budgetMs = 20_000): Promise<FinderSummary> {
  const started = Date.now();
  const summary: FinderSummary = { checked: 0, suggested: 0, refreshed: 0, skipped: 0, stoppedBy: null };
  const creators = await db.campaignCreator.findMany({
    where: {
      status: { in: WATCHED },
      influencer: { archived: false, profiles: { some: { platform: "instagram" } } },
      campaign: { status: { not: "archived" } },
      giftOrders: { some: { shippedAt: { gt: new Date(now.getTime() - WATCH_DAYS * DAY_MS) } } },
      OR: [{ postsCheckedAt: null }, { postsCheckedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }],
    },
    orderBy: { postsCheckedAt: { sort: "asc", nulls: "first" } },
    take: 40,
    select: {
      id: true,
      influencerId: true,
      campaign: { select: { brandId: true } },
      influencer: { select: { profiles: { where: { platform: "instagram" }, take: 1, select: { id: true, handle: true } } } },
      giftOrders: { where: { status: { not: "cancelled" }, shippedAt: { not: null } }, orderBy: { createdAt: "desc" }, take: 1, select: { shippedAt: true, product: { select: { title: true } } } },
      posts: { select: { id: true, url: true, postedAt: true, metrics: { orderBy: { capturedAt: "desc" }, take: 1, select: { capturedAt: true } } } },
      postCandidates: { select: { externalId: true } },
    },
  });

  // Reads Meta answered with posts: only those show the connection works ("not a professional account" says nothing).
  let readOk = 0;
  let metaError: string | null = null;
  for (const creator of creators) {
    if (Date.now() - started > budgetMs) break;
    const profile = creator.influencer.profiles[0];
    const gift = creator.giftOrders[0];
    if (!profile || !gift?.shippedAt) continue;
    let read: Awaited<ReturnType<typeof recentPublicPosts>>;
    try {
      // A Meta call in progress may run a little past the budget, never past the hosting's limit.
      read = await recentPublicPosts(profile.handle, started + budgetMs + 1_500);
    } catch (error) {
      // Out of time: this run's limit, not a Meta problem. Whoever was not reached is read next time.
      if (error instanceof MetaOutOfTime) break;
      summary.stoppedBy = error instanceof RateLimited ? "Meta's rate limit" : error instanceof TokenInvalid ? "the Meta token" : "a Meta error";
      if (summary.stoppedBy === "a Meta error") metaError = error instanceof Error ? error.message.slice(0, 200) : null;
      break;
    }
    // Without Meta's keys nothing was read: nobody is marked as read and nothing is noted.
    if (!read.ok && read.reason === "not_configured") break;
    await db.campaignCreator.update({ where: { id: creator.id }, data: { postsCheckedAt: now } });
    summary.checked += 1;
    if (!read.ok) {
      summary.skipped += 1;
      continue;
    }
    readOk += 1;
    const known = new Map(creator.posts.map((post) => [samePostKey(post.url), post]));
    const suggestedAlready = new Set(creator.postCandidates.map((candidate) => candidate.externalId));
    // A day before shipping, in case the post went up as the parcel left.
    const since = new Date(gift.shippedAt.getTime() - DAY_MS);

    for (const post of read.posts) {
      const recorded = known.get(samePostKey(post.url));
      if (recorded) {
        if (await refreshNumbers(recorded, post, now)) summary.refreshed += 1;
        continue;
      }
      if (post.postedAt < since || suggestedAlready.has(post.externalId)) continue;
      // Already recorded for another collaboration (a post address is unique): nothing to suggest here.
      if (await findRecordedPost(db, post.url)) continue;
      const why = whyOurs(post.caption, creator.campaign.brandId, gift.product ? productWords(gift.product.title) : []);
      if (!why) continue;
      await db.postCandidate.createMany({
        data: [{ campaignCreatorId: creator.id, socialProfileId: profile.id, externalId: post.externalId, url: post.url, caption: post.caption ?? null, kind: post.kind, postedAt: post.postedAt, likes: post.likes, comments: post.comments, views: post.views, matchedOn: why }],
        skipDuplicates: true,
      });
      summary.suggested += 1;
    }
    await refreshNextAction(creator.id, now);
  }
  // Meta's rate limit is a pause, not a problem; a refused key or a Meta error is, and admins are told.
  if (summary.stoppedBy === "the Meta token") await recordHealth("post_finder", false, "Meta refused the key (META_ACCESS_TOKEN expired or invalid).");
  else if (summary.stoppedBy === "a Meta error") await recordHealth("post_finder", false, `Meta could not be used: ${metaError ?? "error"}`);
  else if (readOk > 0) await recordHealth("post_finder", true);
  return summary;
}

/** Today's numbers for a confirmed post, at most once a day and for a month after it went up. */
async function refreshNumbers(post: { id: string; postedAt: Date | null; metrics: { capturedAt: Date }[] }, read: PublicPost, now: Date): Promise<boolean> {
  // A link the creator pasted is dated when it was pasted; Instagram's own date is the real one.
  if (!post.postedAt || read.postedAt < post.postedAt) {
    await db.post.update({ where: { id: post.id }, data: { postedAt: read.postedAt } });
    post.postedAt = read.postedAt;
  }
  const postedAt = post.postedAt;
  if (now.getTime() - postedAt.getTime() > NUMBERS_DAYS * DAY_MS) return false;
  const last = post.metrics[0]?.capturedAt;
  if (last && now.getTime() - last.getTime() < RECHECK_MS) return false;
  if (read.likes === null && read.comments === null && read.views === null) return false;
  await db.metric.create({ data: { postId: post.id, capturedAt: now, likes: read.likes, comments: read.comments, views: read.views } });
  return true;
}

/**
 * A person confirms a suggestion: it becomes the creator's Post with the numbers it had, and a
 * creator still owing content moves to "Content posted". Only a suggestion still waiting changes.
 */
export async function confirmPostCandidate(candidateId: string, userId: string, now = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  const candidate = await db.postCandidate.findUnique({
    where: { id: candidateId },
    select: {
      id: true,
      status: true,
      url: true,
      caption: true,
      kind: true,
      postedAt: true,
      likes: true,
      comments: true,
      views: true,
      matchedOn: true,
      socialProfileId: true,
      createdAt: true,
      campaignCreator: { select: { id: true, status: true, influencerId: true, posts: { select: { id: true, url: true } } } },
    },
  });
  if (!candidate || candidate.status !== "suggested") return { ok: false, error: "This suggestion was already handled." };
  const creator = candidate.campaignCreator;
  // The same post may already be recorded: for this collaboration (copied differently, so compared the
  // forgiving way), or, since a post address is unique, for another one. Never a second Post, never someone else's.
  const own = creator.posts.find((post) => samePostKey(post.url) === samePostKey(candidate.url)) ?? null;
  if (!own) {
    const elsewhere = await findRecordedPost(db, candidate.url);
    if (elsewhere) return { ok: false, error: "This post is already recorded for another collaboration. Dismiss it here." };
  }
  const moves = POSTED_FROM.has(creator.status);
  const actor = userId || (await automationUserId());
  const done = await db.$transaction(async (tx) => {
    const { count } = await tx.postCandidate.updateMany({ where: { id: candidate.id, status: "suggested" }, data: { status: "confirmed", decidedById: actor, decidedAt: now } });
    if (count === 0) return false;
    const existing = own;
    const post =
      existing ??
      (await tx.post.create({
        data: { campaignCreatorId: creator.id, socialProfileId: candidate.socialProfileId, url: candidate.url, postedAt: candidate.postedAt, caption: candidate.caption, format: candidate.kind === "video" ? "reel" : candidate.kind === "carousel" ? "carousel" : "post", mentionsBrand: candidate.matchedOn.startsWith("mentions") && !candidate.matchedOn.includes("product word") },
        select: { id: true },
      }));
    if (!existing && (candidate.likes !== null || candidate.comments !== null || candidate.views !== null)) {
      // The numbers are the ones read when the post was suggested, so they carry that date.
      await tx.metric.create({ data: { postId: post.id, capturedAt: candidate.createdAt, likes: candidate.likes, comments: candidate.comments, views: candidate.views } });
    }
    if (moves) await tx.campaignCreator.update({ where: { id: creator.id }, data: { status: "content_posted" } });
    await tx.activity.create({
      data: {
        userId: actor,
        automated: false,
        campaignCreatorId: creator.id,
        influencerId: creator.influencerId,
        kind: moves ? "status_change" : "note",
        body: `${moves ? `${statusChangeText(creator.status, "content_posted")}: ` : ""}post confirmed from the post finder's suggestion (${candidate.matchedOn}): ${candidate.url}`,
      },
    });
    return true;
  });
  if (!done) return { ok: false, error: "This suggestion was already handled." };
  await refreshNextAction(creator.id, now);
  return { ok: true };
}

/** A person says the suggested post is not about our gift. It is never suggested again for this collaboration. */
export async function dismissPostCandidate(candidateId: string, userId: string, now = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  const candidate = await db.postCandidate.findUnique({ where: { id: candidateId }, select: { campaignCreatorId: true } });
  const { count } = await db.postCandidate.updateMany({ where: { id: candidateId, status: "suggested" }, data: { status: "dismissed", decidedById: userId, decidedAt: now } });
  if (count === 0 || !candidate) return { ok: false, error: "This suggestion was already handled." };
  await refreshNextAction(candidate.campaignCreatorId, now);
  return { ok: true };
}
